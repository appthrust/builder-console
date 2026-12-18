import { expect, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import { createTestGateway } from '../testing/gateway'
import { databaseRowsQuery } from './data'

for (const [status, reason] of [[403, 'forbidden'], [412, 'database_access_membership_unbound']] as const) {
  test(`a ${reason} refresh removes the previous rows, including from the cache`, async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let allowed = true
    const gateway = createTestGateway({ platformFetch: async () => allowed
      ? Response.json({ rows: [{ id: 1, title: 'private' }], truncated: false })
      : Response.json({ error: { code: status === 403 ? 'forbidden' : 'failed_precondition', message: 'Denied', details: { reason } } }, { status }) })
    const query = databaseRowsQuery('commerce', 'orders-db', 'public', 'orders', { offset: 0, limit: 50 }, gateway)
    try {
      const first = await client.fetchQuery(query)
      expect(first.rows[0]).toEqual({ id: 1, title: 'private' })
      allowed = false
      await expect(client.fetchQuery(query)).rejects.toMatchObject({ status })
      expect(client.getQueryData(query.queryKey)).toBeUndefined()
    } finally {
      client.clear()
    }
  })
}
