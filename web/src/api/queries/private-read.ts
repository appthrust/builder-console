import { ORPCError } from '@orpc/client'
import type { QueryClient, QueryFunctionContext, QueryKey } from '@tanstack/react-query'
import { ConsoleApiError } from '../console'
import { isTransientError, platformErrorEnvelope } from '../platform-error'
import { isSessionExpiredError } from '../session-expiry'

/** A stale answer may survive a malformed refresh, never a denial or unavailable authority. */
export function accessLost(error: unknown): boolean {
  if (isSessionExpiredError(error)) return true
  const envelope = platformErrorEnvelope(error)
  if (envelope?.details?.reason === 'database_access_membership_unbound') return true
  const status = error instanceof ConsoleApiError || error instanceof ORPCError ? error.status : envelope?.status
  // An uncoded gateway 503 during rollout is not a decision from either authorization service.
  return status === 401 || status === 403 || status === 404 || (status === 503 && !isTransientError(error))
}

export const privateReads = {
  gcTime: 0,
  refetchOnReconnect: 'always',
  refetchOnWindowFocus: 'always',
} as const

/**
 * A failed refetch normally leaves the old response in Query. Redact it before the retry policy or
 * any observer can reuse it. Keep the failed query mounted: removing it would start a new request.
 * A denied draft also fences its workspace; a session and all its turns share one visibility gate.
 */
function forgetPrivateRead(client: QueryClient, key: QueryKey, error: unknown) {
  if (!accessLost(error)) return
  const [area, id, project, kind] = key
  const draftRead = area === 'build' && (kind === 'draft' || kind === 'private-plan')
  const group = area === 'build-session' && id !== 'resolve' ? key.slice(0, 2)
    : draftRead ? key.slice(0, 3) : key
  for (const query of client.getQueryCache().findAll({ queryKey: group })) {
    if (query.queryKey !== key) void query.cancel({ silent: true })
    query.setState({ data: undefined, dataUpdatedAt: 0, error: error instanceof Error ? error : new Error('Access denied'), status: 'error', fetchStatus: 'idle' })
  }
  // Lists can outlive a detail page (navigation counts). Drop the hidden row immediately, then
  // ask the server for the current list including any other ownership changes.
  const list = draftRead ? ['build', 'drafts', project]
    : area === 'proposals' && key.length === 3 ? ['proposals', id, 'list'] : undefined
  if (list) {
    const hidden = area === 'build' ? id : project
    void client.cancelQueries({ queryKey: list })
    client.setQueriesData<{ data: { id: string }[] }>({ queryKey: list }, (old) =>
      old && old.data.some((row) => row.id === hidden) ? { ...old, data: old.data.filter((row) => row.id !== hidden) } : old)
    void client.invalidateQueries({ queryKey: list })
  }
}

export async function privateRead<T>({ client, queryKey, signal }: QueryFunctionContext, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  try {
    return await read(signal)
  } catch (error) {
    if (!signal.aborted) forgetPrivateRead(client, queryKey, error)
    throw error
  }
}
