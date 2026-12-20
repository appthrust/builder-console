// 作りかけ (ux-design §7.1): everything the caller started that is not an app
// yet. 自分のアプリ lists bound apps only; half-made work lives here.
//   - AI build sessions: the caller's Platform drafts (the API lists only the
//     principal's own) that no bound app has taken over yet. Listing from the
//     API, not from this tab's sessionStorage, keeps the list the same in every
//     tab and lets an orphaned draft be deleted.
//   - AI improvement sessions (kind `improvement`, bound to a live app from
//     the start): listed under the app's name with the session's state word.
//   - Wizard apps: the caller's console apps that never got a platform binding.
import type { Proposal } from '../../model/contracts/proposal'
import { isOneOf, type BuildDraft } from '../../model/contracts/build'
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { PencilLine } from 'lucide-react'
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { draftsOptions } from '../../api/queries/build'
import type { BusinessApp } from '../../model/contracts/console'
import type { Me } from '../../model/contracts/console'
import { appsQuery, groupsQuery } from '../../api/queries/console'
import { copy, relativeTime } from '../../copy'
import { deriveStage, draftPublished } from '../../model/build/stage'
import { parseSpec } from '../../model/build/spec'
import type { BuildStage } from '../../model/build/types'
import { deriveImprove, isImprovementDraft } from '../../model/improve'
import { paths } from '../../routes/paths'
import { useShell } from '../../shell/use-shell'
import { EmptyState, HrefLink, LinkButton, LoadFailed, PageHeader, StatusPill, useDocumentTitle } from '../../ui'
import { useAppViews } from '../app/use-app-views'
import { readBuildGroup, readBuildSession, stageLabels } from '../build/session'
import { DiscardBuildButton } from '../build/discard'
import { stateWord } from '../build/session-header'
import { improveStateWord, text as improveText } from '../improve/copy'
import { AppListSkeleton, AppStatus, StatusLoadNotice } from './app-list'
import { StaleNotice } from '../app/notices'
import { text } from './copy'
import { proposalsOptions } from '../../api/queries/proposal'
import { proposalTerminal } from '../proposals/model'
import { ProposalStatus } from '../proposals/proposal-ui'
import { text as proposalText } from '../proposals/copy'

export type UnfinishedItem =
  | { kind: 'unreadable'; id: string; name: string; at: string }
  | { kind: 'build'; id: string; name: string; stage: BuildStage; at: string; draft: BuildDraft }
  | { kind: 'improve'; id: string; name: string; state: string; working: boolean; at: string; draft: BuildDraft }
  | { kind: 'app'; id: string; name: string; at: string; app: BusinessApp }
  | { kind: 'sent-proposal' | 'review-proposal'; id: string; name: string; at: string; proposal: Proposal }

function buildItems(builds: BuildDraft[], me: Me, groups: readonly { id: string; name: string }[]) {
  const sessionApps = new Set<string>()
  const names = new Map<string, number>()
  const labels = new Map<string, number>()
  const items = builds.map((draft) => {
    const saved = readBuildSession(draft.id)
    const session = saved?.projectId === me.projectId && saved.ownerSubject === me.person.subject ? saved : undefined
    if (session?.createdAppId) sessionApps.add(session.createdAppId)
    const name = parseSpec(draft.specMarkdown).spec.name ?? draft.title
    names.set(name, (names.get(name) ?? 0) + 1)
    const stage = deriveStage({ draft, published: draftPublished(draft), lastPlannedIntent: session?.lastPlannedIntent, now: Date.now() }).stage
    return { kind: 'build' as const, id: draft.id, name, groupId: session?.groupId, stage, at: draft.updatedAt, draft }
  })
  // Another tab may not know the department. Never infer it from the current membership.
  for (const item of items) {
    if (names.get(item.name) !== 1) {
      const groupId = item.groupId || readBuildGroup(me.projectId, me.person.subject, item.id)
      const group = groupId && groups.find((candidate) => candidate.id === groupId)?.name
      item.name = `${group || item.id} · ${item.name}`
    }
    labels.set(item.name, (labels.get(item.name) ?? 0) + 1)
  }
  for (const item of items) {
    if (labels.get(item.name) === 1) continue
    // A typed title can itself look like a generated label.
    do { item.name = `${item.id} · ${item.name}` } while (labels.has(item.name))
    labels.set(item.name, 1)
  }
  return { items, sessionApps }
}

/**
 * The caller's 作りかけ, newest activity first. `poll: false` (the nav badge) reads
 * the same caches without keeping a running draft polled from every page.
 */
export function useUnfinished(me: Me, { poll = true }: { poll?: boolean } = {}) {
  const apps = useQuery(appsQuery({ scope: 'mine' }))
  const drafts = useQuery({ ...draftsOptions(me.projectId), ...(poll ? {} : { refetchInterval: false as const }) })
  const sent = useQuery({ ...proposalsOptions(me.projectId, { proposer: 'me' }), ...(poll ? {} : { refetchInterval: false as const }) })
  const incoming = useQuery({ ...proposalsOptions(me.projectId, { reviewer: 'me', phase: 'Proposed' }), ...(poll ? {} : { refetchInterval: false as const }) })
  const bound = (apps.data ?? []).filter((app) => app.stackId)
  // A phase this console does not know is not archived: the draft stays listed rather than disappearing.
  const open = (drafts.data?.data ?? []).filter((draft) => !isOneOf(draft.phase, 'archived') && !draft.proposalId)
  const builds = open.filter((draft) => !isImprovementDraft(draft) && !bound.some((app) => app.stackId === draft.createdApplicationStackId))
  // An AI session's own app is briefly unbound before binding; it is listed once, as the session.
  const groups = useQuery({ ...groupsQuery, enabled: false })
  const { items: buildRows, sessionApps } = buildItems(builds, me, groups.data ?? [])
  const items: UnfinishedItem[] = [
    ...(drafts.data?.unreadable ?? []).map((_, index) => ({ kind: 'unreadable' as const, id: `unreadable-${index}`, name: text.drafts.unreadable, at: '' })),
    ...(sent.data?.data ?? []).filter((proposal) => !proposalTerminal(proposal.phase)).map((proposal) => ({ kind: 'sent-proposal' as const, id: proposal.id, name: proposal.title, at: proposal.updatedAt, proposal })),
    ...(incoming.data?.data ?? []).map((proposal) => ({ kind: 'review-proposal' as const, id: proposal.id, name: proposal.title, at: proposal.updatedAt, proposal })),
    ...buildRows,
    ...open.filter(isImprovementDraft).map((draft) => {
      const state = deriveImprove(draft)
      const name = bound.find((app) => app.stackId === draft.createdApplicationStackId)?.displayName ?? draft.title
      return { kind: 'improve' as const, id: draft.id, name, state: improveStateWord(state.phase, state.version), working: state.phase === 'running', at: draft.updatedAt, draft }
    }),
    ...(apps.data ?? []).filter((app) => !app.stackId && !sessionApps.has(app.id)).map((app) => ({ kind: 'app' as const, id: app.id, name: app.displayName, at: Date.parse(app.updatedAt) > Date.parse(app.createdAt) ? app.updatedAt : app.createdAt, app })),
  ].sort((a, b) => a.kind === 'unreadable' ? b.kind === 'unreadable' ? 0 : 1 : b.kind === 'unreadable' ? -1 : Date.parse(b.at) - Date.parse(a.at))
  return { items, apps, drafts, sent, incoming, loading: apps.isPending || drafts.isPending || sent.isPending || incoming.isPending }
}

function DraftSourceNotice({ query, page }: { query: UseQueryResult<unknown, unknown>; page: RefObject<HTMLDivElement | null> }) {
  const notice = useRef<HTMLDivElement>(null)
  const retrying = useRef(false)
  const retry = () => {
    retrying.current = true
    void query.refetch()
  }
  useLayoutEffect(() => {
    if (!retrying.current || query.isFetching || query.isPending) return
    retrying.current = false
    const root = page.current
    if (!root || document.activeElement !== document.body) return
    const target = notice.current?.querySelector('button') ??
      root.querySelector<HTMLElement>('[data-draft-link]') ?? root.querySelector<HTMLElement>('[data-start-draft]') ?? root
    target.focus()
    target.scrollIntoView({ block: 'nearest' })
  }, [page, query.isFetching, query.isPending, query.errorUpdatedAt, query.dataUpdatedAt])
  if (!query.isError) return null
  return (
    <div ref={notice}>
      {query.isLoadingError ? <LoadFailed error={query.error} onRetry={retry} /> :
        <StaleNotice updatedAt={query.dataUpdatedAt} refetching={query.isFetching} onRetry={retry} />}
    </div>
  )
}

export function DraftsPage() {
  useDocumentTitle(text.drafts.title)
  const { me } = useShell()
  const lookup = useAppViews(me.projectId)
  const { items, apps, drafts, sent, incoming, loading } = useUnfinished(me)
  const complete = apps.isSuccess && drafts.isSuccess && sent.isSuccess && incoming.isSuccess
  const page = useRef<HTMLDivElement>(null)
  const focusedRow = useRef<{ row: HTMLLIElement; index: number } | null>(null)
  // Dialog focus events bubble through the originating row even though the
  // confirmation is portalled. A cancelled dialog still has its own trigger.
  useLayoutEffect(() => {
    const previous = focusedRow.current
    if (!previous || previous.row.isConnected) return
    focusedRow.current = null
    if (document.activeElement !== document.body || !page.current) return
    const links = page.current.querySelectorAll<HTMLAnchorElement>('[data-draft-link]')
    const target = links[Math.min(previous.index, links.length - 1)] ?? page.current.querySelector<HTMLElement>('[data-start-draft]') ?? page.current
    target.focus()
    target.scrollIntoView({ block: 'nearest' })
  }, [items])
  const start = me.canCreateApps ? <LinkButton data-start-draft tone="primary" href={paths.new()}>{text.drafts.create}</LinkButton> : undefined
  return (
    <div ref={page} tabIndex={-1} className="space-y-6 scroll-mt-24">
      <PageHeader title={text.drafts.title} lead={text.drafts.lead} actions={items.length ? start : undefined} />
      {/* The status lookup includes drafts; offer just one retry for that failure. */}
      <DraftSourceNotice query={drafts} page={page} />
      {!drafts.isError && items.some((item) => item.kind === 'app') ? <StatusLoadNotice lookup={lookup} /> : null}
      <DraftSourceNotice query={apps} page={page} />
      <DraftSourceNotice query={sent} page={page} />
      <DraftSourceNotice query={incoming} page={page} />
      {loading ? <AppListSkeleton /> : items.length ? (
        <ul aria-label={text.drafts.title} className="divide-y divide-stone-100 rounded-lg border border-line bg-white">
          {items.map((item, index) => {
            if (item.kind === 'unreadable') return <li key={item.id} className="px-4 py-3 text-sm text-stone-500">{item.name}</li>
            const updated = relativeTime(item.at)
            return <li key={`${item.kind}-${item.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
              onFocusCapture={event => { focusedRow.current = { row: event.currentTarget, index } }}>
            <div className="min-w-0 flex-[1_1_16rem]">
              <HrefLink data-draft-link href={item.kind === 'build' ? paths.build(item.id) : item.kind === 'improve' ? paths.improve(item.id) : item.kind === 'app' ? paths.app(item.app.path) : paths.proposal(item.id)} className="block scroll-mt-24 truncate text-sm font-semibold text-stone-900 hover:text-accent-strong hover:underline">{item.name}</HrefLink>
              <p className="mt-0.5 text-xs text-stone-500">
                {item.kind === 'build' ? text.drafts.building(stageLabels[item.stage]) : item.kind === 'improve' ? item.state : item.kind === 'app' ? item.app.group?.name ?? copy.app.noGroup : item.kind === 'sent-proposal' ? proposalText.outgoing : proposalText.incoming}
                {updated ? text.drafts.updated(updated) : ''}
              </p>
            </div>
            {item.kind === 'build' ? <div className="flex items-center gap-3">
              <StatusPill status={item.stage === 'build' ? 'deploying' : 'unfinished'} label={stateWord[item.stage]} />
              <HrefLink href={paths.build(item.id)} className="inline-flex min-h-10 items-center text-xs font-medium text-accent-strong underline md:min-h-8">{text.list.resume}</HrefLink>
              <DiscardBuildButton draft={item.draft} name={item.name} />
            </div> : item.kind === 'improve' ? <div className="flex items-center gap-3">
              <StatusPill status={item.working ? 'deploying' : 'unfinished'} label={improveText.entry.action} />
              <HrefLink href={paths.improve(item.id)} className="inline-flex min-h-10 items-center text-xs font-medium text-accent-strong underline md:min-h-8">{improveText.drafts.resume}</HrefLink>
            </div> : item.kind === 'app' ? <AppStatus app={item.app} lookup={lookup} /> : <ProposalStatus proposal={item.proposal} />}
            </li>
          })}
        </ul>
      ) : !complete ? null : (
        <EmptyState
          icon={<PencilLine aria-hidden />}
          title={text.drafts.empty}
          body={me.canCreateApps ? text.drafts.emptyBody : text.mine.cannotCreate}
          action={start}
        />
      )}
    </div>
  )
}
