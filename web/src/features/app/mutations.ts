import { ORPCError } from '@orpc/client'
import { useMutation, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useRef, useState } from 'react'
import { lifecycleApi, type LifecycleApi, type RetirementPlan } from '../../api/lifecycle'
import { deleteApplicationSourceRepository, deleteApplicationStack } from '../../api/queries/app'
import type { IndependentRows } from '../../api/boundary'
import { keys } from '../../api/queries/shared'
import {
  approveAccessRequest,
  consoleKeys,
  createPerson,
  declineAccessRequest,
  markCommentsSeen,
  postComment,
  removeApp,
  removeComment,
  removeRetiredApp,
  removeScreenshot,
  reorderScreenshots,
  searchPeople,
  updateApp,
  uploadScreenshot,
  type ContributionInput,
  type UpdateAppInput,
  writeAppCache,
} from '../../api/queries/console'
import type { BusinessApp, Person } from '../../model/contracts/console'
import { platformErrorEnvelope } from '../../api/platform-error'
import { ConsoleApiError } from '../../api/console'
import type { AppView } from '../../model/app'
import { paths } from '../../routes/paths'
import { sourceRepositoryIdFor } from './platform'
import type { PersonPick } from './settings/parts'
import {
  applyResult, awaitsLifecycleBind, confirmPlan, failedRetirement, forgetTicket, LifecycleCreationPendingError, mayBeAccepted, readTicket,
  retirable, RetirementMismatchError, writeTicket,
  type RetirementTicket, type TicketScope,
} from './retirement'
import { copy } from '../../copy'

/** Root of every console query key (`consoleKeys.*`): an app edit can change lists, group counts and resolved paths. */
const CONSOLE_ROOT = [consoleKeys.me[0]] as const

/**
 * The Directory person behind a pick, so it can be an owner or an extra viewer: a registered person as it is
 * (nothing is looked up or created); a realm account or typed email by its address, pre-registered on first use.
 */
export async function ensurePerson(pick: PersonPick): Promise<Person> {
  if (pick.kind === 'person') return pick.person
  const entry = pick.kind === 'account' ? pick.account : { email: pick.email, displayName: pick.email }
  const email = entry.email.toLowerCase()
  const known = (await searchPeople(entry.email)).find((person) => person.email.toLowerCase() === email)
  return known ?? (await createPerson({ email: entry.email, displayName: entry.displayName }))
}

/**
 * PATCH the console record; follow the app to its new canonical path when the server moved it (a group or
 * slug change). An app born without a department keeps its `-/personal/<id>` path when one is assigned.
 */
export function useUpdateApp(app: BusinessApp) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  return useMutation({
    mutationFn: (input: UpdateAppInput) => updateApp(app.id, input),
    onSuccess: async (updated) => {
      await writeAppCache(queryClient, updated)
      await queryClient.invalidateQueries({ queryKey: CONSOLE_ROOT })
      if (updated.path !== app.path) await navigate({ href: paths.app(updated.path, 'settings'), replace: true })
    },
  })
}

/** Who may propose improvements (maintainers only): the same PATCH as every other app field, answered with the app. */
export const updateContribution = (appId: string, scope: ContributionInput['scope']): Promise<BusinessApp> => updateApp(appId, { contribution: { scope } })

/** `updateContribution` for one app; its answer enters the app cache like any app write. */
export function useUpdateContribution(app: BusinessApp) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (scope: ContributionInput['scope']) => updateContribution(app.id, scope),
    onSuccess: async (updated) => {
      await writeAppCache(queryClient, updated)
      await queryClient.invalidateQueries({ queryKey: CONSOLE_ROOT })
    },
  })
}

/** Reads the app record back: the confirmation after an app write whose answer could not be read. */
export function useAppReadBack(appId: string) {
  const queryClient = useQueryClient()
  return () => queryClient.refetchQueries({ queryKey: consoleKeys.app(appId), exact: true })
}

/** Guide edits also refresh the capabilities shown in app and directory lists. */
export function useSaveGuide(appId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: Pick<UpdateAppInput, 'guide' | 'capabilities'>) => updateApp(appId, input),
    onSuccess: async (updated) => {
      await writeAppCache(queryClient, updated)
      await queryClient.invalidateQueries({ queryKey: CONSOLE_ROOT })
    },
  })
}

// Comment writes are decoded at the boundary. The thread is read back after any outcome: an
// answer that could not be read says nothing about whether the write happened.
export function usePostComment(appId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: string) => postComment(appId, body),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: consoleKeys.comments(appId) })
    },
  })
}

export function useRemoveComment(appId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (commentId: string) => removeComment(appId, commentId),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: consoleKeys.comments(appId) }),
        queryClient.invalidateQueries({ queryKey: consoleKeys.inbox }),
      ])
    },
  })
}

/** Maintainers: the thread so far counts as read; the inbox feedback count is read back after any outcome. */
export function useMarkCommentsSeen(appId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => markCommentsSeen(appId),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: consoleKeys.inbox })
    },
  })
}

/** Screenshots ride on the app and on every directory entry, so a change refreshes all console reads. */
function useScreenshotMutation<I, O>(mutationFn: (input: I) => Promise<O>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: CONSOLE_ROOT })
    },
  })
}

export function useUploadScreenshot(appId: string) {
  return useScreenshotMutation((input: { file: File; caption?: string }) => uploadScreenshot(appId, input.file, input.caption))
}

export function useRemoveScreenshot(appId: string) {
  return useScreenshotMutation((screenshotId: string) => removeScreenshot(appId, screenshotId))
}

export function useReorderScreenshots(appId: string) {
  return useScreenshotMutation((order: string[]) => reorderScreenshots(appId, order))
}

export function useApproveAccessRequest(appId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (requestId: string) => approveAccessRequest(appId, requestId),
    onSuccess: async (response) => {
      await writeAppCache(queryClient, response.app)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: consoleKeys.accessRequestsOfApp(appId) }),
        queryClient.invalidateQueries({ queryKey: consoleKeys.accessRequestsPending }),
        queryClient.invalidateQueries({ queryKey: consoleKeys.inbox }),
      ])
    },
  })
}

export function useDeclineAccessRequest(appId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (requestId: string) => declineAccessRequest(appId, requestId),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: consoleKeys.accessRequestsOfApp(appId) }),
        queryClient.invalidateQueries({ queryKey: consoleKeys.accessRequestsPending }),
        queryClient.invalidateQueries({ queryKey: consoleKeys.inbox }),
      ])
    },
  })
}

/** What one app delete removes; kept across retries once the stack delete is accepted. */
export interface AppDeletion {
  appId: string
  /** Set on an app the lifecycle creates: it is retired or its creation resumed/cancelled, never deleted here. */
  lifecycleOperationId?: string
  applicationId?: string
  stackId?: string
  /** The ApplicationSourceRepository the console made for the stack (never the GitHub repository). */
  sourceRepositoryId?: string
  stackDeleted?: boolean
}

export interface AppDeletionDeps {
  deleteStack: (projectId: string, id: string) => Promise<unknown>
  deleteSourceRepository: (projectId: string, id: string) => Promise<unknown>
  removeApp: (appId: string) => Promise<unknown>
  wait?: (ms: number) => Promise<void>
  now?: () => number
}

/** The deleted stack still references the binding: GitOps has not pruned it within the wait. */
export class SourceStillReferencedError extends Error {
  constructor() {
    super('source repository is still referenced by the deleted application stack')
  }
}

/** GitOps prunes the deleted stack asynchronously; until then the binding answers 409 referenced_by_stack. */
const SOURCE_RELEASE_WAIT_MS = 120_000
const SOURCE_RELEASE_POLL_MS = 3_000

/**
 * Stack → its source repository binding → console record. The console record
 * is the index, so it goes last: a running app or a stray binding never loses
 * the row that lets someone delete it again. 404s count as already deleted.
 */
export async function deleteAppResources(projectId: string, deletion: AppDeletion, deps: AppDeletionDeps): Promise<void> {
  // Before any request: a lifecycle app never falls back to the stack-by-stack delete.
  if (awaitsLifecycleBind(deletion)) throw new LifecycleCreationPendingError()
  if (deletion.applicationId) throw new Error('an app bound to its Platform Application is retired through the lifecycle, never deleted stack by stack')
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = deps.now ?? Date.now
  if (deletion.stackId && !deletion.stackDeleted) {
    try {
      await deps.deleteStack(projectId, deletion.stackId)
    } catch (error) {
      if (!(error instanceof ORPCError && error.status === 404)) throw error
    }
    deletion.stackDeleted = true
  }
  if (deletion.sourceRepositoryId) {
    const deadline = now() + SOURCE_RELEASE_WAIT_MS
    for (;;) {
      try {
        await deps.deleteSourceRepository(projectId, deletion.sourceRepositoryId)
        break
      } catch (error) {
        if (error instanceof ORPCError && error.status === 404) break
        const details = platformErrorEnvelope(error)?.details
        const blockers = details?.reason === 'referenced_by_stack' && Array.isArray(details.stackIds) ? details.stackIds : undefined
        // Another stack using the binding is not ours to wait for.
        if (!blockers || !deletion.stackId || !blockers.every((id) => id === deletion.stackId)) throw error
        if (now() >= deadline) throw new SourceStillReferencedError()
        await wait(SOURCE_RELEASE_POLL_MS)
      }
    }
  }
  await deps.removeApp(deletion.appId)
}

export function useDeleteApp(projectId: string, app: BusinessApp, view: AppView) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const deletion = useRef<AppDeletion>(undefined)
  return useMutation({
    mutationFn: async () => {
      if (view.unreadableStack || view.unreadableBuild) throw new Error(copy.common.loadFailed)
      // A retry after the stack delete was accepted keeps the ids: the stack has left the lists by then.
      if (!deletion.current?.stackDeleted) {
        deletion.current = {
          appId: app.id, lifecycleOperationId: app.lifecycleOperationId, applicationId: app.applicationId,
          stackId: view.stack?.id, sourceRepositoryId: sourceRepositoryIdFor(view),
        }
      }
      await deleteAppResources(projectId, deletion.current, { deleteStack: deleteApplicationStack, deleteSourceRepository: deleteApplicationSourceRepository, removeApp })
    },
    onSuccess: () => leaveDeletedApp(queryClient, (href) => navigate({ href }), projectId, app, {
      appId: app.id, applicationId: view.platform?.id, stackId: deletion.current?.stackId, webComponentId: view.platform?.webComponentId,
    }),
  })
}

/**
 * Off a deleted app's page: its reads are cancelled and it leaves the cached lists, the caller lands on its group
 * (or their own apps, for an app without a department), and the deleted app's own reads are dropped, not refetched.
 */
async function leaveDeletedApp(queryClient: QueryClient, go: (href: string) => Promise<void>, projectId: string, app: BusinessApp, deleted: DeletedApp) {
  await forgetDeletedApp(queryClient, projectId, deleted)
  await go(app.group ? paths.group(app.group.path) : paths.mine())
  queryClient.removeQueries({ predicate: (query) => readsDeletedApp(query, projectId, deleted) })
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: CONSOLE_ROOT }),
    ...[keys.applications, keys.stacks, keys.publishes, keys.summaries, keys.sourceRepositories]
      .map((key) => queryClient.invalidateQueries({ queryKey: key(projectId) })),
  ])
}

/** The retirement plan Platform previews for one Application and Stack: read fresh for each confirmation. */
export const retirementPlanKey = (projectId: string, applicationId: string, stackId: string) => ['retirement-plan', projectId, applicationId, stackId] as const

/** One app's retirement as the delete dialog drives it (see `useAppRetirement`). */
export interface AppRetirement {
  /** The stored confirmed request, until the console record is gone. */
  ticket: RetirementTicket | undefined
  /** The retirement whose console record is gone: what was kept is shown until the dialog closes. */
  finished: RetirementTicket | undefined
  busy: boolean
  sending: boolean
  observing: boolean
  removingRecord: boolean
  /** The confirmation could not be stored, so nothing was sent: a request whose key a reload would lose is never sent. */
  unstorable: boolean
  /** The last retirement request's error (its outcome is on the ticket); ActionError speaks for `failed`. */
  sendError: Error | undefined
  /** A read-back that failed: nothing changed, the ticket stays as it was. */
  observeError: Error | undefined
  /** The console record could not be removed after Platform deleted the app. */
  recordError: Error | undefined
  confirm(plan: RetirementPlan, stackId: string): void
  advance(): void
  observe(): void
  review(): void
  /** After the dialog showing what was kept closes: off the deleted app's page. */
  leave(): Promise<void>
}

export interface AppRetirementDeps {
  lifecycle: Pick<LifecycleApi, 'retire' | 'read'>
  /** The console record's DELETE citing the retirement (`?retirementOperationId=`), which the server reads back. */
  removeRetiredApp: (input: { appId: string; retirementOperationId: string }) => Promise<void>
}

/**
 * Retires an app Platform created through its lifecycle (`app.applicationId`), one explicit step at a time:
 * - `confirm(plan)`: a new ticket (fresh key, the plan's fingerprint) is stored, then sent; it replaces a stored ticket
 *   only when Platform called that retirement off (`aborted`), never on its own;
 * - `advance()`: the same key and body again; on failure check a known receipt once, never repeat the POST;
 * - `observe()`: reads the operation back; observation only, it never advances anything;
 * - `review()`: drops a ticket Platform cannot have accepted (its plan changed) so a new plan is confirmed;
 * The console record goes only right after a result read in this session said `deleted` (a stored `deleted` is read
 * back first), and its DELETE cites that retirement for the server to verify.
 * Nothing repeats on its own; there is no force and no fallback to the stack-by-stack delete.
 */
export function useAppRetirement(projectId: string, app: BusinessApp, subject: string, deps: AppRetirementDeps = { lifecycle: lifecycleApi, removeRetiredApp }): AppRetirement {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const scope: TicketScope = { subject, projectId, appId: app.id, applicationId: app.applicationId ?? '' }
  const [ticket, setTicket] = useState(() => readTicket(scope))
  const [finished, setFinished] = useState<RetirementTicket>()
  const [unstorable, setUnstorable] = useState(false)
  // After the first send the key is also held here; a later write that fails still leaves this dialog the same request.
  const save = (next: RetirementTicket | undefined) => {
    if (next) writeTicket(scope, next)
    else forgetTicket(scope)
    setTicket(next)
  }

  // Only `settle` calls this, with a result Platform just returned for this ticket (`applyResult` checked it).
  const record = useMutation({
    mutationFn: async (done: RetirementTicket) => {
      if (done.stage !== 'deleted' || !done.operationId) throw new RetirementMismatchError()
      try {
        await deps.removeRetiredApp({ appId: app.id, retirementOperationId: done.operationId })
      } catch (error) {
        if (!(error instanceof ConsoleApiError && error.status === 404)) throw error
      }
      return done
    },
    onSuccess: (done) => {
      save(undefined)
      setFinished(done)
    },
  })
  const settle = (next: RetirementTicket) => {
    // Platform called it off: the plan read before that confirmation is stale, so the next one is read afresh.
    if (next.aborted) queryClient.removeQueries({ queryKey: retirementPlanKey(projectId, next.applicationId, next.stackId) })
    save(next)
    if (next.stage === 'deleted') record.mutate(next)
  }
  const read = useMutation({
    retry: false,
    mutationFn: async ({ seen }: { seen: RetirementTicket; failure?: Error }) =>
      applyResult(seen, await deps.lifecycle.read(projectId, seen.operationId!)),
    onSuccess: (next, { seen, failure }) => settle(failure ? failedRetirement(seen, failure, next) : next),
    onError: (_, { seen, failure }) => {
      if (failure) save(failedRetirement(seen, failure))
    },
  })
  const send = useMutation({
    retry: false,
    mutationFn: (sent: RetirementTicket) =>
      deps.lifecycle.retire(projectId, sent.applicationId, { stackId: sent.stackId, fingerprint: sent.fingerprint }, sent.key).then((result) => applyResult(sent, result)),
    onSuccess: settle,
    onError: (error, sent) => {
      // Retirement itself can remove the creator's grant. Check the accepted operation before reporting a refusal.
      if (sent.operationId && !(error instanceof RetirementMismatchError)) read.mutate({ seen: sent, failure: error })
      else save(failedRetirement(sent, error))
    },
  })
  const busy = send.isPending || read.isPending || record.isPending

  return {
    ticket,
    finished,
    busy,
    sending: send.isPending,
    observing: read.isPending,
    removingRecord: record.isPending,
    unstorable,
    sendError: !read.isPending && ticket?.outcome ? send.error ?? undefined : undefined,
    observeError: read.error ?? undefined,
    recordError: record.error ?? undefined,
    confirm(plan: RetirementPlan, stackId: string) {
      // Only an aborted ticket gives way to a new confirmation (a new key); any other may still be Platform's to finish.
      if (busy || (ticket && !ticket.aborted) || !app.applicationId || !retirable(plan)) return
      const next = confirmPlan(app.applicationId, stackId, plan)
      // Fail closed: the key must survive a reload before Platform can see it.
      if (!writeTicket(scope, next)) {
        setUnstorable(true)
        return
      }
      setUnstorable(false)
      setTicket(next)
      read.reset()
      send.mutate(next)
    },
    advance() {
      if (busy || !ticket || ticket.aborted) return
      // A stored `deleted` is never taken on trust: it is read back, and only that answer removes the record.
      if (ticket.stage === 'deleted' && ticket.operationId) {
        send.reset()
        read.mutate({ seen: ticket })
        return
      }
      read.reset()
      send.mutate(ticket)
    },
    observe() {
      if (busy || !ticket?.operationId || ticket.aborted) return
      send.reset()
      read.mutate({ seen: ticket })
    },
    review() {
      if (busy || !ticket || mayBeAccepted(ticket)) return
      queryClient.removeQueries({ queryKey: retirementPlanKey(projectId, ticket.applicationId, ticket.stackId) })
      send.reset()
      read.reset()
      save(undefined)
    },
    async leave() {
      if (!finished) return
      await leaveDeletedApp(queryClient, (href) => navigate({ href }), projectId, app, {
        appId: app.id, applicationId: finished.applicationId, stackId: finished.stackId,
      })
    },
  }
}

export interface DeletedApp {
  appId: string
  applicationId?: string
  stackId?: string
  webComponentId?: string
}

/** A query that reads only the deleted app: its console record/tools/comments or its Platform releases, env and logs. */
export function readsDeletedApp(query: Pick<Query, 'queryKey'>, projectId: string, deleted: DeletedApp): boolean {
  const key = query.queryKey
  if (key[0] === 'console') return key.slice(1).some((part) => part === deleted.appId)
  if (deleted.applicationId && (key[0] === 'releases' || key[0] === 'release-state' || key[0] === 'env-vars')) return key[1] === projectId && key[2] === deleted.applicationId
  if (deleted.webComponentId && key[0] === 'logs') return key[1] === projectId && key[2] === deleted.webComponentId
  return false
}

/**
 * After a delete, before leaving its page: stop the deleted app's in-flight reads
 * and take it out of the cached lists, so the next page derives nothing (no
 * releases, no screenshots) from an app that no longer exists. A list read
 * that started before the delete could land later with the app still in it, so
 * those reads are cancelled before the lists are edited.
 */
export async function forgetDeletedApp(queryClient: QueryClient, projectId: string, deleted: DeletedApp): Promise<void> {
  const lists = [keys.applications(projectId), keys.stacks(projectId), ['console', 'apps'], ['console', 'directory-apps']] as const
  await Promise.all([
    queryClient.cancelQueries({ predicate: (query) => readsDeletedApp(query, projectId, deleted) }),
    ...lists.map((queryKey) => queryClient.cancelQueries({ queryKey })),
  ])
  // Remove only validated rows; unreadable entries are never mutation targets.
  const without = <T extends { id: string }>(list: T[] | undefined, id: string | undefined): T[] | undefined =>
    list && id ? list.filter((item) => item.id !== id) : list
  queryClient.setQueryData<{ id: string }[]>(keys.applications(projectId), (list) => without(list, deleted.applicationId))
  queryClient.setQueryData<IndependentRows<{ id: string }>>(keys.stacks(projectId), (list) => list ? { ...list, data: without(list.data, deleted.stackId)! } : list)
  for (const prefix of [['console', 'apps'], ['console', 'directory-apps']]) {
    queryClient.setQueriesData<{ id: string }[]>({ queryKey: prefix }, (list) => without(list, deleted.appId))
  }
}

/** 作りかけ「やめる」: a draft has no stack yet, so only the console record goes; the list stays where it is. */
export function useDiscardDraft(app: BusinessApp, view: AppView) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => {
      if (view.unreadableStack || view.unreadableBuild || !view.draft || app.stackId) throw new Error(copy.common.loadFailed)
      // A draft the lifecycle creates is cancelled through the lifecycle (which then removes its record), never discarded here.
      if (app.lifecycleOperationId || app.applicationId) throw new LifecycleCreationPendingError()
      return removeApp(app.id)
    },
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: consoleKeys.app(app.id) })
      await queryClient.invalidateQueries({ queryKey: CONSOLE_ROOT })
    },
  })
}
