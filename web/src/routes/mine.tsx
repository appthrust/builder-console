import { createRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { MinePage } from '../features/discover'
import { rootRoute } from './root'

export const mineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/mine',
  validateSearch: z.object({
    status: z.literal('problem').optional().catch(undefined),
    stack: z.string().optional(),
    tool: z.enum(['settings', 'data']).optional().catch(undefined),
    table: z.string().optional(),
    q: z.string().optional(),
    row: z.string().optional(),
    offset: z.string().optional(),
    orderBy: z.string().optional(),
    direction: z.enum(['asc', 'desc']).optional().catch(undefined),
  }),
  component: function MineRoute() {
    const { status, stack, tool, table } = mineRoute.useSearch()
    return <MinePage status={status} stack={stack} tool={table ? 'data' : tool} />
  },
})
