import { afterEach, beforeEach, expect, test } from 'bun:test'
import { lifecycleResult, lifecycleValidation, retirementPlan } from '../api/contracts/platform/lifecycle-router'
import { consoleRoutes } from './mock-console'
import { platformRoutes } from './mock-platform'

const project = '/api/v1/projects/commerce'
const control = '/api/v1/__mock'
const lifecycle = `${project}/application-lifecycle`
const executions = `${lifecycle}/executions`
const name = 'inventory'
const app = `${project}/applications/${name}`
const source = `${project}/application-source-repositories/${name}-src`
const stack = `${project}/application-stacks/${name}`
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
  return { status: response.status, body: await response.json() }
}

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

async function approved() {
  const validation = await call(`${lifecycle}/validations`, plan)
  expect(validation.status).toBe(200)
  const { fingerprint, conditions } = lifecycleValidation.parse(validation.body)
  expect(conditions).toEqual({
    templateId: 'biz-inventory-postgres', templateRef: 'main', repositoryNamespace: 'acme', repositoryName: name,
    destinationRevision: 'rd-ghcr-1', branchId: 'production', hostname: 'inventory.commerce.appthrust.test',
    database: 'postgresql', access: 'Authenticated', authorizer: 'builder-console',
  })
  return { plan, clientRequestId: 'submission', fingerprint }
}

async function create() {
  const response = await call(executions, await approved(), 'create')
  expect(response.status).toBe(202)
  return lifecycleResult.parse(response.body)
}

async function applicationIds() {
  return (await call(`${project}/applications`)).body.data.map((item: { id: string }) => item.id)
}

test('a lost create response replays one private launch; a different request cannot take its key', async () => {
  const input = await approved()
  await call(`${control}/lifecycle`, { dropAnswer: 'execute' })
  expect((await call(executions, input, 'create')).status).toBe(502)
  const replay = lifecycleResult.parse((await call(executions, input, 'create')).body)
  expect(replay).toMatchObject({ stage: 'ready', applicationId: name, stackId: name, sourceRepositoryId: `${name}-src`, operation: { replayed: true } })
  expect(replay.operation.id).toMatch(/^alc-[a-z2-7]{52}$/)
  expect(await call(executions, { ...input, clientRequestId: 'other' }, 'create')).toMatchObject({ status: 409, body: { error: { code: 'idempotency_conflict' } } })
  expect((await call(`${lifecycle}/validations`, plan)).status).toBe(409)
  expect((await call(stack)).body).toMatchObject({ applicationId: name, sourceRepositoryRefName: `${name}-src` })
  expect((await call(source)).body).toMatchObject({ template: plan.source.template, image: { imagePath: `ghcr.io/acme/${name}` } })
  for (let step = 0; step < 3; step++) {
    await call(`${control}/advance`, {})
    const access = await call(`${project}/publishes/${name}-web/access`)
    expect(access.body).toMatchObject({ mode: 'Authenticated', authorization: { external: { appInstallation: 'builder-console' } } })
  }
  expect((await applicationIds()).filter((id: string) => id === name)).toEqual([name])
  expect((await call(`${replay.operation.links.self}/cancel`, {}, 'too-late')).body.stage).toBe('ready')
  expect((await call(stack)).status).toBe(200)
})

test('source waits for explicit re-entry with fresh grants; receipts are requester-only even for project admins', async () => {
  await call(`${control}/lifecycle`, { holdAt: 'source', times: 2 })
  const pending = await create()
  expect(pending.stage).toBe('source')
  const path = pending.operation.links.self
  expect(await applicationIds()).toContain(name)
  const registration = await call(source)
  expect(registration.status).toBe(200)
  await call(`${control}/advance`, {})
  for (let i = 0; i < 3; i++) expect((await call(path)).body).toEqual(pending)
  expect((await call(stack)).status).toBe(404)
  await call('/api/console/__mock/caller', { personId: 'p-kobayashi', role: 'Admin' })
  expect((await call(path)).status).toBe(404)
  expect((await call(`${path}/resume`, {}, 'resume')).status).toBe(404)
  await call('/api/console/__mock/role', { role: 'Admin' })
  await call('/api/console/__mock/not-member', { notMember: true })
  expect((await call(path)).status).toBe(403)
  await call('/api/console/__mock/not-member', { notMember: false })
  await call(`${control}/role`, { role: 'Viewer' })
  expect((await call(`${path}/resume`, {}, 'resume')).status).toBe(403)
  await call(`${control}/role`, { role: 'Editor' })
  expect((await call(`${path}/resume`, { plan }, 'resume')).status).toBe(400)
  expect((await call(`${path}/resume`, {})).status).toBe(400)
  expect((await call(`${path}/resume`, {}, 'resume')).body.stage).toBe('source')
  expect(lifecycleResult.parse((await call(`${path}/resume`, undefined, 'next', 'POST')).body).stage).toBe('ready')
  expect(await call(source)).toEqual(registration)
  expect((await call(stack)).status).toBe(200)
})

test('a stack conflict retries the same registration, including at the DNS label limit', async () => {
  const longName = 'a'.repeat(63)
  const longPlan = {
    ...plan,
    source: { ...plan.source, destination: { ...plan.source.destination, repositoryName: longName } },
    stack: { ...plan.stack, application: { name: longName }, publish: { ...plan.stack.publish, subdomain: longName } },
  }
  const { fingerprint } = (await call(`${lifecycle}/validations`, longPlan)).body
  const input = { plan: longPlan, clientRequestId: 'long-name', fingerprint }
  await call(`${control}/stack-conflict`, { reason: 'delivery_pending' })
  expect(await call(executions, input, 'create')).toMatchObject({ status: 409, body: { error: { details: { reason: 'delivery_pending' } } } })
  const sources = await call(`${project}/application-source-repositories`)
  const retry = lifecycleResult.parse((await call(executions, input, 'create')).body)
  expect(retry).toMatchObject({ stage: 'ready', applicationId: longName, stackId: longName })
  expect(await call(`${project}/application-source-repositories`)).toEqual(sources)
  const registered = await call(`${project}/application-source-repositories/${retry.sourceRepositoryId}`)
  expect(registered.body.destination.repositoryName).toBe(longName)
})

test('catalog validation and stale approvals fail before creating a root or registration', async () => {
  const input = await approved()
  const before = await applicationIds()
  for (const invalid of [
    { ...plan, authorizer: 'other' },
    { ...plan, source: { ...plan.source, sourceConnectionId: 'other' } },
    { ...plan, stack: { ...plan.stack, templateId: 'nextjs-postgres' } },
    { ...plan, stack: { ...plan.stack, publish: { ...plan.stack.publish, access: { mode: 'Public' } } } },
  ]) expect((await call(`${lifecycle}/validations`, invalid)).status).toBe(400)
  expect((await call(executions, input)).status).toBe(400)
  expect((await call(executions, { ...input, fingerprint: 'stale' }, 'stale')).status).toBe(409)
  await call(`${control}/access-forbidden`, { forbidden: true })
  expect((await call(executions, input, 'denied')).status).toBe(403)
  await call(`${control}/access-forbidden`, { forbidden: false })
  await call(`${control}/repository-destination`, { state: 'builtin' })
  expect(await call(executions, input, 'moved')).toMatchObject({ status: 409, body: { error: { details: { reason: 'DestinationChanged' } } } })
  expect(await applicationIds()).toEqual(before)
  expect((await call(source)).status).toBe(404)
  expect((await call(stack)).status).toBe(404)
})

test('cancelling a partial launch only removes its own graph, retaining external code; reset clears receipts and faults', async () => {
  const before = await applicationIds()
  await call(`${control}/lifecycle`, { holdAt: 'access', times: 3 })
  const pending = await create()
  expect(pending.stage).toBe('access')
  const path = pending.operation.links.self
  expect((await call(stack)).status).toBe(200)
  await call(`${control}/advance`, {})
  expect((await call(`${project}/publishes`, {
    applicationId: name, branchId: 'production', componentId: `${name}-web`, destination: { type: 'gateway' }, ...plan.stack.publish,
  })).status).toBe(409)
  expect((await call(`${project}/publishes/${name}-web/access`)).status).toBe(404)
  expect(lifecycleResult.parse((await call(`${path}/cancel`, {}, 'cancel')).body).stage).toBe('cancelled')
  expect((await call(`${path}/resume`, {}, 'resume')).body.stage).toBe('cancelled')
  expect(await applicationIds()).toEqual(before)
  expect((await call(stack)).status).toBe(404)
  expect((await call(source)).status).toBe(404)
  expect((await call(`${lifecycle}/validations`, plan)).status).toBe(409)
  await call(`${control}/reset`, {})
  expect((await call(path)).status).toBe(404)
  expect((await create()).stage).toBe('ready')
})

test('retirement binds the observed graph and policy, waits for a write, then leaves only retained data and a receipt', async () => {
  const before = await applicationIds()
  await create()
  const target = { stackId: name }
  const preview = `${app}/retirement-plans`
  const retire = `${app}/retirements`
  await call('/api/console/__mock/caller', { personId: 'p-kobayashi', role: 'Editor' })
  expect((await call(preview, target)).status).toBe(403)
  await call('/api/console/__mock/role', { role: 'Admin' })
  await call(`${control}/lifecycle`, { retireBlocker: 'A workspace is still using the application.' })
  const blocked = retirementPlan.parse((await call(preview, target)).body)
  expect(blocked.blockers).toContain('A workspace is still using the application.')
  expect((await call(retire, { ...target, fingerprint: blocked.fingerprint }, 'blocked')).status).toBe(412)
  await call(`${control}/lifecycle`, { unverifiedWithBackupPolicy: true })
  const scheduled = retirementPlan.parse((await call(preview, target)).body)
  expect(scheduled.retain).toContain(`ComponentBackupPolicy/${name}-db`)
  expect(scheduled.retain.some((entry) => entry.startsWith('Database/'))).toBe(false)
  expect((await call(retire, { ...target, fingerprint: scheduled.fingerprint }, 'scheduled')).status).toBe(412)
  expect((await call(stack)).status).toBe(200)
  await call(`${control}/lifecycle`, {})
  const stale = retirementPlan.parse((await call(preview, target)).body)
  await call(`${control}/lifecycle`, { holdRetire: true, retainDays: 14 })
  expect((await call(retire, { ...target, fingerprint: stale.fingerprint }, 'stale')).status).toBe(409)
  const inventory = retirementPlan.parse((await call(preview, target)).body)
  expect(inventory.retain).toContain(`External code for ${name}-src`)
  expect(inventory.remove).toContain(`ApplicationSourceRepository/${name}-src`)
  const confirmation = { ...target, fingerprint: inventory.fingerprint }
  const pending = lifecycleResult.parse((await call(retire, confirmation, 'retire')).body)
  expect(pending.stage).toBe('deleting')
  expect((await call(pending.operation.links.self)).body).toEqual(pending)
  expect((await call(stack)).status).toBe(200)
  expect((await call(retire, { ...confirmation, stackId: 'keihi' }, 'retire')).status).toBe(409)
  await call(`${control}/lifecycle`, { dropAnswer: 'retire', retainDays: 14 })
  expect((await call(retire, confirmation, 'retire')).status).toBe(502)
  const completed = lifecycleResult.parse((await call(pending.operation.links.self)).body)
  expect(completed).toMatchObject({ stage: 'deleted', retirement: inventory, operation: { id: pending.operation.id } })
  expect((await call(retire, confirmation, 'retire')).body.stage).toBe('deleted')
  expect(await applicationIds()).toEqual(before)
  expect((await call(stack)).status).toBe(404)
  expect((await call(source)).status).toBe(404)
  expect((await call(`${project}/application-source-repositories/validate`, plan.source)).status).toBe(409)
  expect((await call(`${project}/application-source-repositories/keihi-src`)).status).toBe(200)
})

test('a retirement called off before it commits removes nothing, replays its stop under the same key, and lets a new key retire', async () => {
  await create()
  const target = { stackId: name }
  const retire = `${app}/retirements`
  const inventory = retirementPlan.parse((await call(`${app}/retirement-plans`, target)).body)
  const confirmation = { ...target, fingerprint: inventory.fingerprint }
  await call(`${control}/lifecycle`, { abortRetire: true })
  const stopped = await call(retire, confirmation, 'first')
  expect(stopped.status).toBe(202)
  expect(lifecycleResult.parse(stopped.body)).toMatchObject({ stage: 'blocked', operation: { state: 'failed', reason: 'retirement_aborted' } })
  expect((await call(stack)).status).toBe(200)
  // The same key never succeeds: it replays the stop, even with no fault armed.
  const replay = lifecycleResult.parse((await call(retire, confirmation, 'first')).body)
  expect(replay).toMatchObject({ stage: 'blocked', operation: { id: stopped.body.operation.id, reason: 'retirement_aborted', replayed: true } })
  expect((await call(stack)).status).toBe(200)
  const fresh = retirementPlan.parse((await call(`${app}/retirement-plans`, target)).body)
  const done = lifecycleResult.parse((await call(retire, { ...target, fingerprint: fresh.fingerprint }, 'second')).body)
  expect(done.stage).toBe('deleted')
  expect(done.operation.id).not.toBe(replay.operation.id)
  expect((await call(stack)).status).toBe(404)
})

test('detach leaves the Application and dedicated source in place, never converting the request into retirement', async () => {
  await create()
  const target = { stackId: name, detachOnly: true }
  const inventory = retirementPlan.parse((await call(`${app}/retirement-plans`, target)).body)
  expect(inventory.retain).toContain(`Application/${name}`)
  expect(inventory.retain).toContain(`ApplicationSourceRepository/${name}-src`)
  const result = lifecycleResult.parse((await call(`${app}/retirements`, { ...target, fingerprint: inventory.fingerprint }, 'detach')).body)
  expect(result).toMatchObject({ stage: 'deleted', operation: { type: 'applicationLifecycle.detach' } })
  expect(await applicationIds()).toContain(name)
  expect((await call(stack)).status).toBe(404)
  expect((await call(source)).status).toBe(200)
})
