import { createRoute } from '@tanstack/react-router'
import { AppManagersPage } from '../features/adoption'
import { rootRoute } from './root'

export const adminAppManagersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/admin/app-managers',
  component: AppManagersPage,
})
