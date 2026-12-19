import { createRoute, redirect } from '@tanstack/react-router'
import { appQuery } from '../api/queries/console'
import { paths } from './paths'
import { notFoundOn404 } from './resource'
import { rootRoute } from './root'

/** Permanent id URL `/-/apps/<id>` (notifications, external links): replaced by the app's current path. */
export const appByIdRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/apps/$appId',
  loader: async ({ context, params, location }) => {
    const app = await context.queryClient.fetchQuery({ ...appQuery(params.appId), staleTime: 0 }).catch(notFoundOn404)
    const hash = location.hash ? `#${location.hash}` : ''
    throw redirect({ href: `${paths.app(app.path)}${location.searchStr}${hash}`, replace: true })
  },
})
