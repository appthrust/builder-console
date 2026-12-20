import { createRouter } from '@tanstack/react-router'
import { queryClient } from './api/queries/shared'
import { NotFound, RouteError, RoutePending } from './routes/root'
import { routeTree } from './routes/tree'
import { tabScrollKey } from './shell/tab-owner'

// Every console search param is a plain string (`?q=`, `?group=`), so the URL
// keeps the URLSearchParams shape instead of TanStack's JSON-encoded default.
function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `?${text}` : ''
}

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  // Loaders read through React Query, which owns freshness.
  defaultPreloadStaleTime: 0,
  scrollRestoration: true,
  getScrollRestorationKey: location => tabScrollKey(location.state.__TSR_key || location.href),
  defaultPendingMs: 150,
  defaultPendingComponent: RoutePending,
  defaultErrorComponent: RouteError,
  defaultNotFoundComponent: () => <NotFound />,
  parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)),
  stringifySearch,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
