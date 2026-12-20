// The single composition point for 「あなたの対応待ち」 (ux-design §6.3) and the
// maker nav badges: the console inbox plus the Platform-side facts the server
// cannot see. Every read below is shared with the screens that already make it.
import { useQuery } from '@tanstack/react-query'
import { inboxQuery, useApps, useMe } from '../../api/queries/console'
import { useProposalPeople } from '../../api/queries/proposal'
import { applicationForStack } from '../../model/app'
import type { ConsoleView } from '../../model/contracts/console'
import { useAppViews } from '../app/use-app-views'
import { stageLabels } from '../build/session'
import { text as discoverText } from '../discover/copy'
import { useUnfinished } from '../discover/drafts'
import { inboxText } from './copy'
import { draftRow, isDraftItem, orderInbox, problemRows, proposalRows, serverRows, type InboxItem } from './model'

export type Inbox = {
  /** Ordered problem, proposal, accessRequest, feedback, draft. */
  items: InboxItem[]
  /** A partial list is not a confirmed total. */
  total: number | undefined
  failure?: { error: unknown; stale: boolean; updatedAt: number; fetching: boolean; retry: () => void }
}

export function useInbox({ mineHandledByPage = false } = {}): Inbox {
  const { data: me } = useMe()
  const server = useQuery(inboxQuery)
  const views = useAppViews(me.projectId)
  const unfinished = useUnfinished(me, { poll: false })
  const mine = unfinished.apps
  const incoming = unfinished.incoming.data?.data ?? []
  // Proposals name a Platform application; the visible list maps it back to the console app.
  const visible = useApps({ scope: 'all' }, incoming.length > 0)
  const people = useProposalPeople(incoming.map((proposal) => proposal.proposer))

  // A status that is still loading or unreadable claims no problem.
  const problems = views.loading || views.failed ? [] : (mine.data ?? [])
    .filter((app) => app.stackId)
    .map((app) => ({ app, view: views.viewFor(app) }))
    .filter(({ view }) => view.status === 'failed')
    .map(({ app, view }) => ({ app, note: view.second }))
    .sort((a, b) => a.app.displayName.localeCompare(b.app.displayName))

  const items = orderInbox([
    ...problemRows(problems),
    ...proposalRows(
      incoming,
      (applicationId) => visible.data?.find((app) => applicationForStack(app.stackId, views.input)?.id === applicationId),
      (subject) => people.find((person) => person.subject === subject)?.displayName
    ),
    ...serverRows(server.data ?? []),
    ...unfinished.items.filter(isDraftItem).map((item) => draftRow(item,
      item.kind === 'build' ? discoverText.drafts.building(stageLabels[item.stage])
        : item.kind === 'improve' ? item.state
        : inboxText.note.draft)),
  ])
  // The surrounding page already reports status failures (including build drafts).
  const complete = server.isSuccess && mine.isSuccess && unfinished.incoming.isSuccess &&
    unfinished.drafts.isSuccess && !views.loading && !views.failed && !views.stale
  const total = complete ? items.length : undefined
  if (complete) return { items, total }

  // My Apps already owns the retry for its list. On Home that read is
  // part of the inbox, just like requests and incoming proposals.
  const sources = mineHandledByPage ? [server, unfinished.incoming] : [server, unfinished.incoming, mine]
  const failed = sources.filter(query => query.isError)
  if (!failed.length) return { items, total }
  const first = failed.find(query => query.isLoadingError) ?? failed[0]
  return {
    items,
    total,
    failure: {
      error: first.error,
      stale: first.isRefetchError,
      updatedAt: Math.min(...failed.map(query => query.dataUpdatedAt)),
      fetching: failed.some(query => query.isFetching),
      retry: () => {
        for (const query of failed) void query.refetch({ cancelRefetch: false })
      },
    },
  }
}

/**
 * The view the shell and home render. The server decides `me.view`; unfinished
 * drafts (a Platform fact) widen `user` to `maker`. Nothing here narrows it.
 */
export function useConsoleView(): ConsoleView {
  const { data: me } = useMe()
  const { items } = useUnfinished(me, { poll: false })
  return me.view === 'maker' || items.some(isDraftItem) ? 'maker' : 'user'
}
