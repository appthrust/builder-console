import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { accountStorage } from '../../shell/tab-owner'
import { isResponseContractError } from '../../api/boundary'
import { createdAppAccessRetryDelay, putAppAccess, retryCreatedAppAccess } from '../../api/access'
import { keys } from '../../api/queries/shared'
import { isPublishPreparationPending } from '../../api/publish-retry'
import { knownValue } from '../../model/contracts/build'
import type { ShareScope } from '../../model/contracts/catalog'
import type { ConsoleValue } from '../../model/contracts/console'
import { matchesAccess } from '../../model/access'

const pendingApps = new Set<string>()
const key = (id: string) => `builder-console:create-access:${id}`
/**
 * The stored marker of an access write queued by a conventional creation's binding. A scoped AI creation never queues
 * one. An older marker (`pending`) proves neither, so it never runs a write and is dropped when read.
 */
const CONVENTIONAL = 'conventional-v1'

/** Mark before binding: a failed/reloaded bind must not lose the access operation. */
export function queueCreatedAppAccess(id: string): void {
  pendingApps.add(id)
  try { accountStorage.setItem(key(id), CONVENTIONAL) } catch { /* In-memory state still owns the operation. */ }
}

export function hasCreatedAppAccess(id: string): boolean {
  if (pendingApps.has(id)) return true
  try {
    // An unscoped marker cannot prove who initiated an access change.
    sessionStorage.removeItem(key(id))
    const stored = accountStorage.getItem(key(id))
    if (stored !== null && stored !== CONVENTIONAL) accountStorage.removeItem(key(id))
    return stored === CONVENTIONAL
  } catch { return false }
}

/**
 * The created app whose access write is queued, as the app cache holds it (the
 * decoded Console app). An unknown share scope sends no access write.
 */
export interface CreatedApp {
  id: string
  share: { scope: ConsoleValue<ShareScope> }
}

/** The app page's selected publish: its id and the observed access `matchesAccess` reads. */
export interface CreatedAppPublish {
  id: string
  access?: Parameters<typeof matchesAccess>[0]
}

/**
 * Uses the app page's selected publish, and Query's deduplication across
 * polls/remounts. The write reuses one idempotency key per app, publish and
 * scope, so a remount re-confirms instead of writing again; an unreadable
 * answer is never resent: the publish list is read back instead, and its
 * observed policy decides.
 */
export function useCreatedAppAccess(projectId: string, app: CreatedApp | undefined, publish: CreatedAppPublish | undefined) {
  const queryClient = useQueryClient()
  const queued = app ? hasCreatedAppAccess(app.id) : false
  const scope = app ? knownValue(app.share.scope) : undefined
  const queryKey = ['create-access', projectId, app?.id, publish?.id, scope]
  const request = useQuery({
    queryKey,
    queryFn: () => putAppAccess(projectId, publish!.id, scope!, `console-create-access:${app!.id}:${publish!.id}:${scope}`),
    enabled: queued && Boolean(publish) && scope !== undefined,
    retry: retryCreatedAppAccess,
    retryDelay: createdAppAccessRetryDelay,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retryOnMount: isPublishPreparationPending(queryClient.getQueryState(queryKey)?.error),
    staleTime: Infinity,
  })
  const observedAt = queryClient.getQueryState(keys.publishes(projectId))?.dataUpdatedAt ?? 0
  const applied = scope !== undefined && matchesAccess(publish?.access, scope)
  const settledAt = Math.max(request.dataUpdatedAt, request.errorUpdatedAt)
  const unconfirmed = isResponseContractError(request.error)
  useEffect(() => {
    // A confirmed write, or one whose answer could not be read: read the observed policy back.
    if (request.isSuccess || unconfirmed) void queryClient.invalidateQueries({ queryKey: keys.publishes(projectId) })
  }, [request.isSuccess, unconfirmed, queryClient, projectId])
  useEffect(() => {
    // A manual share edit may recover a rejected creation write. Its observed
    // policy, not the cached old error, decides when creation has finished.
    if (!app || !queued || !applied || !settledAt || observedAt <= settledAt) return
    pendingApps.delete(app.id)
    try { accountStorage.removeItem(key(app.id)) } catch { /* Already cleared in memory. */ }
  }, [queued, applied, settledAt, observedAt, app?.id])
  const preparing = isPublishPreparationPending(request.failureReason ?? request.error)
  return {
    error: applied || publish?.access?.pending || preparing ? null : request.error,
    waitingForPublish: !applied && preparing && request.failureCount >= 4,
  }
}
