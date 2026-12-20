// App detail (ux-design §6.5, §6.7): people who maintain the app get the header with the app URL as the hero, then
// tabs 概要 / つかいかた / データ / 更新履歴 / 設定 / ログ; everyone else gets the tab-less intro page for every tab URL.
// The route resolves `/<group-path>/<slug>` to the BusinessApp; the platform side is joined by `stackId` (src/model/app.ts).
import { ExternalLink, Lock, MoreHorizontal, Pencil, Trash2, Users } from 'lucide-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useNavigate, useRouterState } from '@tanstack/react-router'
import { useRef, useState, type RefObject } from 'react'
import { appAccessRequestsQuery, useGroups, useMe } from '../../api/queries/console'
import { accessRequestsQuery } from '../../api/queries/application-iam'
import { audienceCopy } from '../../copy/audience'
import { applicationIamMode, platformApplicationName } from '../../model/application-iam'
import { knownValue } from '../../model/contracts/build'
import { databaseTablesQuery, isDataForbidden, isDataMembershipUnbound } from '../../api/queries/data'
import { isLogsForbidden, useComponentLogs } from '../../api/queries/app'
import { useSourceRepositories } from '../../api/queries/catalog'
import { copy, relativeTime } from '../../copy'
import type { AppView } from '../../model/app'
import { isOneOf } from '../../model/contracts/build'
import type { BusinessApp } from '../../model/contracts/console'
import { shareSentence } from '../../model/share'
import { deriveAccess } from '../../model/access'
import { AccessForbiddenError } from '../../api/access'
import { sharingCopy } from '../../copy/sharing'
import { useCreatedAppAccess } from '../create/access'
import { ShareDialog } from './share-dialog'
import { PendingBadge } from './pending-badge'
import { paths, type AppTab } from '../../routes/paths'
import {
  AppIcon,
  Button,
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HrefLink,
  LinkButton,
  LinkTabs,
  LoadFailed,
  Loading,
  StatusPill,
  useDocumentTitle,
} from '../../ui'
import { text } from './copy'
import { DataTab } from './data/data-tab'
import { dataText } from './data/copy'
import { DeleteAppDialog } from './delete-dialog'
import { GuideTab } from './guide-tab'
import { LogsTab } from './logs-tab'
import { OverviewTab, UserViewLink } from './overview-tab'
import { IntroPage, useUserPreview } from './intro-page'
import { lastUpdate, sourceRepositoryFor } from './platform'
import { ReleasesTab } from './releases-tab'
import { SettingsTab } from './settings-tab'
import { readCreateSession } from '../create/persistence'
import { useAppViews } from './use-app-views'
import { StaleNotice } from './notices'
import { OwnerLinks } from './owner-links'
import { ImproveButton } from '../improve/entry'
import { BuildFailureNotice } from '../build/build-failure-notice'
import { proposalsOptions } from '../../api/queries/proposal'
import { useApplicationOperations } from '../../api/queries/application-operations'
import { text as proposalText } from '../proposals/copy'

const TABS: readonly AppTab[] = ['overview', 'guide', 'data', 'releases', 'settings', 'logs']

/** `app` comes from the route's live `appQuery`, so edits made here flow back in. */
export function AppPage({ app, tab }: { app: BusinessApp; tab: AppTab }) {
  const preview = useUserPreview()
  // Not maintaining the app: the intro page for every tab URL (settings, data, logs, …), never a tab (§6.5).
  if (!app.permissions.maintain) return <IntroPage app={app} tab={tab} />
  if (preview.active) return <IntroPage app={app} onExitPreview={preview.exit} />
  return <MaintainerAppPage app={app} tab={tab} />
}

function MaintainerAppPage({ app, tab }: { app: BusinessApp; tab: AppTab }) {
  useDocumentTitle(app.displayName)
  const me = useMe().data
  const projectId = me.projectId
  const groups = useGroups().data
  const views = useAppViews(projectId)
  const repositories = useSourceRepositories(projectId)
  const view = views.viewFor(app)
  // The console writes URL access only for apps whose users it still governs; the Platform owns the others.
  const iamMode = applicationIamMode(app)
  const legacy = iamMode === 'legacy'
  const creationAccess = useCreatedAppAccess(projectId, !legacy || view.unreadableStack || view.unreadableBuild ? undefined : app, view.platform?.publish)
  const [manualAccessError, setManualAccessError] = useState<unknown>(null)
  const accessError = manualAccessError ?? creationAccess.error
  const access = legacy
    ? deriveAccess(view.platform?.publish?.access, app, groups, accessError instanceof AccessForbiddenError ? 'forbidden' : accessError ? 'failed' : undefined)
    : { state: 'applied' as const, applied: true, label: audienceCopy.status[iamMode] }
  const logs = useComponentLogs(projectId, view.platform?.webComponentId, view.platform?.branchId, tab === 'logs')
  const logsForbidden = isLogsForbidden(logs.error)
  const sharing = legacy ? shareSentence(app.share, groups, app.group) : access.label
  const canEdit = !view.unreadableStack && !view.unreadableBuild && app.permissions.maintain
  const requests = useQuery({ ...appAccessRequestsQuery(app.id), enabled: canEdit && legacy })
  // The badge only counts; deciding stays the Platform's (access:manage) inside the dialog.
  const platformName = platformApplicationName(app)
  const platformRequests = useInfiniteQuery({ ...accessRequestsQuery({ projectId, app: platformName ?? '' }), enabled: canEdit && iamMode === 'platform' && platformName !== undefined })
  const partialCount = canEdit && iamMode === 'platform' && platformName !== undefined && platformRequests.hasNextPage
  const pendingCount = !canEdit ? 0
    : legacy ? requests.data?.filter((request) => isOneOf(request.status, 'pending')).length ?? 0
      : platformRequests.data?.pages.flatMap((page) => page.data).filter((request) => knownValue(request.state) === 'pending').length ?? 0
  // The listing and the bound Application have separate permissions.
  const applicationId = view.unreadableStack ? undefined : view.stack?.applicationId
  const { operations, checking } = useApplicationOperations(projectId, applicationId)
  const databaseId = operations?.readData ? view.stack?.databaseComponentId : undefined
  // A data URL for an app without the tab shows the overview once the stacks and the operations are known.
  const deciding = views.loading || checking
  const current: AppTab = tab === 'data' && !databaseId && !deciding ? 'overview' : tab
  const dataTables = useQuery({ ...databaseTablesQuery(projectId, databaseId), enabled: current === 'data' })
  const dataLockedTitle = isDataForbidden(dataTables.error)
    ? dataText.forbiddenTitle
    : isDataMembershipUnbound(dataTables.error) ? dataText.membershipUnboundTitle : undefined
  const session = view.draft ? readCreateSession(app.id) : undefined
  const sourceRepository = view.draft
    ? repositories.data?.data.find((repository) => repository.id === session?.progress.sourceRepositoryId)
    : sourceRepositoryFor(view, repositories.data?.data)
  // History navigation between tabs keeps this page mounted. Dismiss the
  // dialog only when the router commits the new tab, not on a cancelled Back.
  const [dialog, setDialog] = useState<{ tab: AppTab; kind: 'share' | 'delete' }>()
  if (dialog && dialog.tab !== tab) setDialog(undefined)
  const navigate = useNavigate()
  const requestsLink = useRouterState({ select: state => state.location.hash === 'requests' }) && tab === 'overview'
  // Back removes the hash before the old overview unmounts. Only acknowledge
  // feedback once navigation has settled on an unobstructed overview.
  const navigating = useRouterState({ select: state => state.status === 'pending' })
  const shareButton = useRef<HTMLButtonElement>(null)
  const closeShare = () => {
    setDialog(undefined)
    if (requestsLink) void navigate({ hash: '', search: true, replace: true, resetScroll: false })
  }
  const openShare = () => setDialog({ tab, kind: 'share' })
  const openDelete = () => setDialog({ tab, kind: 'delete' })

  const tabs = TABS.filter((id) => id !== 'data' || databaseId).map((id) => {
    const lockedTitle = id === 'logs' && logsForbidden ? text.logs.forbiddenTitle : id === 'data' ? dataLockedTitle : undefined
    return {
      id,
      label: lockedTitle ? <span className="inline-flex items-center gap-1.5"><Lock aria-label={lockedTitle} className="size-3.5" />{copy.app.tabs[id]}</span> : copy.app.tabs[id],
      href: paths.app(app.path, id),
    }
  })

  return (
    <div className="mx-auto w-full max-w-5xl">
      <AppHeader app={app} tab={tab} view={view} projectId={projectId} sharing={access.label} canEdit={canEdit} pendingCount={pendingCount} partialCount={partialCount} shareButton={shareButton} onShare={openShare} onDelete={openDelete} />
      <BuildFailureNotice failure={view.stack?.buildFailure} projectId={projectId} stackId={app.stackId ?? undefined} title={app.displayName} canEdit={canEdit} legacy behind={view.latestBuildFailed ? { runUrl: sourceRepository?.build?.runUrl } : undefined} />

      {/* 「利用者にはこう見えます →」 continues the tab row's rule on wide screens and sits above the tabs on phones. */}
      <div
        className="mt-8 flex flex-col-reverse sm:flex-row sm:items-start [&_a]:scroll-mt-20"
        onFocus={({ target }) => {
          if (target.matches(':focus-visible')) target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }}
      >
        <div className="min-w-0 flex-1">
          <LinkTabs label={text.header.tabsLabel} tabs={tabs} current={current} />
        </div>
        <div className="self-end sm:mb-6 sm:flex sm:h-[41px] sm:shrink-0 sm:items-center sm:self-auto sm:border-b sm:border-stone-200 sm:pl-4">
          <UserViewLink />
        </div>
      </div>

      <div>
        {views.stale && !views.failed ? <div className="mt-4"><StaleNotice updatedAt={views.updatedAt} refetching={views.refetching} onRetry={views.refetch} /></div> : null}
        {views.failed ? (
          <LoadFailed onRetry={views.refetch} error={views.error} />
        ) : current === 'overview' ? (
          <OverviewTab
            covered={navigating || requestsLink || dialog?.tab === tab}
            projectId={projectId}
            app={app}
            view={view}
            sharing={sharing}
            access={access}
            accessError={accessError}
            sourceRepository={sourceRepository}
            canEdit={canEdit}
            onDelete={openDelete}
          />
        ) : current === 'guide' ? (
          <GuideTab key={app.id} app={app} view={view} canEdit={canEdit} covered={navigating || dialog?.tab === tab} />
        ) : current === 'data' ? (
          deciding || !databaseId ? <Loading /> : <DataTab projectId={projectId} app={app} view={view} canEdit={operations?.writeData === true} isAdmin={me.isConsoleAdmin} />
        ) : current === 'releases' ? (
          <ReleasesTab projectId={projectId} view={view} />
        ) : current === 'settings' ? (
          <SettingsTab projectId={projectId} app={app} view={view} access={access} onShare={openShare} sourceRepository={sourceRepository} canEdit={canEdit} canEditEnvironment={operations?.editEnvironment === true} onDelete={openDelete} />
        ) : (
          <LogsTab app={app} view={view} logs={logs} isAdmin={me.isConsoleAdmin} />
        )}
      </div>

      {canEdit ? <DeleteAppDialog projectId={projectId} app={app} view={view} sourceRepository={sourceRepository} open={dialog?.kind === 'delete'} onOpenChange={(open) => setDialog(open ? { tab, kind: 'delete' } : undefined)} /> : null}
      {dialog?.kind === 'share' || (requestsLink && canEdit && !views.loading) ? (
        <ShareDialog
          app={app} me={me} canEdit={canEdit} publishId={view.platform?.publish?.id} url={view.url} access={access}
          open onOpenChange={(open) => open ? openShare() : closeShare()} onAccessError={setManualAccessError}
          returnFocusRef={requestsLink ? shareButton : undefined}
        />
      ) : null}
    </div>
  )
}

function AppHeader({
  app,
  tab,
  view,
  projectId,
  sharing,
  canEdit,
  pendingCount,
  partialCount,
  shareButton,
  onShare,
  onDelete,
}: {
  app: BusinessApp
  tab: AppTab
  view: AppView
  projectId: string
  sharing: string
  canEdit: boolean
  pendingCount: number
  partialCount: boolean
  shareButton: RefObject<HTMLButtonElement | null>
  onShare: () => void
  onDelete: () => void
}) {

  const updatedAt = relativeTime(lastUpdate(app, view))
  const settingsHref = paths.app(app.path, 'settings')
  // AI improvement needs a live binding and never competes with an unfinished build session.
  const improvable = canEdit && !(view.build && view.build.phase !== 'done')
  const proposals = useQuery({ ...proposalsOptions(projectId, { applicationId: view.stack?.applicationId, phase: 'Proposed' }), enabled: canEdit && !!view.stack?.applicationId })

  return (
    <header>
      {/* The actions wrap under the name when the row cannot keep the name readable (phones). */}
      <div className="flex flex-wrap items-start gap-4">
        <AppIcon icon={app.icon} name={app.displayName} size="lg" />
        <div className="min-w-0 flex-[1_1_10rem]">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <h1 className="text-xl font-semibold break-words text-stone-900">{app.displayName}</h1>
            <StatusPill status={view.status} label={view.label} />
          </div>
          <p className="mt-1.5 text-sm text-stone-700" data-testid="status-text">
            {view.second}
          </p>
          {view.build && view.build.phase !== 'done' ? (
            <HrefLink href={paths.build(view.build.draftId)} className="mt-2 inline-flex min-h-8 items-center text-sm font-medium text-accent-strong underline">{text.overview.resume}</HrefLink>
          ) : null}
          <ul className="mt-2 flex flex-col gap-0.5 text-xs text-stone-500 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-2" data-testid="app-meta">
            <li className="inline-flex items-center gap-1">
              {app.group
                ? <HrefLink href={paths.group(app.group.path)} className="inline-flex min-h-8 items-center text-stone-600 hover:text-accent-strong hover:underline">{app.group.name}</HrefLink>
                : <span className="inline-flex min-h-8 items-center text-stone-600">{copy.app.noGroup}</span>}
            </li>
            <li className="inline-flex items-center gap-1 sm:before:mr-1 sm:before:content-['・']">
              <span data-testid="header-access-status">{sharing}</span>
            </li>
            <li className="inline-flex min-w-0 items-center gap-1.5 sm:before:mr-0.5 sm:before:content-['・']">
              {copy.app.owners} <OwnerLinks owners={app.owners} className="text-xs" />
            </li>
            {updatedAt ? <li className="sm:before:mr-2 sm:before:content-['・']">{copy.app.updated(updatedAt)}</li> : null}
          </ul>
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1 sm:gap-4">
          {canEdit && view.stack?.applicationId ? <LinkButton href={paths.proposals(view.stack.applicationId)} size="sm">{proposalText.title}<PendingBadge count={proposals.data?.data.length ?? 0} /></LinkButton> : null}
          {improvable && app.stackId ? <ImproveButton key={`${app.id}:${tab}`} app={app} stackId={app.stackId} projectId={projectId} legacy /> : null}
          <Button ref={shareButton} onClick={onShare} icon={<Users />} aria-label={sharingCopy.title} aria-description={partialCount ? audienceCopy.moreRequests : undefined}>{sharingCopy.title}<PendingBadge count={pendingCount} partial={partialCount} /></Button>
          {canEdit ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button tone="secondary" aria-label={text.header.menu} className="w-9 px-0" icon={<MoreHorizontal />} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem asChild>
                  <HrefLink href={settingsHref}>
                    <Pencil aria-hidden />
                    {text.header.edit}
                  </HrefLink>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onShare}>
                  <Users aria-hidden />
                  {text.header.share}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={onDelete}
                  className="text-bad-ink data-highlighted:bg-bad-soft data-highlighted:text-bad-ink [&_svg]:text-bad"
                >
                  <Trash2 aria-hidden />
                  {text.header.delete}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
      {canEdit && proposals.error ? <LoadFailed error={proposals.error} onRetry={() => void proposals.refetch()} /> : null}

      <div className="mt-5 flex flex-col gap-3 rounded-lg border border-stone-200 bg-white px-4 py-3.5 sm:flex-row sm:items-center sm:gap-4">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-stone-500">{text.header.urlLabel}</p>
          {view.url ? (
            <a
              href={view.url}
              target="_blank"
              rel="noreferrer"
              className="mt-0.5 block font-mono text-[15px] break-all text-accent-strong underline-offset-2 hover:underline"
              data-testid="app-url"
            >
              {view.url}
            </a>
          ) : (
            <p className="mt-0.5 text-sm text-stone-500">{copy.app.noUrl}</p>
          )}
        </div>
        {view.url ? (
          <div className="flex shrink-0 items-center gap-2">
            <CopyButton value={view.url} label={copy.app.copyUrl} />
            <LinkButton external href={view.url} tone="primary" icon={<ExternalLink />}>
              {copy.app.open}
            </LinkButton>
          </div>
        ) : null}
      </div>
    </header>
  )
}
