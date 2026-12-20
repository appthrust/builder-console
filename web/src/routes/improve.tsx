import { createRoute, redirect, type ErrorComponentProps } from '@tanstack/react-router'
import { buildDraftOptions } from '../api/queries/build'
import { isPlatformNotFound } from '../api/platform-error'
import { meQuery } from '../api/queries/console'
import { DraftNotFoundPage, notFoundOnDraft404 } from '../features/build/draft-not-found'
import { ImprovePage } from '../features/improve/improve-page'
import { isImprovementDraft } from '../model/improve'
import { paths } from './paths'
import { RouteError, rootRoute } from './root'

export const improveRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/improve/$draftId',
  loader: {
    // On Back, finish the shared draft read before remounting observers that can cancel it.
    staleReloadMode: 'blocking',
    handler: async ({ context, params }) => {
      const me = await context.queryClient.ensureQueryData(meQuery)
      const draft = await context.queryClient.fetchQuery({ ...buildDraftOptions(me.projectId, params.draftId), staleTime: 0 }).catch(notFoundOnDraft404)
      // A creation session opened by an improve link belongs to the build page.
      if (!isImprovementDraft(draft)) throw redirect({ href: paths.build(draft.id), replace: true })
    },
  },
  notFoundComponent: DraftNotFoundPage,
  errorComponent: function ImproveRouteError(props: ErrorComponentProps) {
    if (isPlatformNotFound(props.error)) return <DraftNotFoundPage />
    return <RouteError {...props} />
  },
  component: function ImproveRoute() {
    const { draftId } = improveRoute.useParams()
    return <ImprovePage key={draftId} draftId={draftId} />
  },
})
