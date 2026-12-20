import { queryOptions, useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import { Search, UserRoundCog } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { platformStatus } from '../../../api/application-iam'
import { listTransferableManagers, searchTransferCandidates, transferManager, type ManagerGrant } from '../../../api/manager-transfer'
import { useApplicationOperations } from '../../../api/queries/application-operations'
import { privateReads } from '../../../api/queries/private-read'
import { copy } from '../../../copy'
import { ActionError, Button, Checkbox, Dialog, Field, LoadFailed, Loading, Notice, RadioCards, TextInput } from '../../../ui'
import { isUnconfirmedWrite, UnconfirmedNotice } from '../notices'
import { handoffText as t } from './manager-handoff-copy'
import { SettingsCard } from './parts'

/** A Platform user named by issuer and subject. */
interface Identity { issuer: string; subject: string }
/** The successor the person chose among this Application's transfer candidates, shown by the exact email asked for. */
interface Successor extends Identity { email: string }

const sameIdentity = (a: Identity, b: Identity) => a.issuer === b.issuer && a.subject === b.subject
const identityKey = (identity: Identity) => `${identity.issuer}\n${identity.subject}`
/** An admin is shown by issuer and subject, never by a name or as "you": the Console knows no issuer for the caller. */
const identityLabel = (identity: Identity) => t.identity(identity.subject, identity.issuer)
/** A whole address: the candidate route matches it exactly, never a name or a part of one. */
const FULL_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DENIED = new Set([401, 403, 404])
/** Why a handover was stopped before anything was sent: the caller's authority or the chosen assignment changed. */
type StopReason = 'authority' | 'changed'
class HandoffStopped extends Error {
  constructor(readonly reason: StopReason) {
    super(`handover stopped: ${reason}`)
  }
}
/** The assignment exactly as it was chosen: same binding, same version, same admin. */
const sameGrant = (a: ManagerGrant, b: ManagerGrant) =>
  a.bindingUid === b.bindingUid && a.resourceVersion === b.resourceVersion && sameIdentity(a.previous, b.previous)
/** A transfer refused because the binding or the Application changed since it was read. */
const isStale = (error: unknown) => {
  const status = platformStatus(error)
  return status === 409 || status === 412
}

const grantsQuery = (projectId: string, application: string) => queryOptions({
  queryKey: ['manager-transfer', projectId, application] as const,
  queryFn: () => listTransferableManagers(projectId, application),
  ...privateReads,
  staleTime: 0,
  retry: false,
})
const transferKey = (projectId: string, application: string) => ['manager-transfer', projectId, application, 'transfer'] as const
/** The Platform's candidates for this Application with exactly this email; scoped to project.manage on it. */
const candidatesQuery = (projectId: string, application: string, email: string) => queryOptions({
  queryKey: ['manager-transfer', projectId, application, 'candidates', email] as const,
  queryFn: () => searchTransferCandidates(projectId, application, email),
  ...privateReads,
  staleTime: 0,
  retry: false,
})

/** Which Application a listing's settings may hand over the admin of. */
export type HandoffTarget = { kind: 'application'; application: string } | { kind: 'mismatch' }

/**
 * The stack's Application, only when it is the Application the listing is bound to (`app.applicationId`, when the
 * listing has one). A listing whose stack now names another Application offers no handover: the binding's UID checks
 * would validate that other Application, not the one the listing stands for.
 */
export function handoffTarget(bound: string | undefined, stackApplication: string | undefined): HandoffTarget | undefined {
  if (!stackApplication) return undefined
  return bound && bound !== stackApplication ? { kind: 'mismatch' } : { kind: 'application', application: stackApplication }
}

/**
 * Whether a handover of this Application was sent from this tab: its section stays on screen to say what happened,
 * including that the caller no longer manages the app.
 */
export function useManagerHandoffStarted(projectId: string, application: string | undefined): boolean {
  const started = useMutationState({ filters: { mutationKey: transferKey(projectId, application ?? '') } })
  return application !== undefined && started.length > 0
}

/** One handover as it was sent: the exact assignment and the chosen successor. */
interface Handover { grant: ManagerGrant; successor: Successor }
/** A read of the scoped admin list: the assignments, `null` when refused (no project.manage), undefined when unreadable. */
type ListRead = ManagerGrant[] | null | undefined
/** A sent handover and the latest read of the list after it; every new read replaces `read`. */
interface Report {
  handover: Handover
  /** The Platform answered the transfer itself; false when only a later read can tell whether it happened. */
  answered: boolean
  read: ListRead
  /** The last Reload could not read the list; the earlier read stays in place. */
  rereadFailed: boolean
}

/** What a report says. */
interface Outcome {
  answered: boolean
  rereadFailed: boolean
  previous: string
  successor: string
  /** The handed-over binding now names the successor; undefined when the list could not be read. */
  confirmed: boolean | undefined
  /** Whether the caller may still read this Application's admins (project.manage on it); undefined when unknown. */
  manage: boolean | undefined
  /** The previous admin still holds another direct assignment. */
  previousRemains: boolean
}

/** Recomputes a report from its latest read against the original binding and successor. */
function reconcile({ handover: { grant, successor }, answered, read, rereadFailed }: Report): Outcome {
  return {
    answered,
    rereadFailed,
    previous: identityLabel(grant.previous),
    successor: successor.email,
    confirmed: read ? read.some((entry) => entry.bindingUid === grant.bindingUid && sameIdentity(entry.previous, successor)) : undefined,
    manage: read === undefined ? undefined : read !== null,
    previousRemains: read?.some((entry) => sameIdentity(entry.previous, grant.previous)) ?? false,
  }
}

/** The section in place of the handover when the listing and its stack name different Applications. */
export function ManagerHandoffMismatch() {
  return (
    <SettingsCard id="managers" title={t.title} lead={t.lead}>
      <Notice tone="warning"><span data-testid="manager-handoff-mismatch">{t.mismatch}</span></Notice>
    </SettingsCard>
  )
}

/**
 * 開発・運用の管理者 (application-adoption 15 「管理担当の引き継ぎ」): the Platform's Application Admin, held by people
 * directly assigned on this Application. The authority for this operation is the Platform's scoped admin list of this
 * exact Application (readable only with project.manage on it), never the Console listing. The Project-wide authority
 * explanation is only a hint: its `false` means "not an admin" and nothing more is asked; when it cannot be read (no
 * Project-wide reads, say), the scoped list is read only when the person asks. The Platform performs the handover as one
 * conditional operation; the list is read fresh before sending and again afterwards to say what changed.
 */
export function ManagerHandoffSection({ projectId, application }: { projectId: string; application: string }) {
  const queryClient = useQueryClient()
  const hints = useApplicationOperations(projectId, application)
  const explained = hints.operations?.manage
  const [checkRequested, setCheckRequested] = useState(false)
  const scoped = explained === true || checkRequested
  const grants = useQuery({ ...grantsQuery(projectId, application), enabled: scoped })
  const list = scoped && grants.isSuccess ? grants.data : undefined
  // Readable means project.manage on this exact Application: the only authority this operation needs.
  const authority = list !== undefined
  const [target, setTarget] = useState<ManagerGrant>()
  const [stopped, setStopped] = useState<StopReason>()
  const [report, setReport] = useState<Report>()

  /** The scoped list, read fresh: `null` when the Platform refuses it (no project.manage on this Application). */
  const readList = async (): Promise<ManagerGrant[] | null> => {
    // Keep the page's other operation hints current; they never decide this operation.
    if (hints.operations) void hints.refetch()
    try {
      return await queryClient.fetchQuery({ ...grantsQuery(projectId, application), staleTime: 0 })
    } catch (error) {
      if (DENIED.has(platformStatus(error) ?? 0)) return null
      throw error
    }
  }

  const transfer = useMutation({
    mutationKey: transferKey(projectId, application),
    mutationFn: async (handover: Handover): Promise<ListRead> => {
      const { grant, successor } = handover
      // Read the scoped list again right before sending: a caller who lost project.manage on this Application, or an
      // assignment that changed since it was chosen, sends nothing.
      const fresh = await readList()
      if (fresh === null) throw new HandoffStopped('authority')
      if (!fresh.some((entry) => sameGrant(entry, grant))) throw new HandoffStopped('changed')
      await transferManager({ projectId, app: application, binding: grant, successor: { issuer: successor.issuer, subject: successor.subject } })
      return await readList().catch(() => undefined)
    },
    onSuccess: (read, handover) => setReport({ handover, answered: true, read, rereadFailed: false }),
    // A refusal says nothing changed; show the current state before anything else is offered.
    onError: (error) => { if (!isUnconfirmedWrite(error) && !(error instanceof HandoffStopped)) void readList().catch(() => undefined) },
  })
  const unconfirmed = isUnconfirmedWrite(transfer.error)
  const [confirming, setConfirming] = useState(false)
  const [confirmFailed, setConfirmFailed] = useState(false)
  // A transfer whose answer could not be read may have happened: only a successful read of the list settles it. An
  // unchanged assignment means nothing happened (the list shows it again); anything else becomes a report reconciled
  // against the binding and successor that were sent. A failed read leaves it unconfirmed.
  const confirm = async () => {
    const handover = transfer.variables
    setConfirming(true)
    try {
      const read = await readList()
      setConfirmFailed(false)
      if (handover && !(read?.some((entry) => sameGrant(entry, handover.grant)))) setReport({ handover, answered: false, read, rereadFailed: false })
      transfer.reset()
    } catch {
      setConfirmFailed(true)
    } finally {
      setConfirming(false)
    }
  }
  const [rereading, setRereading] = useState(false)
  const reread = async () => {
    setRereading(true)
    try {
      const read = await readList()
      setReport((current) => current && { ...current, read, rereadFailed: false })
    } catch {
      setReport((current) => current && { ...current, rereadFailed: true })
    } finally {
      setRereading(false)
    }
  }
  const outcome = report ? reconcile(report) : undefined
  const busy = transfer.isPending || unconfirmed || grants.isFetching
  // The dialog stays open only while the scoped list is readable and still holds the chosen assignment unchanged; once
  // a handover is on its way it shows its progress. Only a dialog closed before anything was sent says why it stopped;
  // a sent handover reports its own answer.
  const live = target ? list?.find((entry) => sameGrant(entry, target)) : undefined
  if (target && !live && !transfer.isPending) {
    setTarget(undefined)
    if (transfer.isIdle) setStopped(authority ? 'changed' : 'authority')
  }
  const stopReason = transfer.error instanceof HandoffStopped ? transfer.error.reason : transfer.isError ? undefined : stopped
  const notManager = <Notice title={t.notManager}><span data-testid="manager-handoff-not-manager">{t.notManagerBody}</span></Notice>

  const body = (() => {
    // After a handover that took the caller's access, the outcome says so; nothing else is offered.
    if (outcome && !authority) return null
    if (!scoped) {
      if (hints.checking) return <Loading label={t.checking} className="py-2" />
      if (explained === false) return notManager
      // The explanation could not be read: nothing is asked until the person checks this Application's own list.
      return (
        <Notice
          title={t.unknownTitle}
          actions={<Button size="sm" onClick={() => setCheckRequested(true)} data-testid="manager-handoff-check">{t.check}</Button>}
        >
          {t.unknownBody}
        </Notice>
      )
    }
    if (!list) {
      if (!grants.isError) return <Loading label={t.loading} className="py-2" />
      return DENIED.has(platformStatus(grants.error) ?? 0) ? notManager : <LoadFailed error={grants.error} onRetry={() => void grants.refetch()} />
    }
    if (list.length === 0) return <p className="text-sm text-stone-500" data-testid="manager-handoff-none">{t.none}</p>
    return (
      <div>
        <h3 className="text-sm font-medium text-stone-800">{t.current}</h3>
        <ul className="mt-3 divide-y divide-stone-100 rounded-md border border-stone-200" data-testid="manager-handoff-grants">
          {list.map((grant) => (
            <li key={grant.bindingUid} className="flex items-center gap-3 px-3 py-2.5" data-testid={`manager-handoff-grant-${grant.name}`}>
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-stone-900 [overflow-wrap:anywhere]">{grant.previous.subject}</span>
                <span className="block text-xs text-stone-500 [overflow-wrap:anywhere]">{t.issuer(grant.previous.issuer)}</span>
              </span>
              <Button
                size="sm"
                icon={<UserRoundCog />}
                disabled={busy}
                onClick={() => { transfer.reset(); setStopped(undefined); setReport(undefined); setConfirmFailed(false); setTarget(grant) }}
                aria-label={t.startLabel(identityLabel(grant.previous))}
                data-testid={`manager-handoff-start-${grant.name}`}
              >
                {t.start}
              </Button>
            </li>
          ))}
        </ul>
      </div>
    )
  })()

  return (
    <SettingsCard id="managers" title={t.title} lead={t.lead}>
      <div className="space-y-4" data-testid="manager-handoff">
        <p className="text-xs text-stone-500" data-testid="manager-handoff-separate">{t.separate}</p>
        {outcome ? <OutcomeNotice outcome={outcome} onReread={() => void reread()} rereading={rereading} /> : null}
        {unconfirmed ? (
          <div className="space-y-2">
            <UnconfirmedNotice onConfirm={() => void confirm()} confirming={confirming} />
            {confirmFailed ? <p className="text-xs text-bad-ink" data-testid="manager-handoff-check-failed">{t.readFailed}</p> : null}
          </div>
        ) : null}
        {stopReason ? (
          <Notice tone="warning"><span data-testid="manager-handoff-stopped">{stopReason === 'authority' ? t.stoppedAuthority : t.stoppedChanged}</span></Notice>
        ) : !target && transfer.isError && !unconfirmed ? (
          isStale(transfer.error) ? <Notice tone="warning"><span data-testid="manager-handoff-stale">{t.stale}</span></Notice> : <ActionError error={transfer.error} />
        ) : null}
        {body}
        <p className="text-xs text-stone-500" data-testid="manager-handoff-inherited">{t.inherited}</p>
      </div>
      {target && (live || transfer.isPending) ? (
        <TransferDialog
          grant={target}
          projectId={projectId}
          application={application}
          managers={(list ?? []).map((grant) => grant.previous)}
          pending={transfer.isPending}
          error={transfer.isError && !unconfirmed && !isStale(transfer.error) && !(transfer.error instanceof HandoffStopped) ? transfer.error : undefined}
          onClose={() => setTarget(undefined)}
          onConfirm={(successor) => {
            if (!live) return
            transfer.mutate({ grant: live, successor }, {
              onSuccess: () => setTarget(undefined),
              onError: (error) => { if (isStale(error) || isUnconfirmedWrite(error) || error instanceof HandoffStopped) setTarget(undefined) },
            })
          }}
        />
      ) : null}
    </SettingsCard>
  )
}

/**
 * What the latest read says about a sent handover. Until the list shows the successor on the handed-over binding it
 * stays unresolved, and Reload reads it again (never sends again); a failed Reload keeps the last read.
 */
function OutcomeNotice({ outcome, onReread, rereading }: { outcome: Outcome; onReread: () => void; rereading: boolean }) {
  const settled = outcome.confirmed === true || (outcome.answered && outcome.confirmed === undefined)
  const rereadable = outcome.confirmed !== true && outcome.manage !== false
  return (
    <Notice
      tone={settled ? 'success' : 'warning'}
      title={<span className="[overflow-wrap:anywhere]">{outcome.answered || outcome.confirmed ? t.done(outcome.successor) : t.unknownResult(outcome.successor)}</span>}
      actions={rereadable ? <Button size="sm" loading={rereading} onClick={onReread} data-testid="manager-handoff-reread">{t.reread}</Button> : undefined}
    >
      <div className="space-y-1 [overflow-wrap:anywhere]" data-testid="manager-handoff-result">
        <p>{outcome.confirmed === true ? t.confirmed(outcome.successor) : outcome.confirmed === false ? t.notReflected(outcome.successor) : t.unreadable}</p>
        {outcome.rereadFailed ? <p data-testid="manager-handoff-reread-failed">{t.readFailed}</p> : null}
        {outcome.manage === false ? <p data-testid="manager-handoff-lost">{t.lost}</p>
          : outcome.manage === undefined ? <p>{t.ownUnknown}</p>
            : <p data-testid="manager-handoff-kept">{t.kept}</p>}
        {outcome.previousRemains ? <p>{t.previousRemains(outcome.previous)}</p> : null}
        <p>{t.previousInherited(outcome.previous)}</p>
      </div>
    </Notice>
  )
}

/**
 * Choose the next admin among this Application's transfer candidates for one exact, whole email (the Platform answers
 * with verified issuers and subjects; a name or part of an address finds no one, and the Project-wide identity search is
 * never used), then confirm both people, each by issuer and subject, before anything is sent.
 */
function TransferDialog({ grant, projectId, application, managers, pending, error, onClose, onConfirm }: {
  grant: ManagerGrant
  projectId: string
  application: string
  managers: readonly Identity[]
  pending: boolean
  error: unknown
  onClose: () => void
  onConfirm: (successor: Successor) => void
}) {
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [found, setFound] = useState<string>()
  const [checked, setChecked] = useState(false)
  const search = useQuery({ ...candidatesQuery(projectId, application, submitted), enabled: submitted !== '' })
  const results = search.data ?? []
  const unavailable = (candidate: Identity) => sameIdentity(candidate, grant.previous) ? t.isPrevious
    : managers.some((entry) => sameIdentity(entry, candidate)) ? t.alreadyManager : undefined
  const chosen = results.find((candidate) => identityKey(candidate) === found && !unavailable(candidate))
  const successor: Successor | undefined = chosen ? { issuer: chosen.issuer, subject: chosen.subject, email: chosen.email } : undefined
  const email = query.trim()
  const previous = identityLabel(grant.previous)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    setFound(undefined)
    setChecked(false)
    if (FULL_EMAIL.test(email)) setSubmitted(email)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !pending) onClose() }}
      title={t.dialogTitle}
      description={<span className="[overflow-wrap:anywhere]">{t.dialogDescription(previous)}</span>}
      className="sm:max-w-xl"
      footer={
        <>
          <Button onClick={onClose} disabled={pending}>{copy.common.cancel}</Button>
          <Button
            tone="primary"
            loading={pending}
            disabled={!successor || !checked}
            onClick={() => { if (successor && checked) onConfirm(successor) }}
            // A long address wraps inside the button instead of pushing the footer wider than the dialog.
            className="h-auto! min-h-10 min-w-0 shrink! py-2 text-left whitespace-normal! [overflow-wrap:anywhere] md:min-h-9"
            data-testid="manager-handoff-submit"
          >
            {pending ? t.sending : successor ? t.submit(successor.email) : t.submitPlain}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <form onSubmit={submit} className="flex items-end gap-2">
          <Field id="manager-handoff-search" label={t.searchLabel} hint={t.searchHint} className="min-w-0 flex-1">
            <TextInput id="manager-handoff-search" type="email" inputMode="email" value={query} autoComplete="off" spellCheck={false} disabled={pending} onChange={(event) => setQuery(event.target.value)} />
          </Field>
          <Button type="submit" icon={<Search />} disabled={!FULL_EMAIL.test(email) || pending} data-testid="manager-handoff-search-submit">{t.searchButton}</Button>
        </form>
        {submitted === '' ? null : search.isPending ? <Loading label={t.searching} className="py-2" />
          : search.isError ? <Notice tone="error">{t.searchFailed}</Notice>
            : results.length === 0 ? <p className="text-sm text-stone-500">{t.noResults}</p>
              : (
                <RadioCards
                  name="manager-handoff-found"
                  legend={t.results}
                  value={found}
                  disabled={pending}
                  onChange={(value) => { setFound(value); setChecked(false) }}
                  options={results.map((candidate) => {
                    const note = unavailable(candidate)
                    return {
                      value: identityKey(candidate),
                      title: <span className="[overflow-wrap:anywhere]">{candidate.email}</span>,
                      description: <span className="[overflow-wrap:anywhere]">{t.candidateId(candidate.subject, candidate.issuer)}</span>,
                      note,
                      disabled: Boolean(note),
                    }
                  })}
                />
              )}
        {successor ? (
          <Notice tone="warning">
            <span className="block [overflow-wrap:anywhere]" data-testid="manager-handoff-confirm-line">
              {t.confirmLine(previous, successor.email, identityLabel(successor))}
            </span>
            <Checkbox id="manager-handoff-confirm" className="mt-3" checked={checked} onCheckedChange={setChecked} disabled={pending} label={t.confirmCheck} />
          </Notice>
        ) : null}
        <p className="text-xs text-stone-500">{t.separate}</p>
        <p className="text-xs text-stone-500">{t.inherited}</p>
        {error ? <ActionError error={error} /> : null}
      </div>
    </Dialog>
  )
}
