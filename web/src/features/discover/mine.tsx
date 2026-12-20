import { useQuery } from '@tanstack/react-query'
import { LayoutGrid } from 'lucide-react'
import { appsQuery } from '../../api/queries/console'
import { copy } from '../../copy'
import { paths, type MineSearch } from '../../routes/paths'
import { useShell } from '../../shell/use-shell'
import { EmptyState, LinkButton, LoadFailed, PageHeader, useDocumentTitle } from '../../ui'
import { useAppViews } from '../app/use-app-views'
import { StaleNotice } from '../app/notices'
import { InboxPanel } from '../inbox'
import { AppListSkeleton, AppTable, StatusLoadNotice, usePendingAccessRequestCounts } from './app-list'
import { text } from './copy'
import { OperationsEntry } from './operations-entry'

/**
 * Apps whose 担当者 includes the caller (ux-design §7.1 自分のアプリ); empty → the create path.
 * Only apps that exist (bound to the platform); anything half-made is under 作りかけ (drafts.tsx).
 * Every 「あなたの対応待ち」 row sits above the list: home's 「すべて見る」 leads here.
 * Below the list, work given on a Platform app that is not listed (`stack`: the one chosen).
 */
export function MinePage({ status, stack, tool }: MineSearch) {
  useDocumentTitle(copy.mine.title)
  const { me, currentGroup } = useShell()
  const apps = useQuery(appsQuery({ scope: 'mine' }))
  const lookup = useAppViews(me.projectId)
  const pendingCounts = usePendingAccessRequestCounts()
  const problemOnly = status === 'problem'
  const bound = (apps.data ?? []).filter((app) => app.stackId)
  const visible = problemOnly ? bound.filter((app) => lookup.viewFor(app).status === 'failed') : bound
  const complete = apps.isSuccess && (!problemOnly || (!lookup.failed && !lookup.stale))
  // Offered once the list is known, so a listed app never shows up as another one.
  const operations = !problemOnly && apps.isSuccess
  return (
    <div className="space-y-6">
      <PageHeader title={copy.mine.title} lead={problemOnly ? text.mine.problemLead : copy.mine.lead}
        actions={problemOnly ? <LinkButton href={paths.mine()}>{text.mine.seeAll}</LinkButton> : undefined} />
      {problemOnly ? null : <InboxPanel limit={Number.POSITIVE_INFINITY} mineHandledByPage />}
      <StatusLoadNotice lookup={lookup} />
      {apps.isRefetchError ? <StaleNotice updatedAt={apps.dataUpdatedAt} refetching={apps.isFetching} onRetry={() => void apps.refetch()} /> : null}
      {apps.isPending || (problemOnly && lookup.loading) ? (
        <AppListSkeleton />
      ) : apps.isLoadingError ? (
        <LoadFailed error={apps.error} onRetry={() => void apps.refetch()} />
      ) : !complete && visible.length === 0 ? null : (
        <AppTable
          apps={visible}
          lookup={lookup}
          pendingCounts={pendingCounts}
          showGroup
          expandReason={problemOnly}
          caption={copy.mine.title}
          emptyState={problemOnly ? <EmptyState icon={<LayoutGrid aria-hidden />} title={text.mine.noProblems} /> :
            <EmptyState
              icon={<LayoutGrid aria-hidden />}
              title={copy.mine.empty}
              body={me.canCreateApps ? text.mine.emptyBody : text.mine.cannotCreate}
              action={
                me.canCreateApps ? (
                  <LinkButton tone="primary" href={paths.new({ group: currentGroup?.path })}>
                    {copy.mine.emptyAction}
                  </LinkButton>
                ) : undefined
              }
            />
          }
        />
      )}
      {operations ? (
        <OperationsEntry projectId={me.projectId} listed={new Set(bound.flatMap((app) => app.stackId ? [app.stackId] : []))} selected={stack} tool={tool} />
      ) : null}
    </div>
  )
}
