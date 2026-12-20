// Platform transport: the typed oRPC client over the shared contract. It
// returns undecoded outputs; the gateway (gateway.ts) is the only reader that
// turns them into domain values. Screens never touch fetch or headers directly.
//
// The console is served same-origin with a reverse proxy: `/api/*` goes to the
// Platform API, and the Authorization header is attached by the OIDC edge
// (Envoy) in front of the console. The SPA never sees or requests a token.
import { platformApiRouter as router } from '@appthrust/api-schema/platform-api-router'
import { createORPCClient } from '@orpc/client'
import type { ContractRouterClient } from '@orpc/contract'
import { OpenAPILink } from '@orpc/openapi-client/fetch'
import { lifecycleOperations } from './contracts/platform/lifecycle-router'
import { assertSessionActive, checkSessionResponse } from './session-expiry'

/**
 * Per-call context: the caller's idempotency key, an observer of the HTTP status (the gateway checks success
 * statuses), the exact validator a conditional write sends as `If-Match`, and an observer of the answer's `ETag`.
 */
export type PlatformClientContext = {
  idempotencyKey?: string
  ifMatch?: string
  onResponseStatus?: (status: number) => void
  onResponseETag?: (etag: string | undefined) => void
}
export type PlatformApiClient = ContractRouterClient<typeof router, PlatformClientContext>

const READ_TIMEOUT_MS = 8_000

type FetchImpl = (request: Request) => Promise<Response>

/** Session latch, Idempotency-Key for writes, read timeout and manual redirects around `fetchImpl`. */
export function createPlatformFetch(fetchImpl: FetchImpl) {
  return async (request: Request, autoKey = true) => {
    assertSessionActive()
    const headers = new Headers(request.headers)
    const read = request.method === 'GET' || request.method === 'HEAD'
    if (autoKey && !read && !headers.has('Idempotency-Key')) {
      headers.set('Idempotency-Key', crypto.randomUUID())
    }
    const signal = read
      ? AbortSignal.any([request.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
      : request.signal
    const privateRead = read && /\/(?:application-drafts|source-change-proposals|dev-workspaces)(?:\/|$)/.test(new URL(request.url).pathname)
    return checkSessionResponse(await fetchImpl(new Request(request, { headers, signal, redirect: 'manual', ...(privateRead ? { cache: 'no-store' as const } : {}) })))
  }
}

const defaultFetch = createPlatformFetch((request) => fetch(request))

/**
 * A Platform API client. `fetch` is the network call under the session and
 * idempotency handling (tests inject it); `origin` defaults to the page origin,
 * read per request, so creating the default never touches `window`.
 */
export function createPlatformTransport(options: { fetch?: FetchImpl; origin?: () => string } = {}): PlatformApiClient {
  const send = options.fetch ? createPlatformFetch(options.fetch) : defaultFetch
  // Contract paths already start with `/api/v1`, so the base is the bare origin
  // (an `/api` suffix would produce `/api/api/v1/...`).
  const link = new OpenAPILink<PlatformClientContext>(router, {
    url: options.origin ?? (() => window.location.origin),
    headers: ({ context }) => ({
      ...(context.idempotencyKey ? { 'Idempotency-Key': context.idempotencyKey } : {}),
      // Sent exactly as the server answered it: never a wildcard, never reformatted.
      ...(context.ifMatch ? { 'If-Match': context.ifMatch } : {}),
    }),
    // Lifecycle writes require a caller-held key in their detailed inputs;
    // their read-only POST previews must not acquire a fresh key either.
    fetch: (request, _init, _options, path) => send(request, !lifecycleOperations.has(path[0])),
    clientInterceptors: [
      async ({ next, context }) => {
        const response = await next()
        context.onResponseStatus?.(response.status)
        if (context.onResponseETag) {
          const etag = response.headers.etag
          context.onResponseETag(typeof etag === 'string' && etag ? etag : undefined)
        }
        return response
      },
    ],
  })
  return createORPCClient(link)
}
