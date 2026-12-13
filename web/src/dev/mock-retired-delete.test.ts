// The Console record of a lifecycle app goes only with Platform's receipt, as on the server: a bound app with the
// caller's own finished retirement (`?retirementOperationId=`), an unbound creation once it was cancelled. Ordinary
// apps delete as before, and never take a retirement id.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { lifecycleResult, retirementPlan } from '../api/contracts/platform/lifecycle-router'
import { removeAppContract, type RetiredAppInput } from '../api/contracts/console/operations'
import { consoleRoutes } from './mock-console'
import { platformRoutes } from './mock-platform'

const project = '/api/v1/projects/commerce'
const control = '/api/v1/__mock'
const lifecycle = `${project}/application-lifecycle`
const name = 'inventory'
const plan = {
  authorizer: 'builder-console',
  source: {
    template: { repository: 'appthrust/template-biz-inventory', ref: 'main' },
    destination: { repositoryName: name, visibility: 'private' }, destinationRevision: 'rd-ghcr-1',
    build: { mode: 'observed-image', ref: 'main' },
  },
  stack: {
    templateId: 'biz-inventory-postgres', definitionRef: { name: 'web-postgres', version: 'v1' },
    application: { name }, branch: { id: 'production', role: 'production', createIfMissing: true },
    source: { kind: 'application-source-repository' }, web: { componentName: 'web' }, database: { componentName: 'db' },
    connection: { connectionName: 'database' },
    publish: { enabled: true, customDomain: 'commerce.appthrust.test', hostnamePattern: 'wildcard', subdomain: name },
  },
}

async function call(path: string, body?: unknown, key?: string, method = body === undefined ? 'GET' : 'POST') {
  const url = new URL(path, 'http://mock.test')
  const request = new Request(url, {
    method, headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const response = await platformRoutes(request, url) ?? await consoleRoutes(request, url)
  if (!response) throw new Error(`unhandled ${method} ${path}`)
  return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
}
const remove = (input: string | RetiredAppInput) => call(removeAppContract.request(input).path, undefined, undefined, 'DELETE')

async function reset() {
  await call(`${control}/reset`, {})
  await call('/api/console/__mock/reset', {})
}
beforeEach(async () => {
  await reset()
  await call('/api/console/__mock/role', { role: 'Admin' })
  await call(`${control}/role`, { role: 'Editor' })
})
afterEach(reset)

/** A lifecycle creation and the Console draft that records it; bound to the Application when asked. */
async function lifecycleApp({ bind }: { bind: boolean }) {
  const validation = await call(`${lifecycle}/validations`, plan)
  const created = lifecycleResult.parse((await call(`${lifecycle}/executions`, { plan, clientRequestId: 'c', fingerprint: validation.body.fingerprint }, 'create')).body)
  const draft = await call('/api/console/apps', { displayName: '在庫管理', groupId: 'g-team-a', slug: name })
  expect(draft.status).toBe(201)
  const id: string = draft.body.id
  expect((await call(`/api/console/apps/${id}`, { lifecycleOperationId: created.operation.id }, undefined, 'PATCH')).status).toBe(200)
  if (bind) expect((await call(`/api/console/apps/${id}/bind`, { stackId: name, appName: name, applicationId: name })).status).toBe(200)
  return { id, creation: created.operation.id }
}

test('the record request cites a retirement only when given one; ordinary removal is unchanged', () => {
  expect(removeAppContract.request('a-keihi')).toEqual({ method: 'DELETE', path: '/api/console/apps/a-keihi' })
  expect(removeAppContract.request({ appId: 'a b', retirementOperationId: 'alc-x' })).toEqual({ method: 'DELETE', path: '/api/console/apps/a%20b?retirementOperationId=alc-x' })
})

test('a bound app goes only with the caller\'s own finished retirement of its Application', async () => {
  const app = await lifecycleApp({ bind: true })
  expect((await remove(app.id)).status).toBe(409)
  expect((await remove({ appId: app.id, retirementOperationId: app.creation })).status).toBe(409)
  expect((await call(`/api/console/apps/${app.id}?retirementOperationId=Not_An_Id`, undefined, undefined, 'DELETE')).status).toBe(400)
  expect((await call(`/api/console/apps/${app.id}?retirementOperationId=a&retirementOperationId=b`, undefined, undefined, 'DELETE')).status).toBe(400)

  const preview = retirementPlan.parse((await call(`${project}/applications/${name}/retirement-plans`, { stackId: name })).body)
  await call(`${control}/lifecycle`, { holdRetire: true })
  const accepted = lifecycleResult.parse((await call(`${project}/applications/${name}/retirements`, { stackId: name, fingerprint: preview.fingerprint }, 'retire')).body)
  expect(accepted.stage).toBe('deleting')
  // Accepted is not deleted: the record stays.
  expect((await remove({ appId: app.id, retirementOperationId: accepted.operation.id })).status).toBe(409)
  const deleted = lifecycleResult.parse((await call(`${project}/applications/${name}/retirements`, { stackId: name, fingerprint: preview.fingerprint }, 'retire')).body)
  expect(deleted.stage).toBe('deleted')

  // Another person cannot cite it.
  await call('/api/console/__mock/caller', { personId: 'p-tanaka', role: 'Admin' })
  expect((await remove({ appId: app.id, retirementOperationId: deleted.operation.id })).status).not.toBe(204)
  await call('/api/console/__mock/role', { role: 'Admin' })
  expect((await remove({ appId: app.id, retirementOperationId: deleted.operation.id })).status).toBe(204)
  expect((await call(`/api/console/apps/${app.id}`)).status).toBe(404)
})

test('an unbound creation goes only once cancelled, and never with a retirement id', async () => {
  await call(`${control}/lifecycle`, { holdAt: 'access', times: 3 })
  const app = await lifecycleApp({ bind: false })
  expect((await remove({ appId: app.id, retirementOperationId: app.creation })).status).toBe(400)
  expect((await remove(app.id)).status).toBe(409)
  expect(lifecycleResult.parse((await call(`${lifecycle}/executions/${app.creation}/cancel`, {}, 'cancel')).body).stage).toBe('cancelled')
  expect((await remove(app.id)).status).toBe(204)
})

test('an ordinary app deletes as before and refuses a retirement id', async () => {
  expect((await remove({ appId: 'a-keihi', retirementOperationId: 'alc-x' })).status).toBe(400)
  expect((await remove('a-keihi')).status).toBe(204)
})
