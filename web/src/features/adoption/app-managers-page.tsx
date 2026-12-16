import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Boxes, CheckCircle2, Loader2, RotateCw, UserPlus } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { assignFirstAdmin } from '../../api/application-adoption'
import { platformStatus } from '../../api/application-iam'
import { platformErrorEnvelope } from '../../api/platform-error'
import { appUseRolesQuery, authorityBindingsQuery, coverageQuery, identityProfilesQuery } from '../../api/queries/application-adoption'
import { appsQuery, useGroups, useMe } from '../../api/queries/console'
import { confirmsAdoption, joinCoverage, needsManager, rowName, suggestionFor, type AdoptionRow } from '../../model/application-adoption'
import type { PlatformUser } from '../../model/contracts/adoption'
import { ActionError, Button, Card, ConfirmDialog, EmptyState, LoadFailed, Notice, PageHeader, Skeleton, StatusPill, cn, useDocumentTitle } from '../../ui'
import { AssignDialog, type AssignChoice } from './assign-dialog'
import { text } from './copy'
import { UseRolesNotice } from './use-roles-notice'

/** A row's last write, as the Platform answered it; the management state itself is always the re-read coverage. */
type Outcome =
  | { state: 'running'; label: string }
  | { state: 'created'; label: string }
  | { state: 'already' }
  | { state: 'unknown' }
  | { state: 'recreated' }
  | { state: 'failed'; error: unknown }
type Refusal = { status: number; message?: string }
type Filter = 'unmanaged' | 'all'
type Planned = { row: AdoptionRow; choice: AssignChoice; label: string }

const userKey = (user: Pick<PlatformUser, 'issuer' | 'subject'>) => `${user.issuer}\n${user.subject}`
// A row waiting on its last answer, or whose answer needs a reload first, takes no further write. A created
// adoption binding holds the per-UID name, so another write would only meet 409.
const BLOCKING: Record<Outcome['state'], boolean> = { running: true, created: true, already: true, unknown: true, recreated: true, failed: false }

/**
 * アプリの管理者 (application-adoption 03 §5.1–§5.2, 05 §1 U4): Platform Applications
 * without an Application-scope manager, each with its Platform candidates and the
 * Console's own records as hints, and one POST per assignment. Only console
 * administrators reach it; what they may do is still the Platform's answer.
 */
export function AppManagersPage() {
  useDocumentTitle(text.title)
  const { data: me } = useMe()
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title={text.title} lead={me.isConsoleAdmin ? text.lead : undefined} />
      {me.isConsoleAdmin ? <Adoption projectId={me.projectId} /> : <Notice tone="info" title={text.adminOnly}>{text.adminOnlyBody}</Notice>}
    </div>
  )
}

function Adoption({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient()
  const coverage = useQuery(coverageQuery(projectId))
  const apps = useQuery({ ...appsQuery({ scope: 'all' }), refetchInterval: false })
  const { data: groups } = useGroups()
  const [filter, setFilter] = useState<Filter>('unmanaged')
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map())
  const [refusal, setRefusal] = useState<Refusal>()
  const [assigning, setAssigning] = useState<AdoptionRow>()
  const [bulk, setBulk] = useState<{ done: number; total: number }>()
  // The reviewed batch, frozen when the confirmation opens: a later read never changes what is sent.
  const [review, setReview] = useState<readonly Planned[]>()
  const bulkButton = useRef<HTMLButtonElement>(null)
  // H4 for every reviewed app: confirming waits until each app's use plane has answered.
  const reviewRoles = useQueries({ queries: (review ?? []).map(({ row }) => appUseRolesQuery(projectId, row.application)) })

  const rows = useMemo(
    () => (coverage.data ? joinCoverage(coverage.data, apps.data ?? [], groups) : []),
    [coverage.data, apps.data, groups],
  )
  const candidateUsers = useMemo(() => {
    const users = new Map<string, PlatformUser>()
    for (const row of rows) for (const candidate of row.candidates) users.set(userKey(candidate.subject), candidate.subject)
    return [...users.values()]
  }, [rows])
  const profiles = useQuery({ ...identityProfilesQuery(candidateUsers), enabled: candidateUsers.length > 0 })
  const userName = (user: PlatformUser) => profiles.data?.find((profile) => userKey(profile) === userKey(user))?.displayName || user.subject

  const setOutcome = (app: string, outcome: Outcome | undefined) => setOutcomes((previous) => {
    const next = new Map(previous)
    if (outcome) next.set(app, outcome)
    else next.delete(app)
    return next
  })
  /**
   * Re-reads coverage with a read that begins now: a read already in flight (it may have started before a
   * write) is cancelled, never joined. Undefined when it cannot be read (the page then shows the unavailable
   * state, D12).
   */
  const reread = async () => {
    const options = coverageQuery(projectId)
    await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true })
    return queryClient.fetchQuery({ ...options, staleTime: 0 }).catch(() => undefined)
  }
  /**
   * One POST, then the state from the re-read coverage. `stop` when a batch must not go on: the Platform
   * refused or is unavailable, coverage cannot be re-read, or a 409 could not be confirmed (D11).
   */
  const assign = async (row: AdoptionRow, choice: AssignChoice): Promise<'next' | 'stop'> => {
    setOutcome(row.application, { state: 'running', label: choice.label })
    try {
      await assignFirstAdmin(projectId, row, choice.subject)
      // D13: the row stays in progress until the post-write read lands; the outcome then reads that coverage.
      // A failed read shows the page-level unavailable state (D12) and stops a batch.
      const current = await reread()
      setOutcome(row.application, { state: 'created', label: choice.label })
      return current ? 'next' : 'stop'
    } catch (error) {
      const status = platformStatus(error)
      if (status === 409) {
        const [bindings, current] = await Promise.all([
          queryClient.fetchQuery({ ...authorityBindingsQuery(projectId, row.application), staleTime: 0 }).catch(() => undefined),
          reread(),
        ])
        const confirmed = bindings !== undefined
          && confirmsAdoption({ applicationUid: row.applicationUid, subject: choice.subject }, bindings, current?.applications.find((entry) => entry.application === row.application))
        setOutcome(row.application, { state: confirmed ? 'already' : 'unknown' })
        return confirmed ? 'next' : 'stop'
      }
      if (status === 412) {
        setOutcome(row.application, { state: 'recreated' })
        return 'next'
      }
      setOutcome(row.application, { state: 'failed', error })
      if (status === 403 || status === 503) {
        setRefusal({ status, message: platformErrorEnvelope(error)?.message })
        return 'stop'
      }
      return 'next'
    }
  }
  const assignOne = async (row: AdoptionRow, choice: AssignChoice) => {
    setAssigning(undefined)
    setRefusal(undefined)
    await assign(row, choice)
  }

  // While coverage is being read, every row may be about to change: nothing is assigned until it lands.
  const busy = coverage.isFetching || bulk !== undefined || [...outcomes.values()].some((outcome) => outcome.state === 'running')
  const assignable = (row: AdoptionRow) => needsManager(row) && !BLOCKING[outcomes.get(row.application)?.state ?? 'failed']
  // Only a protected Platform candidate joins the batch (D5); recorded candidates and Console hints never do.
  const bulkTargets = rows.flatMap((row): Planned[] => {
    const candidate = suggestionFor(row)
    if (!candidate || !assignable(row)) return []
    const name = userName(candidate.subject)
    return [{ row, choice: { subject: candidate.subject, label: name }, label: text.withNote(name, text.strength.protected) }]
  })
  /** Sends exactly the reviewed batch: each app with the UID and subject the administrator confirmed. */
  const assignAll = async (targets: readonly Planned[]) => {
    setReview(undefined)
    setRefusal(undefined)
    setBulk({ done: 0, total: targets.length })
    for (const [index, { row, choice }] of targets.entries()) {
      const next = await assign(row, choice)
      setBulk({ done: index + 1, total: targets.length })
      if (next === 'stop') break
    }
    setBulk(undefined)
  }

  if (coverage.isPending) return <ListSkeleton />
  // D12: while the list cannot be read in full, nothing is listed and nothing can be assigned.
  if (coverage.isError) {
    const status = platformStatus(coverage.error)
    const message = platformErrorEnvelope(coverage.error)?.message
    if (status === 403) {
      return (
        <Notice tone="error" title={text.forbidden}>
          <p>{text.forbiddenBody}</p>
          {message ? <p className="mt-1 text-xs">{text.serverSays(message)}</p> : null}
        </Notice>
      )
    }
    if (status === 503) {
      return (
        <Notice tone="warning" title={text.unavailable} actions={<Button size="sm" icon={<RotateCw />} loading={coverage.isFetching} onClick={() => void coverage.refetch()}>{text.reload}</Button>}>
          <p>{text.unavailableBody}</p>
          {message ? <p className="mt-1 text-xs">{text.serverSays(message)}</p> : null}
        </Notice>
      )
    }
    return <LoadFailed error={coverage.error} onRetry={() => void coverage.refetch()} />
  }
  if (apps.isPending) return <ListSkeleton />

  const workRows = rows.filter((row) => !row.installation)
  const installed = rows.filter((row) => row.installation)
  const waiting = workRows.filter(needsManager)
  const shown = filter === 'unmanaged' ? workRows.filter((row) => needsManager(row) || outcomes.has(row.application)) : workRows

  return (
    <div className="space-y-6">
      {refusal ? (
        <Notice tone="error" title={text.refusal[refusal.status] ?? text.outcome.failed}>
          {refusal.message ? <p className="text-xs">{text.serverSays(refusal.message)}</p> : null}
        </Notice>
      ) : null}
      {apps.isError ? <Notice tone="warning">{text.consoleUnavailable}</Notice> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label={text.filterLabel} className="flex flex-wrap gap-2">
          {(['unmanaged', 'all'] as const).map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
              className={cn(
                'inline-flex h-10 shrink-0 items-center rounded-full border px-3.5 text-sm whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent md:h-8',
                filter === id ? 'border-accent bg-accent font-medium text-white' : 'border-stone-300 bg-white text-stone-700 hover:border-stone-400 hover:bg-stone-50',
              )}
            >
              {id === 'unmanaged' ? text.filters.unmanaged(waiting.length) : text.filters.all(workRows.length)}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {bulk ? <p role="status" className="text-sm text-stone-600">{text.bulk.progress(bulk.done, bulk.total)}</p> : null}
          <Button ref={bulkButton} icon={<UserPlus />} disabled={busy || bulkTargets.length === 0} onClick={() => setReview(bulkTargets)}>
            {text.bulk.action(bulkTargets.length)}
          </Button>
        </div>
      </div>

      {shown.length === 0 ? (
        <EmptyState icon={<CheckCircle2 />} title={text.emptyTitle} body={text.emptyBody} />
      ) : (
        <Card>
          <ul aria-label={text.listLabel} className="divide-y divide-stone-100">
            {shown.map((row) => (
              <AdoptionItem
                key={row.application}
                row={row}
                outcome={outcomes.get(row.application)}
                userName={userName}
                canAssign={!busy && assignable(row)}
                onAssign={() => setAssigning(row)}
                onReload={() => void reread().then((current) => { if (current) setOutcome(row.application, undefined) })}
                reloading={coverage.isFetching}
              />
            ))}
          </ul>
        </Card>
      )}

      {installed.length > 0 ? (
        <section aria-labelledby="adoption-installed" className="space-y-2">
          <h2 id="adoption-installed" className="flex items-center gap-2 text-sm font-semibold text-stone-900">
            <Boxes aria-hidden className="size-4 text-stone-500" />
            {text.installation.title}
          </h2>
          <p className="text-sm text-stone-500">{text.installation.lead}</p>
          <ul aria-label={text.installation.label} className="flex flex-wrap gap-2">
            {installed.map((row) => (
              <li key={row.application} data-testid={`adoption-installed-${row.application}`} className="rounded-md border border-stone-200 bg-white px-3 py-1.5 text-sm text-stone-700">
                {rowName(row)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {assigning ? (
        <AssignDialog
          projectId={projectId}
          row={assigning}
          coverageReading={coverage.isFetching}
          userName={userName}
          onClose={() => setAssigning(undefined)}
          onAssign={(choice) => void assignOne(assigning, choice)}
        />
      ) : null}
      <ConfirmDialog
        open={review !== undefined}
        onOpenChange={(open) => { if (!open) setReview(undefined) }}
        returnFocusRef={bulkButton}
        title={text.bulk.title}
        confirmLabel={text.bulk.confirm(review?.length ?? 0)}
        disabled={coverage.isFetching || reviewRoles.some((read) => read.isPending)}
        onConfirm={() => { if (review) void assignAll(review) }}
        body={
          <div className="space-y-3">
            <p>{text.bulk.body}</p>
            <ul data-testid="adoption-bulk-list" className="max-h-72 space-y-1 overflow-y-auto rounded-md border border-stone-200 bg-stone-50 px-3 py-2">
              {review?.map(({ row, label }, index) => (
                <li key={row.application} className="space-y-0.5 text-sm text-stone-800">
                  <p data-testid="adoption-bulk-pair">{text.bulk.pair(rowName(row), label)}</p>
                  {reviewRoles[index] ? <UseRolesNotice read={reviewRoles[index]} compact /> : null}
                </li>
              ))}
            </ul>
          </div>
        }
      />
    </div>
  )
}

function AdoptionItem({ row, outcome, userName, canAssign, onAssign, onReload, reloading }: {
  row: AdoptionRow
  outcome: Outcome | undefined
  userName: (user: PlatformUser) => string
  canAssign: boolean
  onAssign: () => void
  onReload: () => void
  reloading: boolean
}) {
  const name = rowName(row)
  const headingId = `adoption-${row.application}`
  const list = (values: string[]) => (values.length ? values.join(text.separator) : text.none)
  const suggested = suggestionFor(row)
  return (
    <li aria-labelledby={headingId} data-testid={`adoption-row-${row.application}`} className="space-y-3 px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <h3 id={headingId} className="text-sm font-semibold text-stone-900">{name}</h3>
          {row.consoleApps.length === 0 ? <p className="text-xs text-stone-500">{text.noConsoleRecord}</p>
            : name !== row.application ? <p className="font-mono text-xs break-all text-stone-500">{text.platformName(row.application)}</p> : null}
        </div>
        <StatusPill
          status={row.management === 'managed' ? 'live' : 'unknown'}
          label={row.management === 'managed' ? text.state.managed(row.managers) : text.state.unmanaged}
        />
      </div>

      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[9rem_1fr]">
        <dt className="text-stone-500">{text.candidates}</dt>
        <dd className="text-stone-800">
          {row.candidates.length === 0 ? text.noCandidates : (
            <ul aria-label={text.candidates} className="space-y-0.5">
              {row.candidates.map((candidate) => (
                <li key={`${candidate.source} ${userKey(candidate.subject)}`}>
                  {userName(candidate.subject)}
                  <span className="ml-2 text-xs text-stone-500">{text.strength[candidate.strength]}</span>
                </li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
      {row.consoleApps.length > 0 ? (
        <div className="rounded-md border border-dashed border-stone-200 px-3 py-2">
          <p className="text-xs font-medium text-stone-500">{text.hints}</p>
          <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[8.25rem_1fr]">
            <dt className="text-stone-500">{text.owners}</dt>
            <dd className="text-stone-800">
              {list(row.owners.map((person) => person.displayName))}
              {row.removedOwners ? <span className="ml-2 text-xs text-stone-500">{text.removedOwners(row.removedOwners)}</span> : null}
            </dd>
            <dt className="text-stone-500">{text.department}</dt>
            <dd className="text-stone-800">{list(row.departments)}</dd>
            <dt className="text-stone-500">{text.creator}</dt>
            <dd className="text-stone-800">{list(row.creators.map((person) => person.displayName))}</dd>
          </dl>
        </div>
      ) : null}

      {needsManager(row) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-stone-50 px-3 py-2">
          <p className="text-sm text-stone-700">
            <span className="font-medium text-stone-900">{text.suggestion}: </span>
            {suggested ? text.withNote(userName(suggested.subject), text.strength.protected) : text.noSuggestion}
          </p>
          <Button size="sm" tone="primary" icon={<UserPlus />} disabled={!canAssign} onClick={onAssign} aria-describedby={headingId}>
            {text.assign}
          </Button>
        </div>
      ) : null}

      {outcome ? <OutcomeLine outcome={outcome} managed={row.management === 'managed'} managers={row.managers} onReload={onReload} reloading={reloading} /> : null}
    </li>
  )
}

function OutcomeLine({ outcome, managed, managers, onReload, reloading }: { outcome: Outcome; managed: boolean; managers: number; onReload: () => void; reloading: boolean }) {
  const reload = <Button size="sm" icon={<RotateCw />} loading={reloading} onClick={onReload}>{text.reload}</Button>
  switch (outcome.state) {
    case 'running':
      return (
        <p role="status" data-testid="adoption-outcome" className="flex items-center gap-2 text-sm text-stone-600">
          <Loader2 aria-hidden className="size-4 animate-spin text-accent" />
          {text.outcome.running(outcome.label)}
        </p>
      )
    case 'created':
      // D13: the state is the re-read coverage, never assumed from the 201.
      return managed
        ? <div data-testid="adoption-outcome"><Notice tone="success">{`${text.outcome.created(outcome.label)}（${text.state.managed(managers)}）`}</Notice></div>
        : <div data-testid="adoption-outcome"><Notice tone="warning" title={text.outcome.createdUnmanaged(outcome.label)}>{text.outcome.createdUnmanagedBody}</Notice></div>
    case 'already':
      return <div data-testid="adoption-outcome"><Notice tone="info">{text.outcome.already}</Notice></div>
    case 'unknown':
      return <div data-testid="adoption-outcome"><Notice tone="warning" title={text.outcome.unknown} actions={reload}>{text.outcome.unknownBody}</Notice></div>
    case 'recreated':
      return <div data-testid="adoption-outcome"><Notice tone="warning" actions={reload}>{text.outcome.recreated}</Notice></div>
    case 'failed':
      return <div data-testid="adoption-outcome"><ActionError error={outcome.error} /></div>
  }
}

function ListSkeleton() {
  return (
    <Card>
      <div className="divide-y divide-stone-100" aria-busy="true">
        {[0, 1, 2].map((row) => (
          <div key={row} className="space-y-2 px-5 py-5">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3 w-72 max-w-full" />
            <Skeleton className="h-3 w-56 max-w-full" />
          </div>
        ))}
      </div>
    </Card>
  )
}
