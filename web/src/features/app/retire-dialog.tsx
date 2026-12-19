import { useQuery } from '@tanstack/react-query'
import { Archive, Trash2 } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import { lifecycleApi, type RetirementPlan } from '../../api/lifecycle'
import { platformErrorEnvelope } from '../../api/platform-error'
import { useMe } from '../../api/queries/console'
import { copy } from '../../copy'
import type { AppView } from '../../model/app'
import type { BusinessApp } from '../../model/contracts/console'
import { ActionError, Button, Dialog, LoadFailed, Loading, Notice, TextInput } from '../../ui'
import { text } from './copy'
import { retirementPlanKey, useAppRetirement } from './mutations'
import { retireText } from './retire-copy'
import { DatabaseCustody } from './retire-databases'
import { blockerLines, mayBeAccepted, planItem, retirable, snapshotsFirst, type RetirementDatabase, type RetirementTicket } from './retirement'

/** What a retirement deletes and keeps, in the user's words, and how each database is protected. */
function PlanLists({ remove, retain, databases }: { remove: readonly string[]; retain: readonly string[]; databases?: readonly RetirementDatabase[] }) {
  return (
    <div className="space-y-4">
      <PlanList title={retireText.removeTitle} entries={remove} icon={<Trash2 aria-hidden className="text-bad" />} testId="retire-remove" />
      <PlanList title={retireText.retainTitle} entries={retain} icon={<Archive aria-hidden className="text-ok" />} testId="retire-retain" />
      {databases?.length ? <DatabaseCustody databases={databases} testId="retire-databases" /> : null}
    </div>
  )
}

function PlanList({ title, entries, icon, testId }: { title: string; entries: readonly string[]; icon: ReactNode; testId: string }) {
  const id = useId()
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="text-sm font-medium text-stone-900">{title}</h3>
      {entries.length ? (
        <ul data-testid={testId} className="mt-1.5 space-y-1 [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0">
          {entries.map((entry) => (
            <li key={entry} className="flex gap-2 break-words">{icon}<span className="min-w-0">{planItem(entry)}</span></li>
          ))}
        </ul>
      ) : (
        <p data-testid={testId} className="mt-1.5 text-stone-500">{retireText.nothing}</p>
      )}
    </section>
  )
}

function Blockers({ title, lines, next }: { title: string; lines: readonly string[]; next?: string }) {
  return (
    <Notice tone="error" title={title}>
      {lines.map((line) => <p key={line}>{line}</p>)}
      {next ? <p className="mt-1">{next}</p> : null}
    </Notice>
  )
}

/** Every database is snapshotted before anything goes, and the app is down meanwhile; a snapshot is not a proven restore. */
const SnapshotsFirstNotice = () => <Notice tone="warning" title={retireText.databases.snapshotsFirst.title}>{retireText.databases.snapshotsFirst.body}</Notice>

// Components, not module-level elements: the wording is read at render time, in the current language.
const DeniedNotice = () => <Notice tone="error" title={retireText.denied.title}>{retireText.denied.body}</Notice>
const UnansweredNotice = () => <Notice tone="warning" title={retireText.unanswered.title}>{retireText.unanswered.body}</Notice>

/**
 * Deleting an app Platform created through its lifecycle (`app.applicationId`): Platform previews what goes and what
 * stays, the user types the app's name for that plan, and the confirmed request is resent unchanged until Platform
 * says the app is deleted; only then does the console record go. Mounted while open, so each opening previews afresh.
 */
export function RetireAppDialog({ projectId, app, view, onClose }: { projectId: string; app: BusinessApp; view: AppView; onClose: () => void }) {
  const me = useMe().data
  const retirement = useAppRetirement(projectId, app, me.person.subject)
  const { ticket, finished } = retirement
  const applicationId = app.applicationId ?? ''
  const stackId = ticket?.stackId ?? app.stackId ?? view.stack?.id
  const preview = useQuery({
    queryKey: retirementPlanKey(projectId, applicationId, stackId ?? ''),
    queryFn: () => lifecycleApi.planRetirement(projectId, applicationId, { stackId: stackId! }),
    // A retirement Platform called off is followed by a fresh plan (see `settle`); any other ticket shows its own plan.
    enabled: (!ticket || !!ticket.aborted) && !finished && !!stackId,
    // One preview per confirmation: a refetch must never swap the plan the user is typing the name for.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  // A name is confirmed for one plan and one display name. Forget it even
  // when another editor later restores the original name.
  const [typed, setTyped] = useState<{ fingerprint: string; name: string; value: string }>()
  if (typed && (typed.name !== app.displayName || typed.fingerprint !== preview.data?.fingerprint)) setTyped(undefined)
  const close = (next: boolean) => {
    if (next || retirement.busy) return
    onClose()
    if (finished) void retirement.leave()
  }

  let body: ReactNode
  let actions: ReactNode
  if (finished) {
    body = <Finished ticket={finished} />
    actions = <Button tone="primary" onClick={() => close(false)}>{copy.common.close}</Button>
  } else if (ticket && !ticket.aborted) {
    const step = ticketStep(ticket, retirement.sending, !!retirement.sendError)
    body = (
      <div className="space-y-4">
        {step.notice}
        {ticket.stage !== 'deleted' && snapshotsFirst(ticket.databases) ? <SnapshotsFirstNotice /> : null}
        {ticket.outcome === 'failed' && retirement.sendError ? <ActionError error={retirement.sendError} /> : null}
        {retirement.observeError ? <ActionError error={retirement.observeError} /> : null}
        {retirement.recordError ? <ActionError error={retirement.recordError} /> : null}
        <PlanLists remove={ticket.remove} retain={ticket.retain} databases={ticket.databases} />
        {ticket.operationId ? <p className="text-xs text-stone-500">{retireText.receipt(ticket.operationId)}</p> : null}
      </div>
    )
    const primary = step.primary === 'review'
      ? { label: retireText.actions.review, run: retirement.review, loading: false }
      : step.primary === 'record'
        ? { label: retireText.actions.removeRecord, run: retirement.advance, loading: retirement.removingRecord }
        : step.primary === 'sending'
          ? { label: retireText.sending, run: retirement.advance, loading: true }
          : { label: step.primary === 'advance' ? retireText.actions.advance : retireText.actions.resend, run: retirement.advance, loading: retirement.sending }
    actions = (
      <>
        <Button onClick={() => close(false)} disabled={retirement.busy}>{copy.common.close}</Button>
        {step.review ? <Button onClick={retirement.review} disabled={retirement.busy}>{retireText.actions.review}</Button> : null}
        {ticket.operationId && ticket.stage !== 'deleted' ? (
          <Button onClick={retirement.observe} disabled={retirement.busy} loading={retirement.observing}>{retireText.actions.observe}</Button>
        ) : null}
        <Button tone={step.primary === 'review' ? 'primary' : 'danger'} onClick={primary.run} disabled={retirement.busy} loading={primary.loading}>{primary.label}</Button>
      </>
    )
  } else {
    const plan = stackId && !preview.error ? preview.data : undefined
    const value = typed?.value ?? ''
    // Blocked or unproven evidence never takes a name: an unverified database stops the plan even when no blocker says so.
    const confirmable = !!plan && retirable(plan)
    const ready = confirmable && value.trim() === app.displayName
    const confirm = () => {
      if (!plan || !ready || !stackId) return
      setTyped(undefined)
      retirement.confirm(plan, stackId)
    }
    const fresh = !stackId ? (
      <Notice tone="error">{retireText.missingStack}</Notice>
    ) : preview.isPending ? (
      <Loading label={retireText.checking} />
    ) : preview.error ? (
      platformErrorEnvelope(preview.error)?.status === 403 ? <DeniedNotice /> : <LoadFailed error={preview.error} onRetry={() => void preview.refetch()} />
    ) : plan ? (
      <div className="space-y-4">
        {retirement.unstorable ? <Notice tone="error" title={retireText.unstorable.title}>{retireText.unstorable.body}</Notice> : null}
        <PreviewBody app={app} plan={plan} value={value} onChange={(next) => setTyped({ fingerprint: plan.fingerprint, name: app.displayName, value: next })} onEnter={confirm} />
      </div>
    ) : null
    // Nothing is resent for a called-off retirement: the user reads the fresh plan and types the name again.
    body = ticket?.aborted ? (
      <div className="space-y-4">
        <Notice tone="warning" title={retireText.aborted.title}>
          <p>{retireText.aborted.body}</p>
          {ticket.operationId ? <p className="mt-1 text-xs">{retireText.receipt(ticket.operationId)}</p> : null}
        </Notice>
        {fresh}
      </div>
    ) : fresh
    actions = (
      <>
        <Button onClick={() => close(false)}>{copy.common.cancel}</Button>
        {confirmable ? <Button tone="danger" onClick={confirm} disabled={!ready}>{retireText.confirm}</Button> : null}
      </>
    )
  }

  return (
    <Dialog open onOpenChange={close} title={text.settings.deleteDialogTitle(app.displayName)} footer={actions}>
      {body}
    </Dialog>
  )
}

/**
 * Where a stored retirement stands and what moves it on:
 * - `advance`: Platform accepted it and is clearing or stopped; the same request moves it on;
 * - `resend`: no result was read (lost answer, refusal, reload mid-request); the same request reads it;
 * - `review`: the plan changed before Platform accepted anything; a new plan is confirmed;
 * - `record`: Platform deleted the app and only the console record is left.
 */
function ticketStep(ticket: RetirementTicket, sending: boolean, answered: boolean): { notice: ReactNode; primary: 'advance' | 'resend' | 'review' | 'record' | 'sending'; review: boolean } {
  const accepted = mayBeAccepted(ticket)
  // A refusal before acceptance can be looked at again with a new plan; never once Platform may have accepted it.
  const review = !accepted && (ticket.outcome === 'blocked' || ticket.outcome === 'denied' || ticket.outcome === 'failed')
  if (ticket.stage === 'deleted') {
    return { notice: <Notice tone="warning" title={retireText.recordLeft.title}>{retireText.recordLeft.body}</Notice>, primary: 'record', review: false }
  }
  if (sending && !ticket.stage && !ticket.outcome) return { notice: <Loading label={retireText.sending} />, primary: 'sending', review: false }
  switch (ticket.outcome) {
    case 'changed':
      return accepted
        ? { notice: <Notice tone="error" title={retireText.changedDuring.title}>{retireText.changedDuring.body}</Notice>, primary: 'advance', review: false }
        : { notice: <Notice tone="warning" title={retireText.changed.title}>{retireText.changed.body}</Notice>, primary: 'review', review: false }
    case 'denied':
      return { notice: <DeniedNotice />, primary: 'resend', review }
    case 'blocked':
      return { notice: <Blockers title={retireText.stopped.title} lines={ticketBlockers(ticket)} next={retireText.stopped.next} />, primary: ticket.stage ? 'advance' : 'resend', review }
    case 'failed':
      // ActionError says this answer; after a reload only the unread result is left to say.
      return { notice: answered ? null : <UnansweredNotice />, primary: ticket.stage ? 'advance' : 'resend', review }
    case 'unanswered':
      return { notice: <UnansweredNotice />, primary: 'resend', review: false }
  }
  if (ticket.stage === 'blocked') {
    return { notice: <Blockers title={retireText.stopped.title} lines={ticketBlockers(ticket)} next={retireText.stopped.next} />, primary: 'advance', review: false }
  }
  if (ticket.stage) return { notice: <Notice tone="info" title={retireText.accepted.title}>{retireText.accepted.body}</Notice>, primary: 'advance', review: false }
  // Stored before sending, and no answer read since (the page was left mid-request).
  return { notice: <UnansweredNotice />, primary: 'resend', review: false }
}

const ticketBlockers = (ticket: RetirementTicket) => blockerLines({ blockers: ticket.blockers ?? [], databases: ticket.databases })

/** The plan, its blockers, and the app's name typed for exactly this plan; a blocked or unproven plan takes no name. */
function PreviewBody({ app, plan, value, onChange, onEnter }: { app: BusinessApp; plan: RetirementPlan; value: string; onChange: (value: string) => void; onEnter: () => void }) {
  const inputId = useId()
  const blocked = !retirable(plan)
  return (
    <div className="space-y-4">
      {blocked ? <Blockers title={retireText.blockedTitle} lines={blockerLines(plan)} /> : <p>{retireText.irreversible}</p>}
      {!blocked && snapshotsFirst(plan.databases) ? <SnapshotsFirstNotice /> : null}
      <PlanLists remove={plan.remove} retain={plan.retain} databases={plan.databases} />
      {blocked ? null : (
        <div>
          <label htmlFor={inputId} className="block text-sm text-stone-700">{copy.common.confirmTyping(app.displayName)}</label>
          <TextInput
            id={inputId}
            className="mt-1.5"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onEnter()
            }}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      )}
    </div>
  )
}

/** Platform deleted the app and the console record is gone: what was kept, until the dialog closes. */
function Finished({ ticket }: { ticket: RetirementTicket }) {
  return (
    <div className="space-y-4">
      <Notice tone="success" title={retireText.done.title}>
        {ticket.retain.length ? retireText.done.retained : retireText.done.none}
      </Notice>
      {ticket.retain.length ? (
        <ul data-testid="retire-kept" className="space-y-1 [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0">
          {ticket.retain.map((entry) => (
            <li key={entry} className="flex gap-2 break-words"><Archive aria-hidden className="text-ok" /><span className="min-w-0">{planItem(entry)}</span></li>
          ))}
        </ul>
      ) : null}
      {ticket.databases?.length ? <DatabaseCustody databases={ticket.databases} testId="retire-kept-databases" /> : null}
      {ticket.operationId ? <p className="text-xs text-stone-500">{retireText.receipt(ticket.operationId)}</p> : null}
    </div>
  )
}
