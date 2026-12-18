import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { copy } from '../../copy'
import { useApplicationReleases, useProjectReadModels } from '../../api/queries/app'
import { useSourceRepositories } from '../../api/queries/catalog'
import { draftsOptions } from '../../api/queries/build'
import { applicationForStack, deriveAppView, stackForApplication, type AppView, type ConsoleAppsInput } from '../../model/app'
import { isOneOf, jobState } from '../../model/contracts/build'
import type { AppStack } from '../../model/contracts/app'
import type { BusinessApp } from '../../model/contracts/console'
import { isSourceBuildFailed } from './platform'
import { text } from './copy'
import { isImprovementDraft } from '../../model/improve'
import { readCreateSession } from '../create/persistence'
import { readBuildSession } from '../build/session'
import { readConsoleCreation } from '../build/console-session-state'
import { aiText } from '../build/ai-access'

export interface AppViews {
  /** Status word + second line for one BusinessApp, joined to the platform by `stackId`. */
  viewFor(app: Pick<BusinessApp, 'id' | 'stackId' | 'createdAt'>): AppView
  /** Project-wide platform read models, for screens that need more than the view. */
  input: ConsoleAppsInput
  loading: boolean
  /** A core read has nothing to show (its first load failed): no view may claim a state. */
  failed: boolean
  /** First error among the failed core queries, for LoadFailed. */
  error: unknown
  /** A core read failed to refresh: the views show the last good answers, read at `updatedAt` (the oldest). */
  stale: boolean
  updatedAt: number
  refetching: boolean
  refetch: () => void
}

const NO_STACKS: AppStack[] = []

/**
 * Loads the project read models once (plus each application's release overview)
 * and derives AppView per BusinessApp. One call per screen.
 */
export function useAppViews(projectId: string): AppViews {
  const { applications, stacks, publishes, summaries } = useProjectReadModels(projectId)
  const drafts = useQuery(draftsOptions(projectId))
  const repositories = useSourceRepositories(projectId)
  const applicationRows = applications.data
  const stackRows = stacks.data?.data ?? NO_STACKS
  const targets = useMemo(
    () =>
      (applicationRows ?? []).filter((application) => !application.status.reason).map((application) => ({
        applicationId: application.id,
        branchId: stackForApplication(application, stackRows)?.branchId ?? application.defaultBranchId,
      })),
    [applicationRows, stackRows]
  )
  const releases = useApplicationReleases(projectId, targets)

  // Derivation is cheap and pure; recomputing per render avoids memo bookkeeping
  // over a variable-length list of release queries.
  const input: ConsoleAppsInput = {
    applications: applicationRows ?? [],
    stacks: stackRows,
    publishes: publishes.data ?? [],
    componentSummaries: summaries.data ?? [],
    sourceRepositories: repositories.data?.data.map((repository) => ({ id: repository.id, buildFailed: isSourceBuildFailed(repository) })),
    releasesByApplication: Object.fromEntries(
      targets.map((target, index) => [target.applicationId, releases[index]?.data])
    ),
  }

  const core = [applications, stacks, publishes, summaries, drafts, repositories]
  const failedQuery = core.find((query) => query.isError && !query.data)
  const loading = core.some((query) => query.isPending)
  const staleQueries = core.filter((query) => query.isError && query.data)
  return {
    // Until the stacks are known a bound app would read as 停止中; say 読み込み中 instead.
    viewFor: (app) => {
      if (loading) return { status: 'deploying', label: copy.status.deploying, text: copy.common.loading, second: copy.common.loading, draft: app.stackId === null }
      // A read that never answered is not an empty list: nothing is derived from it.
      if (failedQuery) return { status: 'unknown', label: text.unsupported.label, text: copy.common.loadFailed, second: copy.common.loadFailed, draft: app.stackId === null }
      const unreadable = stacks.data?.unreadable ?? []
      const readable = stackRows.find((stack) => stack.id === app.stackId)
      if (unreadable.length && (!readable || unreadable.some((row) => row.id === app.stackId || row.id === app.id))) {
        return { status: 'unknown', label: text.unsupported.label, text: copy.common.loadFailed, second: copy.common.loadFailed, draft: false, unreadableStack: true }
      }
      const unreadableBuild = drafts.data?.unreadable.some((row) => row.id !== undefined &&
        (readBuildSession(row.id)?.createdAppId === app.id || readConsoleCreation(row.id)?.createdAppId === app.id))
      const session = app.stackId ? undefined : readCreateSession(app.id)
      const application = applicationForStack(app.stackId, input)
      // Build progress comes from the session that made the app; improvement sessions have their own page.
      const draft = drafts.data?.data.find((item) => application && !item.proposalId && !isImprovementDraft(item) && item.createdApplicationId === application.id)
      const execution = draft?.creationExecutions.at(-1)
      const handoff = execution?.approval?.implementationHandoff ?? draft?.creationPlan?.implementationHandoff
      const build = draft && handoff ? {
        draftId: draft.id,
        initialReleaseId: readBuildSession(draft.id)?.initialReleaseId,
        taskCount: handoff.tasks.length,
        tasks: draft.implementationRuns?.at(-1)?.tasks,
        run: draft.implementationRuns?.at(-1),
      } : undefined
      const view = deriveAppView(app, input, Date.now(), {
        observed: drafts.isSuccess,
        // A job in a state this console does not know may still run: it counts as in progress, never as finished.
        inProgress: Boolean(drafts.data?.unreadable.length) || drafts.data?.data.some((item) =>
          !item.proposalId && [...item.creationPlanGenerations, ...item.creationExecutions].some((operation) => jobState(operation) !== 'settled')
        ),
        progress: session?.progress,
        reason: session?.failure?.message,
      }, build)
      const hold = application && drafts.data?.data.find((item) => item.createdApplicationId === application.id && item.holdReason)?.holdReason
      if (hold && !unreadableBuild) {
        const reason = aiText.hold[hold]
        return { ...view, status: 'deploying', text: reason, second: reason, label: copy.status.deploying, url: undefined,
          platform: view.platform && { ...view.platform, status: 'deploying', statusText: reason, url: undefined } }
      }
      // A private initial build can finish without a public release. Further work starts a proposal.
      if (!unreadableBuild && draft?.scopedAI && isOneOf(build?.run?.status, 'succeeded') && build?.tasks?.some((task) => isOneOf(task.status, 'done')) && build.tasks.every((task) => isOneOf(task.status, 'done', 'skipped'))) {
        return { ...view, build: { draftId: draft.id, phase: 'done' } }
      }
      if (!unreadableBuild) return view
      // Unknown is unknown: no secondary build notice speaks for an app whose creating draft cannot be read.
      const { latestBuildFailed: _latest, ...known } = view
      return { ...known, status: 'unknown', label: text.unsupported.label, text: copy.common.loadFailed, second: copy.common.loadFailed, unreadableBuild: true }
    },
    input,
    loading,
    failed: failedQuery !== undefined,
    error: failedQuery?.error,
    stale: staleQueries.length > 0,
    updatedAt: Math.min(...staleQueries.map((query) => query.dataUpdatedAt)),
    refetching: core.some((query) => query.isFetching),
    refetch: () => {
      for (const query of core) void query.refetch()
    },
  }
}
