import { expect, test } from 'bun:test'
import type { ContractFailureReport } from './boundary'
import { createLifecycleApi, type LifecyclePlan, type LifecycleResult } from './lifecycle'
import { createTestGateway } from './testing/gateway'

const projectId = 'pj-team'
const project = `/api/v1/projects/${projectId}`
const executions = `${project}/application-lifecycle/executions`
const id = `alc-${'a'.repeat(52)}`
const otherId = `alc-${'b'.repeat(52)}`
const applicationId = 'app-c481714cdf92aa99'
const stackId = 'stack-booking'
const sourceRepositoryId = 'source-booking'
const plan = {
  source: {
    template: { repository: 'appthrust/template-nextjs', ref: 'main' },
    destination: { repositoryName: 'booking', visibility: 'private' },
    destinationRevision: 'revision-1', build: { mode: 'observed-image', ref: 'main' },
  },
  stack: {
    templateId: 'nextjs-postgres', definitionRef: { name: 'web-postgres', version: 'v1' },
    application: { name: 'booking' }, branch: { id: 'production', role: 'production', createIfMissing: true },
    source: { kind: 'application-source-repository' }, web: { componentName: 'web' },
    database: { componentName: 'db' }, connection: { connectionName: 'db' },
    publish: { enabled: true, customDomain: 'team.example', hostnamePattern: 'wildcard', subdomain: 'booking', access: { mode: 'Authenticated' } },
  },
  authorizer: 'builder-console',
} as const satisfies LifecyclePlan
const conditions = {
  templateId: 'nextjs-postgres', templateRef: 'main', repositoryNamespace: 'acme', repositoryName: 'booking',
  destinationRevision: 'revision-1', branchId: 'production', hostname: 'booking.team.example',
  database: 'postgresql', access: 'Authenticated', authorizer: 'builder-console',
} as const
const validation = { fingerprint: 'plan-digest', conditions }
const execution = { plan, fingerprint: validation.fingerprint, clientRequestId: 'request-1' }
const operation = {
  id, type: 'applicationLifecycle.create', state: 'succeeded', writeChannel: 'W',
  resource: { kind: 'ApplicationLifecycleExecution', projectId, id, applicationId },
  createdAt: '2026-12-12T12:34:56.123456789Z', updatedAt: '2026-12-12T12:35:00Z',
  links: { self: `${executions}/${id}` },
} satisfies LifecycleResult['operation']
const ready = { operation, stage: 'ready', applicationId, sourceRepositoryId, stackId } satisfies LifecycleResult
const retirement = { fingerprint: 'retirement-digest', remove: [`ApplicationStack/${stackId}`], retain: ['Repository/booking'], blockers: [] }
const confirmation = { stackId, detachOnly: true, fingerprint: retirement.fingerprint }
const detached = {
  applicationId, stackId, retirement, stage: 'deleted',
  operation: {
    ...operation, type: 'applicationLifecycle.detach', id: otherId,
    resource: { ...operation.resource, id: otherId }, links: { self: `${executions}/${otherId}` },
  },
} satisfies LifecycleResult

// Exercise the real OpenAPILink, including header serialization, status observation and the response reader.
function transport(...responses: Response[]) {
  const requests: { method: string; url: string; key: string | null; body: unknown }[] = []
  const reports: ContractFailureReport[] = []
  const api = createLifecycleApi(createTestGateway({
    platformFetch: async (request) => {
      const body = await request.text()
      requests.push({ method: request.method, url: request.url, key: request.headers.get('Idempotency-Key'), body: body ? JSON.parse(body) : undefined })
      const response = responses.shift()
      if (!response) throw new Error('Unexpected lifecycle request')
      return response
    },
    reportFailure: (report) => reports.push(report),
  }))
  return { api, requests, reports }
}

const accepted = (body: unknown) => Response.json(body, { status: 202 })
const post = (path: string, key: string | null, body?: unknown) => ({ method: 'POST', url: `http://console.test${path}`, key, body })

test('validate, execute, read and resume preserve the plan, caller key, exact receipt IDs and nanosecond timestamps', async () => {
  const waiting = { operation: { ...operation, state: 'running' }, stage: 'source', applicationId, sourceRepositoryId } satisfies LifecycleResult
  const replay = { ...waiting, operation: { ...waiting.operation, replayed: true } } satisfies LifecycleResult
  const { api, requests } = transport(Response.json(validation), accepted(waiting), accepted(replay), Response.json(waiting), accepted(ready))
  expect(await api.validate(projectId, plan)).toEqual(validation)
  expect(await api.execute(projectId, execution, 'start-1')).toEqual(waiting)
  expect(await api.execute(projectId, execution, 'start-1')).toEqual(replay)
  expect(await api.read(projectId, id)).toEqual(waiting)
  expect(await api.resume(projectId, id, 'resume-1')).toEqual(ready)
  expect(requests).toEqual([
    post(`${project}/application-lifecycle/validations`, null, plan),
    post(executions, 'start-1', execution), post(executions, 'start-1', execution),
    { method: 'GET', url: `http://console.test${executions}/${id}`, key: null, body: undefined },
    post(`${executions}/${id}/resume`, 'resume-1'),
  ])
})

test('cancellation never resubmits creation input and distinguishes a blocked operation from cancellation', async () => {
  const blocked = { stage: 'blocked', applicationId, operation: { ...operation, state: 'failed' } } satisfies LifecycleResult
  const cancelled = { stage: 'cancelled', applicationId, operation: { ...operation, state: 'canceled' } } satisfies LifecycleResult
  const { api, requests } = transport(Response.json(blocked), accepted(cancelled))
  expect(await api.read(projectId, id)).toEqual(blocked)
  expect(await api.cancel(projectId, id, 'cancel-1')).toEqual(cancelled)
  expect(requests[1]).toEqual(post(`${executions}/${id}/cancel`, 'cancel-1'))
})

test('retirement binds the preview, detach decision and exact key; the receipt remains readable after deletion', async () => {
  const input = { stackId, detachOnly: true }
  const deleting = { ...detached, stage: 'deleting', operation: { ...detached.operation, state: 'running' } } satisfies LifecycleResult
  const { api, requests } = transport(Response.json(retirement), accepted(deleting), accepted(detached), Response.json(detached))
  expect(await api.planRetirement(projectId, applicationId, input)).toEqual(retirement)
  expect(await api.retire(projectId, applicationId, confirmation, 'detach-1')).toEqual(deleting)
  expect(await api.retire(projectId, applicationId, confirmation, 'detach-1')).toEqual(detached)
  expect(await api.read(projectId, otherId)).toEqual(detached)
  const application = `${project}/applications/${applicationId}`
  expect(requests).toEqual([
    post(`${application}/retirement-plans`, null, input),
    post(`${application}/retirements`, 'detach-1', confirmation), post(`${application}/retirements`, 'detach-1', confirmation),
    { method: 'GET', url: `http://console.test${executions}/${otherId}`, key: null, body: undefined },
  ])
})

test('retained storage is not a restore guarantee or a writable part of the confirmation', async () => {
  const database = {
    componentId: 'inventory-db', protection: 'retainedTenant', custodian: 'project',
    retentionSeconds: 604800, restore: 'unavailable', costEstimate: 'unknown', reason: 'recoveryUnsupported',
  } as const
  const preview = { ...retirement, databases: [database] }
  const { api, requests } = transport(Response.json(preview), Response.json({
    ...preview, databases: [{ ...database, vaultSnapshotID: 'private' }],
  }))
  expect(await api.planRetirement(projectId, applicationId, { stackId })).toEqual(preview)
  await expect(api.planRetirement(projectId, applicationId, { stackId })).rejects.toMatchObject({ code: 'response_contract_invalid' })
  const forged = { ...confirmation, databases: [database] }
  await expect(api.retire(projectId, applicationId, forged, 'retire-1')).rejects.toThrow('Invalid application lifecycle request')
  expect(requests.map(r => r.url)).toEqual(Array(2).fill(`http://console.test${project}/applications/${applicationId}/retirement-plans`))
})

test('an omitted detach flag confirms full retirement only, and the saved plan survives post-delete readback', async () => {
  const request = { stackId, fingerprint: retirement.fingerprint }
  const deleted = { ...detached, operation: { ...detached.operation, type: 'applicationLifecycle.retire' } } satisfies LifecycleResult
  const { api, requests } = transport(accepted(deleted), Response.json(deleted))
  const result = await api.retire(projectId, applicationId, request, 'retire-1')
  expect(result).toEqual(deleted)
  expect(requests[0]).toEqual(post(`${project}/applications/${applicationId}/retirements`, 'retire-1', request))
  expect(await api.read(projectId, result.operation.id)).toEqual(deleted)
})

test('invalid keys, borrowed identities, credentials and non-private plans never reach the transport', async () => {
  const { api, requests } = transport()
  const invalid = 'Invalid application lifecycle request'
  await expect(api.read(projectId, '../other')).rejects.toThrow(invalid)
  await expect(api.execute(projectId, execution, '')).rejects.toThrow(invalid)
  await expect(api.resume(projectId, id, '   ')).rejects.toThrow(invalid)
  await expect(api.cancel(projectId, id, 'key\nother')).rejects.toThrow(invalid)
  await expect(api.retire(projectId, applicationId, confirmation, ' padded ')).rejects.toThrow(invalid)
  await expect(api.execute(projectId, { ...execution, fingerprint: '' }, 'k')).rejects.toThrow(invalid)
  await expect(api.execute(projectId, { ...execution, ...validation }, 'k')).rejects.toThrow(invalid)
  await expect(api.retire(projectId, applicationId, { ...confirmation, ...validation }, 'k')).rejects.toThrow(invalid)
  await expect(api.execute(projectId, { ...execution, clientRequestId: 'x'.repeat(129) }, 'k')).rejects.toThrow(invalid)
  await expect(api.validate(projectId, { ...plan, source: { ...plan.source, destination: { ...plan.source.destination, visibility: 'public' } } })).rejects.toThrow(invalid)
  const borrowed = { ...plan, stack: { ...plan.stack, source: { ...plan.stack.source, sourceRepositoryId } } }
  const credential = { ...plan, stack: { ...plan.stack, database: { ...plan.stack.database, backupS3CredentialId: 'private-reference' } } }
  for (const input of [borrowed, credential]) await expect(api.execute(projectId, { ...execution, plan: input }, 'k')).rejects.toThrow(invalid)
  expect(requests).toEqual([])
})

test('unreadable success, wrong status and malformed receipts stay typed, unconfirmed writes with redacted reports', async () => {
  const secret = 'sensitive-upstream-content'
  const responses = [
    new Response(`{"id":"${secret}"`, { status: 202, headers: { 'Content-Type': 'application/json' } }),
    Response.json(ready), accepted({ ...ready, stage: secret }), accepted({ ...ready, stage: undefined }),
    accepted({ ...ready, operation: { ...operation, state: secret } }), accepted({ ...ready, stackId: undefined }),
    accepted({ ...ready, operation: { ...operation, state: 'running' } }), accepted({ ...ready, operation: { ...operation, createdAt: 'yesterday' } }),
    accepted({ ...ready, operation: { ...operation, updatedAt: 0 } }),
  ]
  const { api, reports } = transport(...responses)
  for (let i = 0; i < responses.length; i++) {
    await expect(api.execute(projectId, execution, 'start-1')).rejects.toMatchObject({ code: 'response_contract_invalid', outcome: 'write_unconfirmed' })
  }
  expect(reports).toHaveLength(responses.length)
  expect(reports[0]?.issues).toEqual([{ path: '/', code: 'invalid_json' }])
  expect(reports[1]?.issues).toEqual([{ path: '/', code: 'unexpected_status' }])
  expect(JSON.stringify(reports)).not.toContain(secret)
  expect(JSON.stringify(reports)).not.toContain(id)
})

test('a valid receipt for another operation, project or target cannot confirm this request', async () => {
  const foreign = {
    ...ready, operation: { ...operation, resource: { ...operation.resource, projectId: 'pj-other' }, links: { self: operation.links.self.replace(projectId, 'pj-other') } },
  }
  const { api } = transport(
    Response.json(ready), Response.json(foreign), Response.json({ ...ready, applicationId: 'wrong-app' }),
    Response.json({ ...ready, operation: { ...operation, resource: { ...operation.resource, id: otherId } } }),
    Response.json({ ...ready, operation: { ...operation, links: detached.operation.links } }),
    accepted(ready), accepted(detached), accepted(detached), accepted(detached), accepted(detached), accepted(detached),
  )
  for (const expected of [otherId, id, id, id, id]) {
    await expect(api.read(projectId, expected)).rejects.toMatchObject({ outcome: 'read_failed' })
  }
  const unconfirmed = { outcome: 'write_unconfirmed' }
  await expect(api.resume(projectId, otherId, 'k')).rejects.toMatchObject(unconfirmed)
  await expect(api.cancel(projectId, otherId, 'k')).rejects.toMatchObject(unconfirmed)
  await expect(api.retire(projectId, 'wrong-app', confirmation, 'k')).rejects.toMatchObject(unconfirmed)
  for (const change of [{ fingerprint: 'changed' }, { stackId: 'wrong-stack' }, { detachOnly: false }]) {
    await expect(api.retire(projectId, applicationId, { ...confirmation, ...change }, 'k')).rejects.toMatchObject(unconfirmed)
  }
})

test('approval requires the exact private catalog conditions for this plan, with no internal or Console policy fields', async () => {
  const invalid = [
    { fingerprint: validation.fingerprint },
    { ...validation, fingerprint: ' ' },
    ...[
      { templateId: 'other' }, { templateRef: 'other' }, { repositoryNamespace: ' ' }, { repositoryName: 'other' },
      { destinationRevision: 'revision-2' }, { branchId: 'preview' }, { hostname: 'booking.other.example' },
      { database: 'mysql' }, { access: 'Public' }, { authorizer: 'other' }, { connectionId: 'internal' }, { requireDepartment: false },
    ].map((patch) => ({ ...validation, conditions: { ...conditions, ...patch } })),
  ]
  const { api } = transport(...invalid.map((reply) => Response.json(reply)))
  for (const _ of invalid) await expect(api.validate(projectId, plan)).rejects.toMatchObject({ code: 'response_contract_invalid' })
})

test('missing retirement preview evidence cannot be used as confirmation', async () => {
  const { api } = transport(Response.json({ ...retirement, blockers: null }), Response.json({ ...retirement, retain: undefined }))
  for (let i = 0; i < 2; i++) await expect(api.planRetirement(projectId, applicationId, { stackId })).rejects.toMatchObject({ code: 'response_contract_invalid' })
})
