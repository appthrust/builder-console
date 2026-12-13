// What the wizard shows while a create attempt runs and after it failed.
import { useRef, useState } from 'react'
import { LoaderCircle, RotateCw } from 'lucide-react'
import { isConsoleError } from '../../api/console'
import { copy, relativeTime } from '../../copy'
import type { CreateEntry } from '../../model/create'
import { locale } from '../../shell/language'
import { Button, LinkButton, Notice } from '../../ui'
import { text } from './copy'
import type { BusinessApp } from '../../model/contracts/console'
import { createdBeforeSent, type CreateCandidate, type CreateFailed, type LifecycleAttempt, type SubmitPhase } from './submit'

type LegacyPhase = keyof typeof copy.create.phase

/** The submitCreate phases each non-AI entry goes through, in order. */
const ENTRY_PHASES: Record<Exclude<CreateEntry, 'ai'>, readonly SubmitPhase[]> = {
  template: ['draft', 'source', 'checking', 'platform', 'bind'],
  existing: ['draft', 'source', 'checking', 'platform', 'bind'],
  image: ['draft', 'checking', 'platform', 'bind'],
}
/** A lifecycle launch (launch.ts): the draft, the plan's check, then Platform's stages; waiting stays where it was. */
const LAUNCH_PHASES: readonly SubmitPhase[] = ['draft', 'checking', 'application', 'source', 'stack', 'access', 'bind']

/**
 * ひな形 / 作ったコードから / イメージ: the current phase and how far along it is. `launch`: the lifecycle launch's stages,
 * whose end is the app created and registered here; its build and URL follow on the app page, as the hint says.
 */
export function CreatingPanel({ entry, phase, launch }: { entry: Exclude<CreateEntry, 'ai'>; phase: SubmitPhase; launch?: boolean }) {
  const phases = launch ? LAUNCH_PHASES : ENTRY_PHASES[entry]
  // A launch waiting or cancelling (no place in the list) keeps the bar where it got to.
  const furthest = useRef(0)
  furthest.current = Math.max(furthest.current, phases.indexOf(phase))
  const done = launch ? furthest.current : Math.max(0, phases.indexOf(phase))
  const label = launch && phase in text.launch.phase ? text.launch.phase[phase as keyof typeof text.launch.phase] : copy.create.phase[phase as LegacyPhase]
  return (
    <div className="rounded-lg border border-stone-200 bg-stone-50 px-4 py-4" data-testid="create-running">
      <p className="text-sm font-semibold text-stone-900">{copy.progress.title}</p>
      <p role="status" className="mt-2 flex items-center gap-2 text-sm text-stone-700">
        <LoaderCircle aria-hidden className="size-4 animate-spin text-accent" />
        {label}
      </p>
      <div
        role="progressbar"
        aria-label={copy.progress.title}
        aria-valuemin={0}
        aria-valuemax={phases.length}
        aria-valuenow={done}
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-stone-200"
      >
        <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${((done + 0.5) / phases.length) * 100}%` }} />
      </div>
      <p className="mt-2 text-xs text-stone-500">{launch ? text.launch.hint : text.creatingHint}</p>
    </div>
  )
}

/**
 * A lifecycle launch (launch.ts) that is not running now: why it stopped, the stage it is at, and what can be done.
 * Going on is the wizard's primary button (「続きから作る」), which resends a lost request under its key or resumes the
 * operation; this notice holds the rest: cancel (confirmed first), keep cancelling, start over after a cancel
 * elsewhere. A held request is never given up here: only it is ever sent again. `failure`: the server's words when the
 * last attempt was refused.
 */
export function LifecycleNotice({ launch, failure, waiting, reading, readFailed, cancelling, onCancel, onRestart }: {
  launch: LifecycleAttempt
  failure?: CreateFailed
  /** The last attempt stopped because Platform was still preparing. */
  waiting: boolean
  /** The operation's state is being read (a reload, another device). */
  reading: boolean
  readFailed: boolean
  cancelling: boolean
  onCancel: () => void
  onRestart: () => void
}) {
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const abandon = <LinkButton to="/" tone="ghost" size="sm">{text.abandon}</LinkButton>
  const stage = launch.stage ? text.launch.stage[launch.stage] : undefined
  const cancel = launch.operationId ? (
    confirmingCancel ? null : <Button size="sm" tone="secondary" disabled={cancelling} onClick={() => setConfirmingCancel(true)}>{text.launch.cancel}</Button>
  ) : null
  const view = launch.held && !launch.operationId
    ? { tone: 'error' as const, title: text.launch.held.title, body: text.launch.held.body, actions: abandon }
    : !launch.operationId
      ? { tone: 'warning' as const, title: text.launch.unknown.title, body: text.launch.unknown.body, actions: abandon }
      : launch.stage === 'cancelled'
        ? { tone: 'warning' as const, title: text.launch.cancelledElsewhere.title, body: text.launch.cancelledElsewhere.body, actions: <>
          <Button size="sm" onClick={onRestart}>{text.launch.cancelledElsewhere.restart}</Button>{abandon}</> }
        : launch.cancelRequested || launch.stage === 'cancelling' || launch.continuation?.action === 'cancel'
          ? launch.stage === 'blocked'
            ? { tone: 'error' as const, title: text.launch.cancelBlocked.title, body: text.launch.cancelBlocked.body, actions: <>
              <Button size="sm" loading={cancelling} onClick={onCancel}>{text.launch.cancelling.continue}</Button>{abandon}</> }
            : { tone: 'warning' as const, title: text.launch.cancelling.title, body: text.launch.cancelling.body, actions: <>
              <Button size="sm" loading={cancelling} onClick={onCancel}>{text.launch.cancelling.continue}</Button>{abandon}</> }
          : launch.stage === 'blocked'
            ? { tone: 'error' as const, title: text.launch.blocked.title, body: text.launch.blocked.body, actions: <>{cancel}{abandon}</> }
            : launch.stage === 'ready'
              ? { tone: 'info' as const, title: text.launch.ready.title, body: text.launch.ready.body, actions: abandon }
              : waiting
                ? { tone: 'warning' as const, title: text.launch.waiting.title, body: text.launch.waiting.body, actions: <>{cancel}{abandon}</> }
                : { tone: 'info' as const, title: text.launch.running.title, body: text.launch.running.body, actions: <>{cancel}{abandon}</> }
  return (
    <Notice tone={view.tone} title={view.title} actions={view.actions}>
      <div data-testid="create-launch" data-stage={launch.stage ?? 'unknown'}>
        <p>{view.body}</p>
        {stage ? <p className="mt-1" data-testid="create-launch-stage">{text.launch.stageNow(stage)}</p> : null}
        {failure?.data ? <p className="mt-1 break-words">{failure.data.message}</p> : null}
        {reading ? <p className="mt-1 flex items-center gap-2" role="status"><LoaderCircle aria-hidden className="size-4 animate-spin" />{text.launch.checking}</p> : null}
        {readFailed && !reading ? <p className="mt-1" role="status">{text.launch.readFailed}</p> : null}
        {confirmingCancel ? (
          <div className="mt-3 rounded-md border border-current/20 px-3 py-2" role="group" aria-label={text.launch.cancel}>
            <p>{text.launch.cancelConfirm}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" tone="danger" loading={cancelling} onClick={() => { setConfirmingCancel(false); onCancel() }}>{text.launch.cancelYes}</Button>
              <Button size="sm" tone="secondary" disabled={cancelling} onClick={() => setConfirmingCancel(false)}>{text.launch.cancelNo}</Button>
            </div>
          </div>
        ) : null}
      </div>
    </Notice>
  )
}

/**
 * A launch's Console draft create got no readable answer: a draft may exist. Nothing creates another or picks one by
 * its name; the user chooses one of their own drafts (`drafts`: not bound, not linked to an operation) to go on with.
 */
export function DraftUnknownNotice({ drafts, loading, failed, onReload, onChoose }: {
  drafts: readonly BusinessApp[]
  loading: boolean
  failed: boolean
  onReload: () => void
  onChoose: (draft: BusinessApp) => void
}) {
  return (
    <Notice tone="warning" title={text.launch.draftUnknown.title} actions={<>
      <Button size="sm" tone="secondary" icon={<RotateCw />} loading={loading} onClick={onReload}>{text.launch.draftUnknown.reload}</Button>
      <LinkButton to="/" tone="ghost" size="sm">{text.abandon}</LinkButton>
    </>}>
      <div data-testid="create-draft-unknown">
        <p>{text.launch.draftUnknown.body}</p>
        {loading ? <p className="mt-2" role="status">{text.launch.draftUnknown.loading}</p>
          : failed ? <p className="mt-2" role="status">{text.launch.draftUnknown.loadFailed}</p>
            : drafts.length === 0 ? <p className="mt-2" role="status">{text.launch.draftUnknown.none}</p>
              : (
                <ul className="mt-3 space-y-2" aria-label={text.launch.draftUnknown.listLabel}>
                  {drafts.map((draft) => (
                    <li key={draft.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-current/20 px-3 py-2">
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium break-words">{draft.displayName}</span>
                        <span className="block text-xs opacity-80 break-all">{draft.group ? `${draft.group.name} / ${draft.slug}` : draft.slug}</span>
                        <span className="block text-xs opacity-80">{text.launch.draftUnknown.createdAt(new Date(draft.createdAt).toLocaleString(locale()))}</span>
                      </span>
                      <Button size="sm" onClick={() => onChoose(draft)}>{text.launch.draftUnknown.choose}</Button>
                    </li>
                  ))}
                </ul>
              )}
      </div>
    </Notice>
  )
}

/** The launch's progress could not be saved in this browser, so nothing was sent; the user frees or allows storage. */
export function StorageNotice() {
  return (
    <Notice tone="error" title={text.launch.storage.title} actions={<LinkButton to="/" tone="ghost" size="sm">{text.abandon}</LinkButton>}>
      <p data-testid="create-storage-unavailable">{text.launch.storage.body}</p>
    </Notice>
  )
}

/** Platform answered that the launch is cancelled; nothing of it is kept, and the next 作る starts anew. */
export function LaunchCancelledNotice() {
  return (
    <Notice tone="success" title={text.launch.cancelled.title}>
      <p data-testid="create-launch-cancelled">{text.launch.cancelled.body}</p>
    </Notice>
  )
}

/**
 * A re-read of the connection catalog failed: what was read before stays on
 * screen (same notice as ResourceBoundary's stale state), and create waits.
 */
export function StaleCatalogNotice({ readAt, retrying, onRetry }: { readAt: number; retrying: boolean; onRetry: () => void }) {
  return (
    <Notice tone="warning" actions={<Button size="sm" icon={<RotateCw />} loading={retrying} onClick={onRetry}>{copy.common.retry}</Button>}>
      {copy.common.refreshFailed(relativeTime(new Date(readAt).toISOString()) ?? '')}
    </Notice>
  )
}

/**
 * A create step answered 2xx with an answer this console cannot read: it may
 * have happened. The only action reads the latest state back (design §6: never
 * a generic retry, never a resend); create stays disabled until it has run.
 */
export function UnconfirmedCreateNotice({ confirming, stillUnknown, disabled, onConfirm }: { confirming: boolean; stillUnknown: boolean; disabled: boolean; onConfirm: () => void }) {
  return (
    <Notice tone="warning" title={text.unconfirmed.title} actions={<Button size="sm" loading={confirming} disabled={disabled} onClick={onConfirm}>{text.unconfirmed.confirm}</Button>}>
      <p>{text.unconfirmed.body}</p>
      {stillUnknown ? <p className="mt-1" role="status">{text.unconfirmed.stillUnknown}</p> : null}
    </Notice>
  )
}

/**
 * An earlier create's resend was refused (or it cannot be resent exactly): Platform's refusal does not prove the
 * earlier create failed, so nothing is sent. The actions read the latest state back (a hit is offered as a candidate)
 * and, only once a readback did not find it (or the user said its hit is not theirs), give the earlier create up with
 * its residual risk stated. After "not mine", `onReconsider` offers that hit again. `where` names where it went.
 */
export function UnsettledCreateNotice({ where, searched, confirming, stillUnknown, disabled, onConfirm, onGiveUp, onReconsider }: {
  where: string
  searched: boolean
  confirming: boolean
  stillUnknown: boolean
  disabled: boolean
  onConfirm: () => void
  onGiveUp: () => void
  /** Present while a hit the user said is not theirs can be looked at again (`reconsiderCandidate`). */
  onReconsider?: () => void
}) {
  const actions = <>
    <Button size="sm" loading={confirming} disabled={disabled} onClick={onConfirm}>{text.unconfirmed.confirm}</Button>
    {onReconsider ? <Button size="sm" tone="secondary" disabled={confirming} onClick={onReconsider}>{text.unsettled.reconsider}</Button> : null}
    {searched ? <Button size="sm" tone="secondary" disabled={confirming} onClick={onGiveUp}>{text.unsettled.startOver}</Button> : null}
    <LinkButton to="/" tone="ghost" size="sm">{text.abandon}</LinkButton>
  </>
  return (
    <Notice tone="warning" title={text.unsettled.title} actions={actions}>
      <p>{text.unsettled.body(where)}</p>
      {onReconsider ? <p className="mt-1" data-testid="create-unsettled-not-mine">{text.unsettled.notMine}</p> : null}
      {searched ? <p className="mt-1" role="status" data-testid="create-unsettled-not-found">{text.unsettled.notFound(where)}</p> : null}
      {stillUnknown ? <p className="mt-1" role="status">{text.unconfirmed.stillUnknown}</p> : null}
    </Notice>
  )
}

/**
 * A readback found a resource with the earlier attempt's name where it was sent; Platform's answer does not say which
 * request made it. Nothing is sent until the user chooses: use it (kept as found: the wizard never deletes it, but the
 * app is built on it, and deleting the app later removes its record too, which the notice says) or say it is not theirs
 * (the attempt stays held). A repository's creation time and the earlier request's send time are shown side by side as
 * information; a hint is added when it looks older by this device's clock (`createdBeforeSent`). Both choices always.
 */
export function CandidateNotice({ candidate, onUse, onNotMine }: { candidate: CreateCandidate; onUse: () => void; onNotMine: () => void }) {
  if (candidate.step === 'stack') {
    return (
      <Notice tone="warning" title={text.candidate.stackTitle} actions={<>
        <Button size="sm" onClick={onUse}>{text.candidate.useStack}</Button>
        <Button size="sm" tone="secondary" onClick={onNotMine}>{text.candidate.notMineStack}</Button>
      </>}>
        <p>{text.candidate.stackBody(candidate.appName)}</p>
      </Notice>
    )
  }
  const where = text.unsettled.repository(candidate.binding.repository, candidate.binding.image)
  const createdAt = candidate.createdAt ? text.candidate.createdAt(new Date(candidate.createdAt).toLocaleString(locale())) : text.candidate.createdAtUnknown
  const sentAt = candidate.sentAt ? text.candidate.sentAt(new Date(candidate.sentAt).toLocaleString(locale())) : text.candidate.sentAtUnknown
  return (
    <Notice tone="warning" title={text.candidate.title} actions={<>
      <Button size="sm" onClick={onUse}>{text.candidate.use}</Button>
      <Button size="sm" tone="secondary" onClick={onNotMine}>{text.candidate.notMine}</Button>
    </>}>
      <p>{text.candidate.body(where)}</p>
      <ul className="mt-1">
        <li data-testid="create-candidate-created-at">{createdAt}</li>
        <li data-testid="create-candidate-sent-at">{sentAt}</li>
      </ul>
      {createdBeforeSent(candidate) ? <p className="mt-1" data-testid="create-candidate-created-before">{text.candidate.createdBeforeSent}</p> : null}
      <p className="mt-1" data-testid="create-candidate-use-means">{text.candidate.useMeans}</p>
    </Notice>
  )
}

/** Input failures belong beside the owning step, rather than the generic retry notice. */
export function FieldFailureNotice({ failure, onFix }: { failure: CreateFailed; onFix: () => void }) {
  const path = failure.field?.path ?? ''
  const title = path.startsWith('template.') ? text.fieldError.template
    : path.startsWith('existing.') ? text.fieldError.existing : text.fieldError.destination
  return (
    <Notice tone="error" title={title} actions={<Button size="sm" onClick={onFix}>{text.fix}</Button>}>
      {failure.data ? <p className="break-words">{failure.data.message}</p> : null}
    </Notice>
  )
}

/**
 * A failed attempt: why (forbidden / console unreachable / platform updating /
 * other, with the server's validation detail verbatim) and what to do next.
 * The retry itself is the wizard's primary button; taken names and invalid
 * input fields return to their owning step instead.
 */
export function FailureNotice({ failure }: { failure: CreateFailed }) {
  const abandon = (
    <LinkButton to="/" tone="ghost" size="sm">
      {text.abandon}
    </LinkButton>
  )
  if (failure.forbidden) {
    return (
      <Notice tone="error" actions={abandon}>
        {copy.create.forbidden}
      </Notice>
    )
  }
  // The repository destination's answers have fixed words: never the server's reason or message.
  if (failure.destination) {
    const [title, body] = failure.destination === 'changed'
      ? [text.destination.changedTitle, text.destination.changed]
      : failure.destination === 'mismatch'
        ? [text.destination.mismatchTitle, text.destination.mismatch]
        : [undefined, text.destination.blocked]
    return (
      <Notice tone={failure.destination === 'changed' ? 'warning' : 'error'} title={title} actions={abandon}>
        <p>{body}</p>
        {failure.progress.draft ? <p className="mt-1 opacity-80">{copy.create.draftKept}</p> : null}
      </Notice>
    )
  }
  const title = failure.transient ? copy.errors.transient : failure.retryable ? copy.create.retryable : copy.create.failed
  // The server's own reasons about the owner group: a required group is not "no membership", and a Directory that
  // could not answer is neither.
  const ownerReason = isConsoleError(failure.cause, 'department_required') ? text.personal.groupRequired
    : isConsoleError(failure.cause, 'directory_unavailable') || isConsoleError(failure.cause, 'console_link_unavailable') ? copy.errors.directoryUnavailable
      : undefined
  return (
    <Notice tone="error" title={title} actions={abandon}>
      {ownerReason ? (
        <p>{ownerReason}</p>
      ) : failure.issues.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-5" data-testid="create-issues">
          {failure.issues.map((issue) => (
            <li key={issue.section}>
              <span className="font-medium">{copy.create.issueSection[issue.section]}</span>: {issue.message}
            </li>
          ))}
        </ul>
      ) : failure.data ? (
        <p className="break-words">{failure.data.message}</p>
      ) : null}
      {failure.progress.draft ? <p className="mt-1 opacity-80">{copy.create.draftKept}</p> : null}
    </Notice>
  )
}
