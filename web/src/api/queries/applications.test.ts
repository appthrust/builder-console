import { expect, test } from 'bun:test'
import { isCancelledError, QueryClient } from '@tanstack/react-query'
import { operationsTargets } from '../../features/operations/targets'
import { createTestGateway } from '../testing/gateway'
import { applicationsQuery } from './app'
import { retryQuery } from './shared'

const application = (id: string) => ({ id, name: id, projectId: 'commerce', defaultBranchId: 'production', status: { phase: 'healthy', conditions: [] } })
const page = (id: string, nextCursor: string) => Response.json({ data: [application(id)], meta: { nextCursor } })

function applicationPages(...responses: Response[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: retryQuery, retryDelay: 0 } } })
  const requests: URL[] = []
  const gateway = createTestGateway({
    platformFetch: async (request) => {
      requests.push(new URL(request.url))
      const response = responses.shift()
      if (!response) throw new Error('Unexpected application page request')
      return response
    },
  })
  return { client, requests, query: applicationsQuery('commerce', gateway) }
}

test('a stack whose application is on the second page can be selected without per-stack reads', async () => {
  const first = Array.from({ length: 200 }, (_, index) => application(`app-${100 + index}`))
  const { client, requests, query } = applicationPages(
    Response.json({ data: first, meta: { total: 201, limit: 200, nextCursor: 'opaque_1-2' } }),
    Response.json({ data: [application('late-app')], meta: { total: 201, limit: 200, cursor: 'opaque_1-2' } }),
  )
  try {
    const applications = await client.fetchQuery(query)
    expect(applications.map((app) => app.id)).toEqual([...first.map((app) => app.id), 'late-app'])
    const targets = operationsTargets({
      applications,
      stacks: [{ id: 'selected-stack', projectId: 'commerce', templateId: 'web-postgres', applicationId: 'late-app', sourceKind: { kind: 'known', value: 'application-source-repository' } }],
    }, new Set())
    expect(targets.find(({ stack }) => stack.id === 'selected-stack')).toMatchObject({ applicationId: 'late-app', branchId: 'production' })
    expect(requests.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ['/api/v1/projects/commerce/applications', { limit: '200' }],
      ['/api/v1/projects/commerce/applications', { limit: '200', cursor: 'opaque_1-2' }],
    ])
  } finally { client.clear() }
})

test('a malformed continuation on a later page fails the entire read', async () => {
  const { client, requests, query } = applicationPages(page('one', 'after-one'), page('two', '   '))
  try {
    await expect(client.fetchQuery(query)).rejects.toMatchObject({
      outcome: 'read_failed', issues: [{ path: '/meta/nextCursor', code: 'invalid_value' }],
    })
    expect(client.getQueryData(query.queryKey)).toBeUndefined()
    expect(requests).toHaveLength(2)
  } finally { client.clear() }
})

test('a cursor cycle fails without following the same cursor twice or exposing it in the error', async () => {
  const { client, requests, query } = applicationPages(page('one', 'sensitive-cursor'), page('two', 'next'), page('three', 'sensitive-cursor'))
  try {
    const error = await client.fetchQuery(query).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ outcome: 'read_failed', issues: [{ path: '/meta/nextCursor', code: 'invalid_value' }] })
    expect(JSON.stringify(error)).not.toContain('sensitive-cursor')
    expect(requests.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'sensitive-cursor', 'next'])
    expect(client.getQueryData(query.queryKey)).toBeUndefined()
  } finally { client.clear() }
})

test('a denied second page never replaces a complete cached list with partial results', async () => {
  const { client, query } = applicationPages(
    Response.json({ data: [application('old')] }),
    page('one', 'after-one'),
    Response.json({ error: { code: 'forbidden', message: 'Access denied' } }, { status: 403 }),
  )
  try {
    const previous = await client.fetchQuery(query)
    expect(previous.map((app) => app.id)).toEqual(['old'])
    await expect(client.fetchQuery(query)).rejects.toMatchObject({ status: 403 })
    expect(client.getQueryData<typeof previous>(query.queryKey)).toBe(previous)
  } finally { client.clear() }
})

test('cancelling the list aborts the in-flight continuation request', async () => {
  const client = new QueryClient()
  let continuation: Request | undefined
  const gateway = createTestGateway({
    platformFetch: async (request) => {
      if (!new URL(request.url).searchParams.has('cursor')) return page('one', 'after-one')
      continuation = request
      void client.cancelQueries()
      return Response.json({ data: [application('two')] })
    },
  })
  const query = applicationsQuery('commerce', gateway)
  try {
    const error = await client.fetchQuery(query).catch((caught: unknown) => caught)
    expect(isCancelledError(error)).toBe(true)
    expect(continuation?.signal.aborted).toBe(true)
    expect(client.getQueryData(query.queryKey)).toBeUndefined()
  } finally { client.clear() }
})
