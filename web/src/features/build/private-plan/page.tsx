// A private plan (a new application's draft saved with `planningOnly`). Opening it reads it and nothing else: no
// conversation turn, plan generation, workspace or creation starts here on its own. Three separate owner actions:
// - 保存する: the owner's words by hand (PATCH title/intent), conditional on the version on screen;
// - AI に相談: one explicit question, consented for exactly that question and the version on screen (POST
//   conversation-turns); the answer is shown, never written into the plan;
// - AI で作り始める: a separate consent on the version on screen (every input the AI receives is shown with it), then
//   the transition (PATCH startImplementation with that version's ETag) and the first plan, bound to the version the
//   transition answered and to the approved specification. Only then does the build page take over.
// Platform rechecks the owner, Project and live prerequisites on every write; the status shown here only explains.
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { Lock, Send, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { privatePlanApi, specSha256, type FirstPlanBinding, type PrivatePlanRead } from '../../../api/private-plan'
import { buildKeys, capabilitiesOptions, privatePlanOptions } from '../../../api/queries/build'
import { accessLost } from '../../../api/queries/private-read'
import { isSessionExpiredError } from '../../../api/session-expiry'
import { isOneOf, jobState, type BuildDraft, type BuildTurn } from '../../../model/contracts/build'
import {
  approvableInputs, consultationBusy, consultationTurns, firstPlanStalled, implementGroup, independentInputs, isPlanOwner, liveReadiness, sameInputs,
  type PlanAction, type PlanInputs, type PlanReadiness,
} from '../../../model/build/private-plan'
import { REPLY_LIMIT, replyOverflow } from '../../../model/build/reply-length'
import { paths } from '../../../routes/paths'
import { useShell } from '../../../shell/use-shell'
import { Button, Checkbox, Field, focusHeading, LinkButton, Loading, Notice, ResourceBoundary, TextArea, TextInput, useDocumentTitle, useUnsavedChangesGuard } from '../../../ui'
import { INTENT_MAX, intentOverflow } from '../../create/form'
import { resolveBuildGroup } from '../entry'
import { HiddenDraft } from '../scoped-run'
import { initialSession, readBuildGroup, readBuildSession, saveBuildSession } from '../session'
import { planText } from './copy'
import { blockerText, PlanReadinessList } from './readiness'
import { forgetOtherSubjects, pendingConsult, planRefusal, planWriteOutcome, unsavedPlan, type PlanWriteOutcome, type UnsavedPlan } from './storage'

const TITLE_MAX = 120

/**
 * The build session the build page continues from once the plan left private planning: the opening turn counts as
 * sent and the first plan as asked for (the one started here, never a second one), so the build page starts nothing on
 * its own for this owner. Written before the transition is sent (`replace`): a lost answer, a reload or the other
 * engine's tab can then never fall back to the build page's own kickoff. `groupId` is the plan's recorded department,
 * or '' when none was recorded (none is chosen for it here).
 */
function reserveBuildSession(draft: Pick<BuildDraft, 'id' | 'intent'>, projectId: string, subject: string, groupId: string, replace: boolean) {
  const saved = readBuildSession(draft.id)
  if (!replace && saved?.projectId === projectId && saved.ownerSubject === subject) return
  saveBuildSession(draft.id, { ...initialSession({ baseIntent: draft.intent, projectId, ownerSubject: subject, groupId }), fromPrivatePlan: true, kickoffSent: true, lastPlannedIntent: draft.intent })
}

/** Why the first plan was not started here: its start failed (`retry` sends the same bound request again), or the plan read back is not the approved one. */
type Halt = { reason: 'failed'; draft: BuildDraft; binding: FirstPlanBinding } | { reason: 'changed' }

export function PrivatePlanPage({ draftId }: { draftId: string }) {
  const { me } = useShell()
  const query = useQuery(privatePlanOptions(me.projectId, draftId))
  // Between the transition and its first plan, a re-read already shows the plan as no longer private: the build page
  // opens only once the first plan was asked for (or its start failed and the owner chose to go on).
  const [starting, setStarting] = useState(false)
  const [halt, setHalt] = useState<Halt>()
  // The page scrolls inside the workspace shell (which clips its main area), like the build session.
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="private-plan-scroll">
      {accessLost(query.error) ? <HiddenDraft draftId={draftId} /> : (
        <ResourceBoundary query={query} resetKey={draftId} loading={<Loading className="px-5" />}>
          {(read, stale) => halt ? <PlanStartHalted halt={halt} onHalt={setHalt} />
            : read.draft.planningOnly || starting ? <PrivatePlan key={draftId} read={read} stale={stale} onStarting={setStarting} onHalt={setHalt} />
            : <OpenBuild draft={read.draft} />}
        </ResourceBoundary>
      )}
    </div>
  )
}

/**
 * The plan is no longer private (in another tab, or before this tab heard back): the route resolves it again and
 * opens the build page, which starts nothing on its own for it in this tab.
 */
function OpenBuild({ draft }: { draft: BuildDraft }) {
  const { me } = useShell()
  const router = useRouter()
  const { id, intent } = draft
  useEffect(() => {
    reserveBuildSession({ id, intent }, me.projectId, me.person.subject, readBuildGroup(me.projectId, me.person.subject, id) ?? '', false)
    void router.invalidate()
  }, [router, id, intent, me.projectId, me.person.subject])
  return <Loading className="px-5" />
}

function PlanStartHalted({ halt, onHalt }: { halt: Halt; onHalt: (halt: Halt) => void }) {
  const { me } = useShell()
  const router = useRouter()
  const [retrying, setRetrying] = useState(false)
  const retry = async () => {
    if (halt.reason !== 'failed') return
    setRetrying(true)
    try {
      // The same key and the same binding: a plan that did start is replayed, never made twice, and a version changed
      // since the approval is refused (412), never planned.
      await privatePlanApi.plan(me.projectId, halt.draft, halt.binding)
      await router.invalidate()
    } catch (error) {
      if (planWriteOutcome(error) === 'changed') onHalt({ reason: 'changed' })
      // Otherwise the notice stays; the owner may try again or go on to the build page.
    } finally {
      setRetrying(false)
    }
  }
  return (
    <div className="mx-auto max-w-3xl p-5" data-testid="private-plan-halted" data-reason={halt.reason}>
      <div role="alert">
        <Notice tone="warning" title={halt.reason === 'failed' ? planText.implement.planFailed : planText.implement.startedChanged} actions={<>
          {halt.reason === 'failed' ? <Button size="sm" tone="primary" loading={retrying} onClick={() => void retry()}>{planText.implement.retryPlan}</Button> : null}
          <Button size="sm" disabled={retrying} onClick={() => void router.invalidate()}>{planText.implement.open}</Button>
        </>} />
      </div>
    </div>
  )
}

function PrivatePlan({ read, stale, onStarting, onHalt }: {
  read: PrivatePlanRead
  stale: ReactNode
  onStarting: (starting: boolean) => void
  onHalt: (halt: Halt) => void
}) {
  const { me, groups, currentGroup } = useShell()
  const { draft, etag } = read
  const projectId = me.projectId
  const subject = me.person.subject
  const queryClient = useQueryClient()
  const router = useRouter()
  const owner = isPlanOwner(draft, subject)
  const capabilities = useQuery(capabilitiesOptions(projectId))
  const readiness = liveReadiness(capabilities)
  const checking = capabilities.isPending
  useDocumentTitle(owner ? planText.page.title(draft.title) : planText.edit.title)
  useEffect(() => { focusHeading('build-title') }, [draft.id])
  const refresh = async () => { await queryClient.refetchQueries({ queryKey: buildKeys.privatePlan(projectId, draft.id), exact: true }) }

  // An idle plan is not re-read on its own. An explicit withdrawal of the caller's permission asks Platform now: a plan
  // no longer readable is then redacted from this page and its cache (private-read.ts), never left on screen.
  const revoked = !readiness.save.ok && readiness.save.blocker === 'permission'
  useEffect(() => { if (revoked) void refresh() }, [revoked])

  // Another person signed in to this tab never sees what the previous one typed (the reads below are per subject too).
  useEffect(() => { forgetOtherSubjects(projectId, subject) }, [projectId, subject])
  const [edit, setEditState] = useState<UnsavedPlan | undefined>(() => owner ? unsavedPlan.read(projectId, subject, draft.id) : undefined)
  const [restored, setRestored] = useState(() => edit !== undefined)
  const setEdit = (next: UnsavedPlan | undefined) => {
    setEditState(next)
    unsavedPlan.write(projectId, subject, draft.id, next)
  }
  const title = edit?.title ?? draft.title
  const intent = edit?.intent ?? draft.intent
  const dirty = edit !== undefined && (edit.title !== draft.title || edit.intent !== draft.intent)
  useUnsavedChangesGuard(dirty, planText.edit.leave)
  const change = (field: 'title' | 'intent', value: string) => {
    const base = edit ?? { title: draft.title, intent: draft.intent, baseTitle: draft.title, baseIntent: draft.intent }
    setEdit({ ...base, [field]: value })
  }

  const [busy, setBusy] = useState<PlanAction>()
  const [editNotice, setEditNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string }>()
  const recheck = () => void queryClient.invalidateQueries({ queryKey: capabilitiesOptions(projectId).queryKey, exact: true })
  /** What a refused or failed write tells the owner; a refusal naming its prerequisite reads as that prerequisite. */
  const answered = (action: PlanAction, error: unknown, outcome: PlanWriteOutcome, copy: { refused: string; unconfirmed: string; failed: string; changed?: string; gone?: string }) => {
    if (outcome === 'refused') {
      const blocker = planRefusal(error)
      return blocker ? blockerText(action, { ...readiness, [action]: { ok: false, blocker } } as PlanReadiness) ?? copy.refused : copy.refused
    }
    return outcome === 'changed' ? copy.changed ?? copy.failed : outcome === 'unconfirmed' ? copy.unconfirmed
      : outcome === 'gone' ? copy.gone ?? planText.page.gone : copy.failed
  }

  const titleInvalid = !title.trim() || [...title.trim()].length > TITLE_MAX
  const overflow = intentOverflow(intent)
  const canEdit = owner && busy === undefined
  const save = async () => {
    if (!edit || !dirty || !canEdit || titleInvalid || overflow > 0 || !intent.trim()) return
    if (!readiness.save.ok) return
    // Saved elsewhere meanwhile: never overwrite words the owner has not seen. The newest plan is on screen now, so
    // the next save is a deliberate one over it.
    if (draft.title !== edit.baseTitle || draft.intent !== edit.baseIntent) {
      setEdit({ ...edit, baseTitle: draft.title, baseIntent: draft.intent })
      setEditNotice({ tone: 'warning', text: planText.edit.changed })
      return
    }
    if (!etag) { setEditNotice({ tone: 'warning', text: planText.edit.noValidator }); return }
    setBusy('save')
    setEditNotice(undefined)
    try {
      const changed = { ...(title.trim() !== draft.title ? { title: title.trim() } : {}), ...(intent.trim() !== draft.intent ? { intent: intent.trim() } : {}) }
      if (Object.keys(changed).length) await privatePlanApi.edit(projectId, draft.id, changed, etag)
      setEdit(undefined)
      setRestored(false)
      setEditNotice({ tone: 'info', text: planText.edit.saved })
    } catch (error) {
      if (isSessionExpiredError(error)) return
      const outcome = planWriteOutcome(error)
      setEditNotice({ tone: outcome === 'unconfirmed' || outcome === 'changed' ? 'warning' : 'error', text: answered('save', error, outcome, planText.edit) })
      if (outcome === 'refused') recheck()
    } finally {
      setBusy(undefined)
      await refresh()
    }
  }

  // Consulting: one explicit question at a time. The consent names exactly the question typed and the version on
  // screen when it was given (never carried over a reload): editing the question or a new version clears it.
  const keptQuestion = useMemo(() => owner ? pendingConsult.read(projectId, subject, draft.id) : undefined, [owner, projectId, subject, draft.id])
  const [question, setQuestion] = useState(keptQuestion?.words ?? '')
  const [consultConsent, setConsultConsent] = useState<{ etag: string; words: string }>()
  const words = question.trim()
  const consulting = !!etag && !!words && consultConsent?.etag === etag && consultConsent.words === words
  const [consultNotice, setConsultNotice] = useState<{ tone: 'warning' | 'error'; text: string } | undefined>(() => keptQuestion ? { tone: 'warning', text: planText.consult.unconfirmed } : undefined)
  const answering = consultationBusy(draft)
  const questionOverflow = replyOverflow(words)
  const consultBlocked = !owner || !etag || !readiness.consult.ok || dirty || answering || busy !== undefined
  const consult = async () => {
    if (consultBlocked || !consulting || questionOverflow > 0) return
    // The key is kept before sending: after a lost answer the same words replay it, never ask twice.
    const pending = pendingConsult.begin(projectId, subject, words, { draftId: draft.id })
    setBusy('consult')
    setConsultNotice(undefined)
    try {
      setConsultConsent(undefined)
      await privatePlanApi.consult(projectId, draft.id, words, pending.key, etag)
      pendingConsult.settle(projectId, subject, draft.id)
      setQuestion('')
    } catch (error) {
      if (isSessionExpiredError(error)) return
      const outcome = planWriteOutcome(error)
      if (outcome !== 'unconfirmed') pendingConsult.settle(projectId, subject, draft.id)
      setConsultNotice({ tone: outcome === 'unconfirmed' ? 'warning' : 'error', text: answered('consult', error, outcome, planText.consult) })
      if (outcome === 'refused') recheck()
    } finally {
      setBusy(undefined)
      await refresh()
    }
  }

  // Implementing: consent binds the version on screen and every input shown with it; another version needs a new consent.
  const [approved, setApproved] = useState<{ etag: string; inputs: PlanInputs }>()
  const [implementNotice, setImplementNotice] = useState<{ tone: 'warning' | 'error'; text: string }>()
  useEffect(() => {
    if (approved !== undefined && approved.etag !== etag) {
      setApproved(undefined)
      setImplementNotice({ tone: 'warning', text: planText.implement.changed })
    }
  }, [approved, etag])
  // Saving and consulting need no department; building does (never one chosen for the plan here).
  const group = implementGroup(readBuildGroup(projectId, subject, draft.id), me.effectiveGroupIds, resolveBuildGroup(me, groups, currentGroup))
  const approvable = approvableInputs(draft)
  const implementBlocked = !owner || !readiness.implement.ok || !group.ok || dirty || answering || busy !== undefined || !etag || !approvable
  const approvedNow = approved !== undefined && approved.etag === etag
  /**
   * The first plan, only for a version that is no longer private, carries its own validator and holds exactly the
   * approved inputs (the transition's answer, or the plan read back after a lost one). Anything else starts nothing.
   */
  const continueToPlan = async (current: PrivatePlanRead, inputs: PlanInputs, specHash: string): Promise<boolean> => {
    // Anything attached meanwhile (a workbook, an analysis, a design) would go out with the plan unseen: never planned.
    const now = approvableInputs(current.draft)
    if (current.draft.planningOnly || !current.etag || current.draft.creationPlanGenerations.length || !now || !sameInputs(now, inputs)) return false
    const binding = { etag: current.etag, specSha256: specHash }
    try {
      await privatePlanApi.plan(projectId, current.draft, binding)
    } catch (error) {
      if (isSessionExpiredError(error)) return true
      onHalt(planWriteOutcome(error) === 'changed' ? { reason: 'changed' } : { reason: 'failed', draft: current.draft, binding })
      return true
    }
    await router.invalidate()
    return true
  }
  const implement = async () => {
    if (implementBlocked || !approved || !approvedNow) return
    const { inputs } = approved
    setBusy('implement')
    onStarting(true)
    setImplementNotice(undefined)
    try {
      const specHash = await specSha256(inputs.specMarkdown)
      reserveBuildSession(draft, projectId, subject, group.ok ? group.groupId : '', true)
      // Answered without a usable validator or with other inputs, what happened is read back below like a lost answer.
      let outcome: PlanWriteOutcome = 'unconfirmed'
      let failure: unknown
      try {
        const transitioned = await privatePlanApi.startImplementation(projectId, draft.id, approved.etag)
        if (await continueToPlan(transitioned, inputs, specHash)) return
      } catch (error) {
        if (isSessionExpiredError(error)) return
        outcome = planWriteOutcome(error)
        failure = error
      }
      setApproved(undefined)
      if (outcome === 'unconfirmed') {
        // Read back before anything else: a transition that happened continues to its first plan only when the plan
        // read back is exactly the approved one; nothing is resent, and nothing else starts on its own.
        const current = await queryClient.fetchQuery({ ...privatePlanOptions(projectId, draft.id), staleTime: 0 }).catch(() => undefined)
        if (current && !current.draft.planningOnly) {
          // A first plan another tab already started is the build page's to show; nothing is started here.
          if (current.draft.creationPlanGenerations.length) await router.invalidate()
          else if (!(await continueToPlan(current, inputs, specHash))) onHalt({ reason: 'changed' })
          return
        }
      }
      setImplementNotice({ tone: outcome === 'changed' || outcome === 'unconfirmed' ? 'warning' : 'error', text: answered('implement', failure, outcome, planText.implement) })
      if (outcome === 'refused') recheck()
      await refresh()
    } finally {
      setBusy(undefined)
      onStarting(false)
    }
  }

  const turns = consultationTurns(draft)
  const consultReason = !readiness.consult.ok ? (checking ? planText.readiness.checking : blockerText('consult', readiness))
    : dirty ? planText.consult.saveFirst : !etag ? planText.edit.noValidator : undefined
  const implementReason = !approvable ? planText.implement.attached
    : !readiness.implement.ok ? (checking ? planText.readiness.checking : blockerText('implement', readiness))
    : !group.ok ? planText.implement[group.reason]
    : dirty ? planText.implement.saveFirst : answering ? planText.implement.consulting : !etag ? planText.edit.noValidator : undefined

  // Nothing of someone else's plan is shown, not even its words or the AI's answers.
  if (!owner) {
    return (
      <div className="mx-auto max-w-3xl space-y-6 p-5" data-testid="private-plan" data-owner="false">
        <h1 id="build-title" tabIndex={-1} className="text-xl font-semibold text-stone-900 focus:outline-none">{planText.edit.title}</h1>
        <Notice tone="warning" actions={<LinkButton href={paths.drafts()} size="sm">{planText.page.back}</LinkButton>}>{planText.page.notOwner}</Notice>
      </div>
    )
  }
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-5" data-testid="private-plan" data-draft-id={draft.id}>
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 id="build-title" tabIndex={-1} className="min-w-0 break-words text-xl font-semibold text-stone-900 focus:outline-none">{draft.title}</h1>
          <span className="inline-flex items-center gap-1 rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-medium text-stone-700"><Lock aria-hidden className="size-3.5" />{planText.page.badge}</span>
        </div>
        <p className="text-sm text-stone-600">{planText.page.lead}</p>
      </header>
      {stale}
      <PlanReadinessList id="private-plan-readiness" readiness={readiness} checking={checking} />

      <section aria-labelledby="private-plan-edit-title" className="space-y-4">
        <h2 id="private-plan-edit-title" className="text-base font-semibold text-stone-900">{planText.edit.title}</h2>
        {restored && dirty ? <Notice actions={<Button size="sm" onClick={() => { setEdit(undefined); setRestored(false) }}>{planText.edit.discard}</Button>}>{planText.edit.restored}</Notice> : null}
        <Field id="private-plan-name" label={planText.edit.name} error={titleInvalid ? <span role="status">{planText.edit.nameInvalid(TITLE_MAX)}</span> : undefined}>
          <TextInput id="private-plan-name" value={title} readOnly={!canEdit} invalid={titleInvalid} onChange={(event) => change('title', event.target.value)} autoComplete="off" />
        </Field>
        <Field id="private-plan-intent" label={planText.edit.intent} error={overflow > 0 ? <span role="status">{planText.edit.tooLong(INTENT_MAX)}</span> : undefined}>
          <TextArea id="private-plan-intent" value={intent} readOnly={!canEdit} invalid={overflow > 0} rows={8} onChange={(event) => change('intent', event.target.value)} />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="primary" loading={busy === 'save'} disabled={!dirty || !canEdit || !readiness.save.ok || titleInvalid || overflow > 0 || !intent.trim()} onClick={() => void save()}>{planText.edit.save}</Button>
          {dirty ? <p role="status" className="text-sm text-amber-800">{planText.edit.unsaved}</p> : null}
          {!readiness.save.ok && !checking ? <p className="text-sm text-stone-600">{blockerText('save', readiness)}</p> : null}
        </div>
        {editNotice ? <div role={editNotice.tone === 'info' ? 'status' : 'alert'}><Notice tone={editNotice.tone} actions={editNotice.tone !== 'info' ? <Button size="sm" onClick={() => void refresh()}>{planText.edit.reread}</Button> : undefined}>{editNotice.text}</Notice></div> : null}
      </section>

      <section aria-labelledby="private-plan-consult-title" className="space-y-4 border-t border-stone-200 pt-6">
        <h2 id="private-plan-consult-title" className="text-base font-semibold text-stone-900">{planText.consult.title}</h2>
        <p className="text-sm text-stone-600">{planText.consult.lead}</p>
        <Transcript turns={turns} />
        <div className="space-y-3">
          <Field id="private-plan-question" label={planText.consult.message} error={questionOverflow > 0 ? <span role="status">{planText.consult.tooLong(REPLY_LIMIT)}</span> : undefined}>
            <TextArea id="private-plan-question" value={question} rows={3} readOnly={busy === 'consult'} invalid={questionOverflow > 0}
              onChange={(event) => { setQuestion(event.target.value); setConsultConsent(undefined); setConsultNotice(undefined) }} />
          </Field>
          <PlanInputsReview testId="private-plan-consult-inputs" heading={planText.consult.review} draft={draft} fields={['intent', 'spec']} question={words} />
          <Checkbox id="private-plan-consult-consent" checked={consulting} disabled={consultBlocked || !words || questionOverflow > 0}
            onCheckedChange={(checked) => setConsultConsent(checked && etag ? { etag, words } : undefined)} label={planText.consult.consent} />
          <div className="flex flex-wrap items-center gap-3">
            <Button tone="primary" icon={<Send className="size-4" />} loading={busy === 'consult'} disabled={consultBlocked || !consulting || questionOverflow > 0} onClick={() => void consult()}>
              {keptQuestion && words === keptQuestion.words ? planText.consult.resend : planText.consult.send}
            </Button>
            {consultReason ? <p className="text-sm text-stone-600">{consultReason}</p> : null}
          </div>
          {consultNotice ? <div role="alert"><Notice tone={consultNotice.tone}>{consultNotice.text}</Notice></div> : null}
        </div>
      </section>

      <section aria-labelledby="private-plan-implement-title" className="space-y-4 border-t border-stone-200 pt-6">
        <h2 id="private-plan-implement-title" className="text-base font-semibold text-stone-900">{planText.implement.title}</h2>
        <p className="text-sm text-stone-600">{planText.implement.lead}</p>
        <PlanInputsReview testId="private-plan-implement-inputs" heading={planText.implement.review} draft={draft} fields={['title', 'intent', 'spec', 'architecture']} />
        <Checkbox id="private-plan-implement-consent" checked={approvedNow} disabled={implementBlocked}
          onCheckedChange={(checked) => {
            setImplementNotice(undefined)
            // The consent is for this version only: the one whose inputs are shown above.
            setApproved(checked && etag && approvable ? { etag, inputs: approvable } : undefined)
          }} label={planText.implement.consent} />
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="primary" icon={<Sparkles className="size-4" />} loading={busy === 'implement'} disabled={implementBlocked || !approvedNow} onClick={() => void implement()}>{planText.implement.start}</Button>
          {implementReason ? <p className="text-sm text-stone-600">{implementReason}</p> : null}
        </div>
        {implementNotice ? <div role="alert"><Notice tone={implementNotice.tone}>{implementNotice.text}</Notice></div> : null}
      </section>
    </div>
  )
}

/**
 * The first plan of a plan that left private planning ended without a plan, before any conversation (asynchronously,
 * or after this tab was closed): the build session has nothing to continue from, so this page offers the one explicit
 * retry. It shows every input the plan receives, needs a consent for exactly that version, sends nothing on its own,
 * and binds the plan to the version (`If-Match`) and the approved specification. Its key follows the draft
 * (`planKey`): a resend after an uncertain answer replays, a retry after a plan that definitively failed is new.
 */
export function needsPlanRetry(draft: BuildDraft, subject: string): boolean {
  if (draft.creationPlanGenerations.length) return firstPlanStalled(draft)
  const session = readBuildSession(draft.id)
  return session?.fromPrivatePlan === true && session.ownerSubject === subject && session.projectId === draft.projectId
    && firstPlanStalled(draft, true)
}

export function FirstPlanRetryPage({ draftId }: { draftId: string }) {
  const { me } = useShell()
  const query = useQuery(privatePlanOptions(me.projectId, draftId))
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="private-plan-scroll">
      {accessLost(query.error) ? <HiddenDraft draftId={draftId} /> : (
        <ResourceBoundary query={query} resetKey={draftId} loading={<Loading className="px-5" />}>
          {(read, stale) => <FirstPlanRetry key={draftId} read={read} stale={stale} />}
        </ResourceBoundary>
      )}
    </div>
  )
}

function FirstPlanRetry({ read, stale }: { read: PrivatePlanRead; stale: ReactNode }) {
  const { me } = useShell()
  const queryClient = useQueryClient()
  const { draft, etag } = read
  const projectId = me.projectId
  const owner = isPlanOwner(draft, me.person.subject)
  const inputs = approvableInputs(draft)
  const stalled = needsPlanRetry(draft, me.person.subject)
  useDocumentTitle(planText.page.title(draft.title))
  useEffect(() => { focusHeading('build-title') }, [draft.id])
  const reread = async () => {
    await Promise.all([
      queryClient.refetchQueries({ queryKey: buildKeys.privatePlan(projectId, draft.id), exact: true }),
      queryClient.invalidateQueries({ queryKey: buildKeys.draft(projectId, draft.id), exact: true }),
    ])
  }
  // Read here as moved on (a plan started elsewhere, say): the build page re-reads its draft and continues.
  useEffect(() => { if (!stalled) void queryClient.invalidateQueries({ queryKey: buildKeys.draft(projectId, draft.id), exact: true }) }, [stalled, queryClient, projectId, draft.id])
  const [approved, setApproved] = useState<{ etag: string; inputs: PlanInputs }>()
  const approvedNow = !!etag && approved?.etag === etag
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: 'warning' | 'error'; text: string }>()
  const blocked = !owner || !stalled || !etag || !inputs || busy
  const retry = async () => {
    if (blocked || !approved || !approvedNow || !sameInputs(approved.inputs, inputs)) return
    setBusy(true)
    setNotice(undefined)
    try {
      await privatePlanApi.plan(projectId, draft, { etag: approved.etag, specSha256: await specSha256(approved.inputs.specMarkdown) })
      setApproved(undefined)
    } catch (error) {
      if (isSessionExpiredError(error)) return
      const outcome = planWriteOutcome(error)
      // An uncertain answer keeps the consent: pressing again resends the same plan under the same key (replayed).
      if (outcome !== 'unconfirmed') setApproved(undefined)
      setNotice({
        tone: outcome === 'unconfirmed' || outcome === 'changed' ? 'warning' : 'error',
        text: outcome === 'unconfirmed' ? planText.retry.unconfirmed : outcome === 'changed' ? planText.implement.changed
          : outcome === 'refused' ? planText.implement.refused : outcome === 'gone' ? planText.page.gone : planText.implement.failed,
      })
    } finally {
      setBusy(false)
      await reread()
    }
  }
  if (!owner) {
    return (
      <div className="mx-auto max-w-3xl space-y-6 p-5" data-testid="first-plan-retry" data-owner="false">
        <h1 id="build-title" tabIndex={-1} className="text-xl font-semibold text-stone-900 focus:outline-none">{draft.title}</h1>
        <Notice tone="warning" actions={<LinkButton href={paths.drafts()} size="sm">{planText.page.back}</LinkButton>}>{planText.page.notOwner}</Notice>
      </div>
    )
  }
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-5" data-testid="first-plan-retry" data-draft-id={draft.id}>
      <header className="space-y-2">
        <h1 id="build-title" tabIndex={-1} className="min-w-0 break-words text-xl font-semibold text-stone-900 focus:outline-none">{draft.title}</h1>
        <div role="status"><Notice tone="warning" title={planText.retry.title}>{planText.retry.lead}</Notice></div>
      </header>
      {stale}
      <section aria-labelledby="first-plan-retry-title" className="space-y-4">
        <h2 id="first-plan-retry-title" className="text-base font-semibold text-stone-900">{planText.retry.heading}</h2>
        {inputs ? <PlanInputsReview testId="first-plan-retry-inputs" heading={planText.implement.review} draft={draft} fields={['title', 'intent', 'spec', 'architecture']} />
          : <Notice tone="warning">{planText.implement.attached}</Notice>}
        <Checkbox id="first-plan-retry-consent" checked={approvedNow} disabled={blocked}
          onCheckedChange={(checked) => {
            setNotice(undefined)
            setApproved(checked && etag && inputs ? { etag, inputs } : undefined)
          }} label={planText.retry.consent} />
        <div className="flex flex-wrap items-center gap-3">
          <Button tone="primary" icon={<Sparkles className="size-4" />} loading={busy} disabled={blocked || !approvedNow} onClick={() => void retry()}>{planText.retry.start}</Button>
          {!etag ? <p className="text-sm text-stone-600">{planText.edit.noValidator}</p> : null}
        </div>
        {notice ? <div role="alert"><Notice tone={notice.tone} actions={<Button size="sm" disabled={busy} onClick={() => void reread()}>{planText.edit.reread}</Button>}>{notice.text}</Notice></div> : null}
      </section>
    </div>
  )
}

/**
 * What the AI receives with a consent: the saved words (and name), every input written independently of them that
 * the operation sends (a specification of its own to a consultation, also an architecture to the first plan), and for
 * a consultation the question. Nothing the AI may receive is hidden from the consent it is given under.
 */
function PlanInputsReview({ testId, heading, draft, fields, question }: {
  testId: string
  heading: string
  draft: BuildDraft
  fields: readonly ('title' | 'intent' | 'spec' | 'architecture')[]
  question?: string
}) {
  const extra = independentInputs(draft)
  const item = (key: string, label: string, value: string, mono = false) => (
    <div key={key} data-testid={`plan-input-${key}`}>
      <dt className="text-xs font-medium text-stone-500">{label}</dt>
      <dd className={mono ? 'mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded border border-stone-200 bg-white p-2 font-mono text-xs text-stone-800' : 'mt-1 whitespace-pre-wrap break-words text-sm text-stone-800'}>{value}</dd>
    </div>
  )
  return (
    <div className="rounded-lg border border-stone-200 bg-stone-50 p-4" data-testid={testId}>
      <h3 className="text-xs font-medium text-stone-500">{heading}</h3>
      <dl className="mt-2 space-y-3">
        {fields.includes('title') ? item('title', planText.inputs.title, draft.title) : null}
        {fields.includes('intent') ? item('intent', planText.inputs.intent, draft.intent) : null}
        {fields.includes('spec') && extra.spec !== undefined ? item('spec', planText.inputs.spec, extra.spec, true) : null}
        {fields.includes('architecture') && extra.architecture !== undefined ? item('architecture', planText.inputs.architecture, extra.architecture, true) : null}
        {question !== undefined ? item('question', planText.inputs.question, question || planText.inputs.noQuestion) : null}
      </dl>
    </div>
  )
}

function Transcript({ turns }: { turns: BuildTurn[] }) {
  if (!turns.length) return <p className="text-sm text-stone-500">{planText.consult.empty}</p>
  return (
    <ol className="space-y-4" aria-live="polite">
      {turns.map((turn) => {
        const state = jobState(turn)
        return (
          <li key={turn.id} className="space-y-2" data-testid="private-plan-turn">
            <div className="rounded-lg bg-stone-100 px-3 py-2 text-sm">
              <span className="block text-xs font-medium text-stone-500">{planText.consult.you}</span>
              <span className="whitespace-pre-wrap break-words text-stone-900">{turn.userMessage}</span>
            </div>
            <div className="rounded-lg border border-stone-200 px-3 py-2 text-sm">
              <span className="block text-xs font-medium text-stone-500">{planText.consult.ai}</span>
              {state === 'active' ? <span role="status" className="text-stone-600">{planText.consult.thinking}</span>
                : state === 'unknown' ? <span className="text-stone-600">{planText.consult.unknownState}</span>
                : isOneOf(turn.status, 'failed') ? <span className="text-bad-ink">{planText.consult.failed}</span>
                : <span className="whitespace-pre-wrap break-words text-stone-900">{turn.assistantMessage ?? ''}</span>}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
