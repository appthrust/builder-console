import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Sparkles } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { isResponseContractError } from '../../api/boundary'
import { createDraft, createTurn } from '../../api/build'
import { buildKeys, capabilitiesOptions, draftsOptions } from '../../api/queries/build'
import { aiText, canImprove } from '../build/ai-access'
import { text as proposalText } from '../proposals/copy'
import type { BusinessApp } from '../../model/contracts/console'
import { isTransientError, platformErrorEnvelope } from '../../api/platform-error'
import { copy } from '../../copy'
import { improvementFor } from '../../model/improve'
import { paths } from '../../routes/paths'
import { ActionError, Button, ConfirmDialog, Dialog, Field, Notice, TextArea, useUnsavedChangesGuard } from '../../ui'
import { replyOverflow } from '../../model/build/reply-length'
import { text as buildText } from '../build/copy'
import { text } from './copy'
import { UnconfirmedNotice } from '../build/unconfirmed-notice'
import { proposalOptions } from '../../api/queries/proposal'
import { proposalTerminal } from '../proposals/model'

/** The words of the entry: 「AIで直す」 by default; a proposer's entry passes its own (ux-design §8). */
export type ImproveWording = { action: string; title: string; description: (app: string) => string }

type ImproveTarget = { app: Pick<BusinessApp, 'displayName'>; stackId: string; projectId: string }

/**
 * Starting a session: the first message is also its first turn, so the AI answers as soon as the page opens.
 * After an unreadable answer the session may exist: `confirmLatest` reads the list back and opens the one that
 * was made; nothing is resent from here.
 */
function useImproveStart({ app, stackId, projectId }: ImproveTarget, onCreated?: () => void) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const start = useMutation({
    mutationFn: async (message: string) => {
      const draft = await createDraft(projectId, { kind: 'improvement', applicationStackId: stackId, intent: message, title: app.displayName })
      // The session exists from here on: a refused first turn is sent again from the session's composer.
      await createTurn(projectId, draft.id, { message }).catch(() => undefined)
      return draft
    },
    onSuccess: async (draft) => {
      // Release this dialog's navigation guard before routing, even on an immediate response.
      if (onCreated) flushSync(onCreated)
      void queryClient.invalidateQueries({ queryKey: buildKeys.drafts(projectId) })
      await navigate({ href: paths.improve(draft.id) })
    },
    // The session may have been created even though its answer could not be read: read the list back so
    // the entry resumes it instead of starting another one. Nothing is resent.
    onError: (error) => {
      if (isResponseContractError(error) || platformErrorEnvelope(error)?.status === 409) {
        void queryClient.invalidateQueries({ queryKey: buildKeys.drafts(projectId) })
      }
    },
  })
  const confirmLatest = async (onFound?: () => void) => {
    const latest = await queryClient.fetchQuery({ ...draftsOptions(projectId), staleTime: 0 }).catch(() => undefined)
    start.reset()
    const made = improvementFor(latest?.data, stackId)
    if (made) { onFound?.(); await navigate({ href: paths.improve(made.id) }) }
  }
  return { start, unconfirmed: isResponseContractError(start.error), confirmLatest }
}

/**
 * 「AIで直す」 on a bound app: resumes the newest open improvement session for the app's stack, or asks what to
 * change and starts one. `initialMessage` starts at once with that text (the build failure's one-click repair);
 * `draft` instead opens the question with that text filled in, to be edited before 「相談をはじめる」.
 * `legacy`: the Console still offers this caller a conventional contribution (maintains or may propose to the
 * app), so the legacy Project route also counts; otherwise only the Platform's scoped answer for the stack does.
 */
export function ImproveButton({ app, stackId, projectId, initialMessage, draft, actionLabel, wording, tone = 'primary', refusal, legacy = false }: ImproveTarget & {
  initialMessage?: string; draft?: string; actionLabel?: string
  wording?: ImproveWording; tone?: 'primary' | 'secondary'
  legacy?: boolean
  /** A refusal this caller words itself (checked before the generic 412/409 wording); undefined falls through. */
  refusal?: (error: unknown) => string | undefined
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const access = useQuery(capabilitiesOptions(projectId, stackId))
  // The Console side only decides whether the legacy route is offered; the scoped route is the Platform's alone.
  const available = access.isSuccess && canImprove(access.data, legacy)
  const drafts = useQuery({ ...draftsOptions(projectId), enabled: available })
  const [open, setOpen] = useState(false)
  const oneClick = useImproveStart({ app, stackId, projectId })
  if (!available) {
    if (initialMessage || access.isPending) return null
    return <p role="status" className="max-w-xs text-sm text-stone-600">{access.isError ? aiText.checkFailed : aiText.platform}</p>
  }
  const onClick = async () => {
    if (initialMessage) { oneClick.start.mutate(initialMessage); return }
    const existing = improvementFor(drafts.data?.data, stackId)
    if (existing?.proposalId) {
      try {
        const proposal = await queryClient.fetchQuery(proposalOptions(projectId, existing.proposalId))
        if (proposalTerminal(proposal.phase)) { setOpen(true); return }
      } catch {
        // The session owns the read error and its retry, never create a duplicate.
      }
    }
    if (existing) void navigate({ href: paths.improve(existing.id) })
    else setOpen(true)
  }
  return <>
    <Button tone={tone} icon={<Sparkles />} onClick={onClick} loading={initialMessage ? oneClick.start.isPending : drafts.isPending} disabled={oneClick.unconfirmed} data-testid={initialMessage ? 'repair-build-with-ai' : 'improve-with-ai'}>{actionLabel ?? wording?.action ?? text.entry.action}</Button>
    {initialMessage && oneClick.start.error ? oneClick.unconfirmed ? <UnconfirmedNotice onConfirm={() => void oneClick.confirmLatest()} /> : <ActionError error={oneClick.start.error} /> : null}
    <ImproveDialog app={app} stackId={stackId} projectId={projectId} open={open} onOpenChange={setOpen} draft={draft} wording={wording} refusal={refusal} />
  </>
}

/**
 * The question 「どこを直しますか？」 and its start. `draft` fills the answer in each time the dialog opens; the
 * person edits it before starting. Opened by a caller of its own (「これを AIで直す」 on a comment), the dialog
 * itself checks for an open session on the stack: that one is resumed instead, since a stack takes one at a time.
 */
export function ImproveDialog({ app, stackId, projectId, open, onOpenChange, draft, wording, refusal }: ImproveTarget & {
  open: boolean
  onOpenChange: (open: boolean) => void
  draft?: string
  wording?: ImproveWording
  refusal?: (error: unknown) => string | undefined
}) {
  const navigate = useNavigate()
  const { start, unconfirmed, confirmLatest } = useImproveStart({ app, stackId, projectId }, () => onOpenChange(false))
  const [intent, setIntent] = useState(draft ?? '')
  const input = useRef<HTMLTextAreaElement>(null)
  // Position the caret only on opening, not when returning from a discard prompt.
  const attachInput = useCallback((element: HTMLTextAreaElement | null) => {
    input.current = element
    if (element) element.setSelectionRange(element.value.length, element.value.length)
  }, [])
  const focusResumeOnOpen = useCallback((button: HTMLButtonElement | null) => {
    // A newly discovered session can also insert this button while the user is typing.
    if (button && !button.closest('[role="dialog"]')?.contains(document.activeElement)) button.focus()
  }, [])
  const [discarding, setDiscarding] = useState(false)
  // Each opening starts from the caller's draft; without one, what was typed stays across a cancel (as before).
  const [shownOpen, setShownOpen] = useState(open)
  if (shownOpen !== open) {
    setShownOpen(open)
    if (open && draft !== undefined) setIntent(draft)
    if (!open) setDiscarding(false)
  }
  const queryClient = useQueryClient()
  const drafts = useQuery({ ...draftsOptions(projectId), enabled: open })
  const existing = improvementFor(drafts.data?.data, stackId)
  const existingProposal = useQuery({ ...proposalOptions(projectId, existing?.proposalId), enabled: open && Boolean(existing?.proposalId) })
  const resumable = !unconfirmed && existing && !(existingProposal.data && proposalTerminal(existingProposal.data.phase)) ? existing : undefined
  const inputId = useId()
  const status = platformErrorEnvelope(start.error)?.status
  const trimmed = intent.trim()
  const changed = draft === undefined ? Boolean(trimmed) : intent !== draft
  useUnsavedChangesGuard(open && changed && !unconfirmed, text.entry.unsent, input)
  const excess = replyOverflow(trimmed)
  // Another tab may have started a session since this dialog opened. A failed read
  // is not permission to create, nor is it an unconfirmed write.
  const check = useMutation({
    mutationFn: async () => {
      const latest = await queryClient.fetchQuery({ ...draftsOptions(projectId), staleTime: 0, retry: false })
      const current = improvementFor(latest.data, stackId)
      if (!current) return true
      if (!current.proposalId) return false
      const proposal = await queryClient.fetchQuery({ ...proposalOptions(projectId, current.proposalId), staleTime: 0, retry: false })
      return proposalTerminal(proposal.phase)
    },
  })
  const retryCheck = !resumable && check.isError && (isResponseContractError(check.error) || isTransientError(check.error))
  const submitButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const button = submitButton.current
    if (!retryCheck || !button) return
    const active = document.activeElement
    if (active === document.body || active === button.closest('[role="dialog"]')) button.focus({ preventScroll: true })
    else if (active !== input.current && active !== button) return
    button.scrollIntoView({ block: 'nearest' })
  }, [retryCheck, check.submittedAt])
  const pending = check.isPending || start.isPending
  const ready = trimmed.length > 0 && !excess && !pending && !resumable && !unconfirmed
  const submit = () => {
    if (!ready) return
    start.reset()
    check.mutate(undefined, { onSuccess: available => { if (available) start.mutate(trimmed) } })
  }
  const refused = refusal?.(start.error) ??
    (platformErrorEnvelope(start.error)?.code === 'source_change_proposal_reviewer_required' ? proposalText.reviewerRequired
      : status === 403 ? aiText.platform : undefined)
  const close = () => {
    check.reset()
    start.reset()
    onOpenChange(false)
  }
  const change = (next: boolean) => {
    if (pending) return
    if (next) onOpenChange(true)
    else if (draft !== undefined && changed) setDiscarding(true)
    else close()
  }
  const dialog = (
    <Dialog
      open={open}
      onOpenChange={change}
      title={wording?.title ?? text.entry.title}
      description={(wording?.description ?? text.entry.description)(app.displayName)}
      footer={<>
        <Button onClick={() => change(false)} disabled={pending}>{copy.common.cancel}</Button>
        <Button ref={submitButton} className="scroll-mb-3" tone="primary" type="submit" form={`${inputId}-form`} disabled={!ready} loading={pending}>
          {retryCheck ? text.entry.retryStart : text.entry.submit}
        </Button>
      </>}
    >
      <form id={`${inputId}-form`} className="space-y-4" onSubmit={(event) => { event.preventDefault(); submit() }}>
        {resumable && !pending ? (
          <Notice tone="warning" actions={<Button ref={focusResumeOnOpen} size="sm" onClick={() => void navigate({ href: paths.improve(resumable.id) })}>{text.drafts.resume}</Button>}>
            {text.entry.openSession}
          </Notice>
        ) : null}
        <Field id={inputId} label={text.entry.label} error={excess ? <span role="status">{buildText.composer.overLimit(excess)}</span> : undefined}>
          <TextArea
            id={inputId}
            ref={attachInput}
            autoFocus={!resumable}
            value={intent}
            readOnly={pending}
            rows={4}
            invalid={excess > 0}
            placeholder={text.entry.placeholder}
            onChange={(event) => setIntent(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              submit()
            }}
          />
        </Field>
        {retryCheck ? <Notice tone="error">{text.entry.checkFailed}</Notice>
          : check.error && !resumable ? <ActionError error={check.error} />
          : start.error && !resumable ? refused ? <Notice tone="error">{refused}</Notice>
          : status === 412 ? <Notice tone="error">{platformErrorEnvelope(start.error)?.code === 'reviewers_unavailable' ? text.entry.noReviewers : text.entry.noSource}</Notice>
            : status === 409 ? <Notice tone="error">{text.entry.busy}</Notice>
              : unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmLatest(() => onOpenChange(false))} /> : <ActionError error={start.error} /> : null}
      </form>
    </Dialog>
  )
  return <>
    {dialog}
    {open && discarding ? (
      <ConfirmDialog
        open
        onOpenChange={setDiscarding}
        title={text.entry.discardTitle}
        body={text.entry.discardBody}
        confirmLabel={text.entry.discard}
        cancelLabel={copy.unsavedChanges.stay}
        returnFocusRef={input}
        onConfirm={close}
      />
    ) : null}
  </>
}
