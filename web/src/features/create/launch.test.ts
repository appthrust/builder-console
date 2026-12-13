// The 自分だけ ひな形 launch over the real create and lifecycle calls, gateway and contracts; only the network is in
// memory. Every answer is a wire literal as the Console and Platform send it, read by its production reader.
import { describe, expect, test } from 'bun:test'
import { createCreateApi } from '../../api/create'
import { createLifecycleApi } from '../../api/lifecycle'
import { appOf, appWireDefaults, definitionOf, resolvedDestinationOf, templateOf } from '../../api/testing/catalog-domain'
import { createTestGateway } from '../../api/testing/gateway'
import { resolveCreateCatalog } from '../../model/create'
import { hasCreatedAppAccess } from './access'
import { text } from './copy'
import { cancelLaunch, choosableDrafts, chooseDraft, readLaunch, submitLaunch, type LaunchDeps } from './launch'
import { submitCreate, usesLifecycle, type CreateFailed, type CreateProgress, type CreateRequest } from './submit'
import { sessionExpiryStore } from '../../api/session-expiry'
import { initialValues } from './form'
import { readCreateSession, saveCreateSession } from './persistence'

/** One field of a JSON body the fake server received. */
const field = (body: unknown, key: string): unknown => body && typeof body === 'object' ? Reflect.get(body, key) : undefined

const OP = `alc-${'a'.repeat(52)}`
const NAME = 'inventory'
const template = templateOf({
  id: 'biz-inventory-postgres', displayName: '在庫管理', category: 'business', generatedKind: 'ApplicationStack', sourceKinds: ['github-template'],
  components: [{ id: 'web', displayName: 'Web', kind: 'web' }, { id: 'postgres', displayName: 'PostgreSQL', kind: 'database' }],
  githubTemplate: { repository: 'appthrust/template-biz-inventory', repositoryUrl: 'https://github.com/appthrust/template-biz-inventory', branch: 'main' },
  availability: { available: true, sources: [{ kind: 'github-template', available: true }] },
})
const definition = definitionOf({
  id: 'web-postgres', title: 'Web + PostgreSQL', category: 'application',
  components: [{ id: 'web', definitionRef: { name: 'web-service' } }, { id: 'database', definitionRef: { name: 'postgresql' } }],
})

const person = { id: 'p1', subject: 's', pending: false, email: 'a@example.test', displayName: '山田', avatarVersion: null }
const me = {
  person, projectId: 'pj', requireDepartment: false, isConsoleAdmin: false, canCreateApps: true, effectiveGroupIds: ['g1'], managedGroupIds: [],
  directoryPublicURL: 'https://directory.example.test', migration: { pending: false, people: 0, groups: 0, memberships: 0 }, view: 'maker',
}
const departmentRequired = () => json({ ...me, requireDepartment: true })
const conditions = {
  templateId: 'biz-inventory-postgres', templateRef: 'main', repositoryNamespace: 'acme', repositoryName: NAME,
  destinationRevision: 'rd-ghcr-1', branchId: 'production', hostname: 'inventory.pj.appthrust.test',
  database: 'postgresql', access: 'Authenticated', authorizer: 'builder-console',
}
/** A console app without a group, as the Console answers it. */
const wireDraft = {
  id: 'a-0000abcd', slug: NAME, path: '-/personal/a-0000abcd', displayName: '在庫管理', description: '', icon: '', tags: [], guide: '', capabilities: [],
  screenshots: [], owners: [person], stackId: null, appName: null, share: { scope: 'private', groupIds: [], extraPersonIds: [] }, createdBy: person,
  createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', ...appWireDefaults,
}
const request: CreateRequest = {
  projectId: 'pj', path: { kind: 'template' }, displayName: '在庫管理', description: '', tags: [], groupId: '', urlName: NAME,
  share: { scope: 'private', groupIds: [], extraPersonIds: [] },
}
/** The same ひな形 for a group, shared with it. */
const groupShare = { scope: 'group', groupIds: ['g1'], extraPersonIds: [] }
const groupDraft = { ...wireDraft, id: 'a-group001', path: 'sales/east/inventory', group: { id: 'g1', path: 'sales/east', name: '営業1課' }, managementGroupId: 'g1', share: groupShare }
const groupRequest: CreateRequest = { ...request, groupId: 'g1', share: { scope: 'group', groupIds: ['g1'], extraPersonIds: [] } }

type Stage = 'pending' | 'application' | 'source' | 'stack' | 'access' | 'ready' | 'blocked' | 'cancelling' | 'cancelled'
const STATE: Record<Stage, string> = {
  pending: 'pending', application: 'running', source: 'running', stack: 'running', access: 'running', ready: 'succeeded',
  blocked: 'failed', cancelling: 'running', cancelled: 'canceled',
}
const ORDER: Stage[] = ['pending', 'application', 'source', 'stack', 'access', 'ready']
/** A create operation's answer at `stage`, naming what it has made so far (ids equal the application name). */
function result(stage: Stage) {
  const at = ORDER.indexOf(stage)
  const applicationId = stage === 'pending' ? undefined : NAME
  return {
    operation: {
      id: OP, type: 'applicationLifecycle.create', state: STATE[stage], writeChannel: 'W',
      resource: { kind: 'ApplicationLifecycleExecution', id: OP, projectId: 'pj', ...(applicationId ? { applicationId } : {}) },
      createdAt: '2026-12-12T00:00:00.123456789Z', updatedAt: '2026-12-12T00:00:01Z', links: { self: `/api/v1/projects/pj/application-lifecycle/executions/${OP}` },
    },
    stage,
    ...(applicationId ? { applicationId } : {}),
    ...(at >= 3 ? { sourceRepositoryId: `${NAME}-src` } : {}),
    ...(at >= 4 ? { stackId: NAME } : {}),
  }
}

type Op = 'me' | 'createApp' | 'updateApp' | 'bindApp' | 'removeApp' | 'app' | 'validate' | 'execute' | 'read' | 'resume' | 'cancel'
type Answer = () => Response | Promise<Response>
const json = (body: unknown, status = 200) => Response.json(body, { status })
const approval = (patch: Partial<typeof conditions> = {}) => () => json({ fingerprint: 'plan-digest', conditions: { ...conditions, ...patch } })
const platformError = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
  json({ error: { code, message, ...(details ? { details } : {}) } }, status)

function operationOf(method: string, path: string): Op | undefined {
  if (path === '/api/console/me' && method === 'GET') return 'me'
  if (path === '/api/console/apps' && method === 'POST') return 'createApp'
  const app = /^\/api\/console\/apps\/[^/]+(\/bind)?$/.exec(path)
  if (app) return app[1] ? 'bindApp' : method === 'PATCH' ? 'updateApp' : method === 'DELETE' ? 'removeApp' : 'app'
  if (path === '/api/v1/projects/pj/application-lifecycle/validations') return 'validate'
  if (path === '/api/v1/projects/pj/application-lifecycle/executions') return 'execute'
  const execution = /^\/api\/v1\/projects\/pj\/application-lifecycle\/executions\/[^/]+(?:\/(resume|cancel))?$/.exec(path)
  if (execution) return (execution[1] as 'resume' | 'cancel' | undefined) ?? 'read'
  return undefined
}

/**
 * In-memory Console and Platform. `queue`: answers taken in order per operation, then the defaults. `app`: the Console
 * app it makes; PATCH and bind write to it as the Console does, and a read answers it as it is now.
 */
function server(queue: Partial<Record<Op, Answer[]>> = {}, app: Record<string, unknown> = wireDraft) {
  const calls: Op[] = []
  const bodies: Partial<Record<Op, unknown[]>> = {}
  const keys: Partial<Record<Op, Array<string | null>>> = {}
  let stored: Record<string, unknown> = { ...app }
  const defaults: Record<Op, Answer> = {
    me: () => json(me),
    createApp: () => json(stored, 201),
    updateApp: () => json(stored),
    bindApp: () => json(stored),
    removeApp: () => new Response(null, { status: 204 }),
    app: () => json(stored),
    validate: approval(),
    execute: () => json(result('ready'), 202),
    read: () => json(result('ready')),
    resume: () => json(result('ready'), 202),
    cancel: () => json(result('cancelled'), 202),
  }
  const answer = async (sent: Request) => {
    const url = new URL(sent.url)
    const op = operationOf(sent.method, url.pathname)
    if (!op) return platformError(404, 'not_found', `unhandled ${sent.method} ${url.pathname}`)
    const raw = await sent.clone().text()
    const body: unknown = raw ? JSON.parse(raw) : undefined
    const queued = queue[op]?.shift()
    // Writes the Console applies (a queued answer replaces the default one, and applies nothing).
    if (!queued && (op === 'updateApp' || op === 'bindApp') && body && typeof body === 'object') stored = { ...stored, ...body }
    calls.push(op)
    ;(bodies[op] ??= []).push(body)
    ;(keys[op] ??= []).push(sent.headers.get('Idempotency-Key'))
    return (queued ?? defaults[op])()
  }
  const gateway = createTestGateway({ consoleFetch: (path, init) => answer(new Request(new URL(path, 'http://console.test'), init)), platformFetch: answer })
  const saved: CreateProgress[] = []
  let pauses = 0
  const api = createCreateApi(gateway)
  const deps: LaunchDeps = {
    api,
    lifecycle: createLifecycleApi(gateway),
    catalog: resolveCreateCatalog([template], [definition], 'github-template')!,
    domain: 'pj.appthrust.test',
    destination: resolvedDestinationOf(),
    onPhase: () => {},
    onProgress: (progress) => { saved.push(progress) },
    save: () => true,
    pause: async () => { pauses++ },
  }
  return { deps, api, calls, bodies, keys, saved, pauses: () => pauses }
}

const fail = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a failure') }, (error: unknown) => error as CreateFailed)
const lost = () => platformError(502, 'unavailable', 'upstream closed')

describe('submitLaunch', () => {
  test('launches through the lifecycle: the draft, the plan, the keyed execute kept before it is sent, the link, then the bind', async () => {
    const { deps, calls, bodies, keys, saved } = server()
    const app = await submitLaunch(request, {}, deps)
    expect(app.stackId).toBe(NAME)
    // None of the older path's creates: no repository or stack is made by this console.
    expect(calls).toEqual(['createApp', 'me', 'validate', 'execute', 'updateApp', 'bindApp'])
    expect(bodies.createApp?.[0]).toEqual({ displayName: '在庫管理', description: '', tags: [], slug: NAME, share: { scope: 'private', groupIds: [], extraPersonIds: [] } })
    const plan = bodies.validate?.[0]
    expect(field(plan, 'source')).toEqual({
      template: { repository: 'appthrust/template-biz-inventory', ref: 'main' }, destination: { repositoryName: NAME, visibility: 'private' },
      destinationRevision: 'rd-ghcr-1', build: { mode: 'observed-image', ref: 'main' },
    })
    // The stack takes the source the operation makes, and the app is published behind sign-in from the start.
    const stack = field(plan, 'stack')
    expect(field(stack, 'source')).toEqual({ kind: 'application-source-repository' })
    expect(field(stack, 'publish')).toEqual({ enabled: true, customDomain: 'pj.appthrust.test', hostnamePattern: 'wildcard', subdomain: NAME, access: { mode: 'Authenticated' } })
    expect(field(plan, 'authorizer')).toBe('builder-console')
    const execute = bodies.execute?.[0]
    expect(execute).toEqual({ plan, fingerprint: 'plan-digest', clientRequestId: expect.any(String) })
    // The exact request and its key were kept before the send.
    const before = saved.find((progress) => progress.lifecycle?.key && !progress.lifecycle.operationId)?.lifecycle
    expect(before?.key).toBe(keys.execute?.[0] ?? '')
    expect(before?.clientRequestId).toBe(String(field(execute, 'clientRequestId')))
    expect(plan).toEqual(before?.plan)
    expect(before).not.toHaveProperty('conditions')
    expect(JSON.stringify(saved)).not.toContain('requireDepartment')
    expect(bodies.updateApp?.[0]).toEqual({ lifecycleOperationId: OP })
    expect(bodies.bindApp?.[0]).toEqual({ stackId: NAME, appName: NAME, applicationId: NAME })
  })

  test('a department required after draft creation stops the first launch; once optional again the same draft goes on', async () => {
    const { deps, calls, saved } = server({ me: [departmentRequired] })
    const refused = await fail(submitLaunch(request, {}, deps))
    expect(refused.message).toBe(text.personal.groupRequired)
    expect(refused.progress.draft?.id).toBe(wireDraft.id)
    expect(saved.every((progress) => !progress.lifecycle)).toBe(true)
    expect(calls).toEqual(['createApp', 'me'])

    calls.length = 0
    const app = await submitLaunch(request, refused.progress, deps)
    expect(app.id).toBe(wireDraft.id)
    expect(calls).toEqual(['me', 'validate', 'execute', 'updateApp', 'bindApp'])
  })

  test('a department named in the request but absent on the returned draft does not satisfy the policy', async () => {
    const { deps, calls } = server({ me: [departmentRequired] })
    const refused = await fail(submitLaunch(groupRequest, {}, deps))
    expect(refused.message).toBe(text.personal.groupRequired)
    expect(calls).toEqual(['createApp', 'me'])
  })

  test('a lost execute waits for Console policy to allow it again, then resends exactly under its key without revalidation', async () => {
    const { deps, calls, bodies, keys } = server({ execute: [lost], me: [() => json(me), departmentRequired] })
    const failure = await fail(submitLaunch(request, {}, deps))
    expect(failure.lifecycle).toBe('unknown')
    expect(failure.progress.lifecycle?.operationId).toBeUndefined()
    calls.length = 0
    const refused = await fail(submitLaunch(request, failure.progress, deps))
    expect(refused.message).toBe(text.personal.groupRequired)
    expect(refused.progress.lifecycle).toEqual(failure.progress.lifecycle)
    expect(calls).toEqual(['me'])

    calls.length = 0
    const app = await submitLaunch(request, refused.progress, deps)
    expect(app.stackId).toBe(NAME)
    expect(calls).toEqual(['me', 'execute', 'updateApp', 'bindApp'])
    expect(bodies.execute?.[1]).toEqual(bodies.execute?.[0])
    expect(keys.execute?.[1]).toBe(keys.execute?.[0] ?? '')
  })

  test('a refused first send was not applied: it ends its attempt, and the next 作る validates a new one', async () => {
    const { deps, calls, keys } = server({ execute: [() => platformError(400, 'invalid_argument', 'plan is not allowed')] })
    const first = await fail(submitLaunch(request, {}, deps))
    expect(first.lifecycle).toBeUndefined()
    expect(first.progress.lifecycle).toBeUndefined()
    expect(first.data?.message).toBe('plan is not allowed')
    expect(calls).not.toContain('removeApp')
    calls.length = 0
    await submitLaunch(request, first.progress, deps)
    expect(calls).toEqual(['me', 'validate', 'execute', 'updateApp', 'bindApp'])
    expect(keys.execute?.[1]).not.toBe(keys.execute?.[0] ?? '')
  })

  test('a refused resend proves nothing about the first send: the same request and key are kept, and resent once the permission is back', async () => {
    const { deps, calls, bodies, keys } = server({ execute: [lost, () => platformError(403, 'forbidden', 'stale permission')] })
    const unknown = await fail(submitLaunch(request, {}, deps))
    const held = await fail(submitLaunch(request, unknown.progress, deps))
    expect(held.lifecycle).toBe('held')
    expect(held.forbidden).toBe(false)
    expect(held.data?.message).toBe('stale permission')
    // The draft and the exact request stay: the first request may still make the app.
    expect(calls).not.toContain('removeApp')
    expect(held.progress.lifecycle).toMatchObject({ held: true, key: keys.execute?.[0] ?? '', plan: unknown.progress.lifecycle?.plan })
    // The permission is restored: the next 作る sends exactly that request under that key, nothing new.
    calls.length = 0
    const app = await submitLaunch(request, held.progress, deps)
    expect(app.stackId).toBe(NAME)
    expect(calls).toEqual(['me', 'execute', 'updateApp', 'bindApp'])
    expect(new Set(keys.execute).size).toBe(1)
    expect(bodies.execute?.[2]).toEqual(bodies.execute?.[0])
  })

  test.each([
    ['401', () => platformError(401, 'unauthenticated', 'sign in again')],
    ['403 naming an operation', () => platformError(403, 'forbidden', 'permission revoked', { operationId: `alc-${'d'.repeat(52)}` })],
  ] as const)('a first execute answered %s may have been taken: its exact request and key stay for re-entry, and the named operation is never used', async (_label, answer) => {
    const { deps, calls, bodies, keys } = server({ execute: [answer] })
    const held = await fail(submitLaunch(request, {}, deps))
    // A 401 latches the session as expired until a full-page sign-in; signing in again clears it.
    sessionExpiryStore.setState(() => false)
    expect(held.lifecycle).toBe('held')
    expect(held.forbidden).toBe(false)
    expect(held.progress.lifecycle).toMatchObject({ held: true, key: keys.execute?.[0] ?? '', plan: bodies.validate?.[0] })
    // Nothing is linked, read, resumed or removed on the error's word.
    expect(held.progress.lifecycle?.operationId).toBeUndefined()
    expect(calls).toEqual(['createApp', 'me', 'validate', 'execute'])

    // Signed in or permitted again: exactly that request under that key, then the operation Platform answers.
    calls.length = 0
    await submitLaunch(request, held.progress, deps)
    expect(calls).toEqual(['me', 'execute', 'updateApp', 'bindApp'])
    expect(keys.execute?.[1]).toBe(keys.execute?.[0] ?? '')
    expect(bodies.execute?.[1]).toEqual(bodies.execute?.[0])
    expect(bodies.updateApp?.[0]).toEqual({ lifecycleOperationId: OP })
  })

  test('a required group is satisfied by the draft: its share stays in the Console and access is queued at the bind', async () => {
    const { deps, calls, bodies } = server({ me: [departmentRequired] }, groupDraft)
    const app = await submitLaunch(groupRequest, {}, deps)
    expect(app.group?.id).toBe('g1')
    expect(calls).toEqual(['createApp', 'me', 'validate', 'execute', 'updateApp', 'bindApp'])
    expect(bodies.createApp?.[0]).toEqual({ displayName: '在庫管理', description: '', tags: [], groupId: 'g1', slug: NAME, share: groupShare })
    // Platform's plan names no group or audience: it is published behind sign-in until the group access applies.
    const plan = bodies.validate?.[0]
    expect(JSON.stringify(plan)).not.toContain('g1')
    expect(field(field(plan, 'stack'), 'publish')).toMatchObject({ access: { mode: 'Authenticated' } })
    expect(bodies.bindApp?.[0]).toEqual({ stackId: NAME, appName: NAME, applicationId: NAME })
    expect(hasCreatedAppAccess(groupDraft.id)).toBe(true)
  })

  test.each([
    ['DestinationChanged', 409, 'conflict', 'changed'],
    ['DestinationMismatch', 409, 'conflict', 'mismatch'],
    ['NotConfigured', 412, 'failed_precondition', 'blocked'],
    ['NotVisible', 403, 'forbidden', 'blocked'],
  ] as const)('the plan binds the destination shown; %s at validation is a typed answer: nothing executed, no key kept, the draft kept', async (reason, status, code, kind) => {
    const { deps, calls } = server({ validate: [() => platformError(status, code, 'SECRET-destination', { reason })] }, groupDraft)
    const failure = await fail(submitLaunch(groupRequest, {}, deps))
    expect([failure.destination, failure.forbidden, failure.nameTaken, failure.data]).toEqual([kind, false, false, undefined])
    expect(failure.progress.lifecycle).toBeUndefined()
    expect(calls).toEqual(['createApp', 'me', 'validate'])
  })

  test('approval for another repository owner at the same revision never executes; correcting it reuses the draft', async () => {
    const { deps, calls, saved } = server({ validate: [approval({ repositoryNamespace: 'other-owner' })] })
    const refused = await fail(submitLaunch(request, {}, deps))
    expect(refused.message).toBe(text.destination.mismatchTitle)
    expect(refused.progress.draft?.id).toBe(wireDraft.id)
    expect(saved.every((progress) => !progress.lifecycle)).toBe(true)
    expect(calls).toEqual(['createApp', 'me', 'validate'])
    const app = await submitLaunch(request, refused.progress, deps)
    expect(app.id).toBe(wireDraft.id)
    expect(calls).toEqual(['createApp', 'me', 'validate', 'me', 'validate', 'execute', 'updateApp', 'bindApp'])
  })

  test('a destination that moved between validation and execute ends the attempt without a resend; the next 作る binds the new one', async () => {
    const moved = resolvedDestinationOf({ revision: 'rd-builtin-2', registryNamespace: 'registry.appthrust.test/commerce' })
    const { deps, calls, bodies, keys } = server({
      validate: [approval(), approval({ destinationRevision: moved.revision })],
      execute: [() => platformError(409, 'conflict', 'changed', { reason: 'DestinationChanged' })],
    }, groupDraft)
    const failure = await fail(submitLaunch(groupRequest, {}, deps))
    expect(failure.destination).toBe('changed')
    expect(failure.progress.lifecycle).toBeUndefined()
    calls.length = 0
    deps.destination = moved
    await submitLaunch(groupRequest, failure.progress, deps)
    expect(calls).toEqual(['me', 'validate', 'execute', 'updateApp', 'bindApp'])
    expect(field(field(bodies.validate?.[1], 'source'), 'destinationRevision')).toBe('rd-builtin-2')
    expect(keys.execute?.[1]).not.toBe(keys.execute?.[0] ?? '')
  })

  test('without a resolved destination nothing is sent to Platform', async () => {
    const { deps, calls } = server({}, groupDraft)
    deps.destination = undefined
    const failure = await fail(submitLaunch(groupRequest, {}, deps))
    expect(failure.message).toBe(text.destinationUnavailable)
    expect(calls).toEqual(['createApp'])
  })

  test('a permission refusal before anything was sent removes the draft; a taken name or URL goes back to the name', async () => {
    const forbidden = server({ validate: [() => platformError(403, 'forbidden', 'application.create is required')] }, groupDraft)
    const refused = await fail(submitLaunch(groupRequest, {}, forbidden.deps))
    expect([refused.forbidden, refused.progress]).toEqual([true, {}])
    expect(forbidden.calls).toEqual(['createApp', 'me', 'validate', 'removeApp'])

    for (const [op, reason] of [['validate', 'NameTaken'], ['execute', 'PublishURLConflict']] as const) {
      const { deps, calls } = server({ [op]: [() => platformError(409, 'conflict', 'taken', { reason })] }, groupDraft)
      const taken = await fail(submitLaunch(groupRequest, {}, deps))
      expect([taken.nameTaken, taken.retryable, taken.progress.lifecycle]).toEqual([true, false, undefined])
      expect(calls).not.toContain('removeApp')
    }
    const pending = server({ execute: [() => platformError(409, 'conflict', 'converging', { reason: 'delivery_pending' })] }, groupDraft)
    const converging = await fail(submitLaunch(groupRequest, {}, pending.deps))
    expect([converging.retryable, converging.nameTaken, converging.progress.lifecycle]).toEqual([true, false, undefined])
  })

  test('while Platform prepares, each answered resume gets a new key, a lost one is resent under its own, and after the rounds the user goes on', async () => {
    const pending = () => json(result('pending'), 202)
    const { deps, calls, keys, pauses } = server({ execute: [pending], resume: [pending, pending, lost] })
    deps.rounds = 2
    const waiting = await fail(submitLaunch(request, {}, deps))
    expect(waiting.lifecycle).toBe('waiting')
    expect(waiting.progress.lifecycle).toMatchObject({ operationId: OP, stage: 'pending', linked: true })
    expect(pauses()).toBe(2)
    const unknown = await fail(submitLaunch(request, waiting.progress, deps))
    expect(unknown.lifecycle).toBe('unknown')
    expect(unknown.progress.lifecycle?.continuation?.action).toBe('resume')
    const app = await submitLaunch(request, unknown.progress, deps)
    expect(app.stackId).toBe(NAME)
    const [k1, k2, k3, k4] = keys.resume ?? []
    expect(new Set([k1, k2, k3]).size).toBe(3)
    expect(k4).toBe(k3!)
    // A read never advances, and the link was written once.
    expect(calls.filter((op) => op === 'read' || op === 'execute' || op === 'updateApp')).toEqual(['execute', 'updateApp'])
  })

  test('a blocked launch stops; cancelling goes on until Platform says cancelled, and only then clears the launch and its draft', async () => {
    const blockedDraft = { ...wireDraft, id: 'a-blocked1', path: '-/personal/a-blocked1' }
    const { deps, calls, keys } = server({ execute: [() => json(result('blocked'), 202)], cancel: [lost, () => json(result('cancelling'), 202)] }, blockedDraft)
    const blocked = await fail(submitLaunch(request, {}, deps))
    expect(blocked.lifecycle).toBe('blocked')
    // Nothing is resumed on its own, and nothing is bound or opened.
    expect(calls).toEqual(['createApp', 'me', 'validate', 'execute', 'updateApp'])
    expect(hasCreatedAppAccess(blockedDraft.id)).toBe(false)

    const interrupted = await fail(cancelLaunch('pj', blocked.progress, deps))
    expect(interrupted.lifecycle).toBe('unknown')
    expect(interrupted.progress.lifecycle).toMatchObject({ operationId: OP, cancelRequested: true, continuation: { action: 'cancel' } })
    expect(interrupted.progress.draft?.id).toBe(blockedDraft.id)
    // Once cancelling was asked, creation does not resume.
    calls.length = 0
    expect((await fail(submitLaunch(request, interrupted.progress, deps))).lifecycle).toBe('cancelling')
    expect(calls).toEqual([])

    expect(await cancelLaunch('pj', interrupted.progress, deps)).toEqual({})
    expect(calls).toEqual(['cancel', 'cancel', 'removeApp'])
    const [lostKey, resent, next] = keys.cancel ?? []
    expect(resent).toBe(lostKey!)
    expect(next).not.toBe(lostKey!)
  })

  test('a launch the draft records (another device) goes on by its operation id only', async () => {
    const { deps, calls } = server({}, { ...wireDraft, id: 'a-device01', lifecycleOperationId: OP })
    const recorded: CreateProgress = { draft: await deps.api.createApp({ displayName: '在庫管理', description: '', tags: [], slug: NAME, share: request.share }) }
    calls.length = 0
    expect((await readLaunch('pj', recorded, deps.lifecycle)).lifecycle).toMatchObject({ operationId: OP, stage: 'ready', stackId: NAME })
    expect(calls).toEqual(['read'])
    calls.length = 0
    const app = await submitLaunch(request, recorded, deps)
    expect(app.stackId).toBe(NAME)
    expect(calls).toEqual(['me', 'resume', 'bindApp'])
  })

  test('another URL name after a launch was sent never splits the app', async () => {
    const { deps, calls } = server({ execute: [lost] })
    const unknown = await fail(submitLaunch(request, {}, deps))
    calls.length = 0
    const renamed = await fail(submitLaunch({ ...request, urlName: 'inventory-2' }, unknown.progress, deps))
    expect(renamed.message).toContain(NAME)
    expect(calls).toEqual([])
  })
})

describe('a launch whose Console draft create has no readable answer', () => {
  const unreadable = () => json({ junk: 'SENTINEL-draft' }, 201)
  const gateway502 = () => new Response('upstream connect error', { status: 502, headers: { 'Content-Type': 'text/plain' } })

  test.each([
    ['自分だけ, unreadable answer', request, wireDraft, unreadable],
    ['a group, unreadable answer', groupRequest, groupDraft, unreadable],
    ['自分だけ, gateway 5xx', request, wireDraft, gateway502],
    ['a group, gateway 5xx', groupRequest, groupDraft, gateway502],
  ] as const)('%s: held across attempts, never created again or picked by name; the user’s chosen draft goes on', async (_label, launchRequest, made, answer) => {
    const { deps, calls, saved } = server({ createApp: [answer] }, made)
    const held = await fail(submitLaunch(launchRequest, {}, deps))
    expect(held.lifecycle).toBe('draft')
    expect(held.unconfirmed).toBe(false)
    expect(held.progress).toEqual({ draftUnknown: true })
    // Saved, so a reload stays held too.
    expect(saved.at(-1)).toEqual({ draftUnknown: true })
    expect(calls).toEqual(['createApp'])

    // Every further 作る sends nothing: no second draft, no plan.
    calls.length = 0
    expect((await fail(submitLaunch(launchRequest, held.progress, deps))).lifecycle).toBe('draft')
    expect(calls).toEqual([])

    // The user's drafts are offered, never one picked by its name: a same-named one stays only a choice.
    const sameName = appOf(made)
    const bound = appOf({ ...made, id: 'a-boundapp', stackId: 'other', appName: 'other' })
    const linked = appOf({ ...made, id: 'a-linkedap', lifecycleOperationId: `alc-${'c'.repeat(52)}` })
    expect(choosableDrafts([bound, linked, sameName]).map((app) => app.id)).toEqual([sameName.id])
    expect(chooseDraft(held.progress, bound)).toBe(held.progress)
    expect(chooseDraft(held.progress, linked)).toBe(held.progress)
    const chosen = chooseDraft(held.progress, sameName)
    expect(chosen).toEqual({ draft: sameName })

    calls.length = 0
    const app = await submitLaunch(launchRequest, chosen, deps)
    expect(app.id).toBe(sameName.id)
    expect(calls).toEqual(['me', 'validate', 'execute', 'updateApp', 'bindApp'])
  })

  test('a reload while the draft create is unanswered comes back held: the restored page sends no write at all', async () => {
    const answer = Promise.withResolvers<Response>()
    const { deps, saved } = server({ createApp: [() => answer.promise] })
    // The hold is saved before the create leaves, synchronously, so an unload mid-request keeps it.
    const inFlight = submitLaunch(request, {}, deps)
    expect(saved.at(-1)).toEqual({ draftUnknown: true })
    const storage = new Map<string, string>()
    const store = { setItem: (key: string, value: string) => void storage.set(key, value), getItem: (key: string) => storage.get(key) ?? null }
    saveCreateSession({ version: 1, values: initialValues(''), step: 'confirm', progress: saved.at(-1)! }, store)
    const snapshot = readCreateSession(undefined, store)?.progress
    expect(snapshot).toEqual({ draftUnknown: true })

    // The page that comes back goes on from the snapshot: held, and nothing is sent.
    const restored = server()
    const held = await fail(submitLaunch(request, snapshot!, restored.deps))
    expect(held.lifecycle).toBe('draft')
    expect(restored.calls).toEqual([])

    // The page that sent it, had it stayed, clears the hold with the draft it was answered.
    answer.resolve(json(wireDraft, 201))
    await inFlight
    expect(saved.some((progress) => progress.draft?.id === wireDraft.id && !progress.draftUnknown)).toBe(true)
  })

  test('storage over its quota: nothing is sent, not the draft, the plan, an execute, a resume or a cancel', async () => {
    const full = {
      setItem: () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError') },
    }
    const saveTo = (progress: CreateProgress) => saveCreateSession({ version: 1, values: initialValues(''), step: 'confirm', progress }, full)
    const { deps, calls, saved } = server()
    deps.save = saveTo
    // A new launch: held before its first request, and nothing it would need on a reload is left half-kept.
    const fresh = await fail(submitLaunch(request, {}, deps))
    expect(fresh.lifecycle).toBe('storage')
    expect(fresh.progress.draftUnknown).toBeUndefined()
    expect(fresh.progress.lifecycle).toBeUndefined()
    // With a draft already made, and with an operation to resume or cancel: still nothing goes out.
    const made = (await fail(submitLaunch(request, { draft: appOf(wireDraft) }, deps))).lifecycle
    const running: CreateProgress = { draft: appOf({ ...wireDraft, lifecycleOperationId: OP }), lifecycle: { appName: NAME, operationId: OP, linked: true, stage: 'source' } }
    const resumed = (await fail(submitLaunch(request, running, deps))).lifecycle
    const cancelled = (await fail(cancelLaunch('pj', running, deps))).lifecycle
    expect([made, resumed, cancelled]).toEqual(['storage', 'storage', 'storage'])
    expect(calls).toEqual([])
    expect(saved.every((progress) => !progress.lifecycle?.key && !progress.lifecycle?.continuation)).toBe(true)
  })

  test('storage full when the cancel key is saved: no cancel is sent and cancelling stays requested; with storage back, the retry cancels', async () => {
    let storageFull = false
    const store = { setItem: () => { if (storageFull) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError') } }
    const { deps, calls } = server({ execute: [() => json(result('blocked'), 202)] }, { ...wireDraft, id: 'a-cancelq1', path: '-/personal/a-cancelq1' })
    // Storage fills up after the entry check, exactly when the cancel key would be saved.
    deps.save = (progress) => {
      if (progress.lifecycle?.continuation?.action === 'cancel') storageFull = true
      return saveCreateSession({ version: 1, values: initialValues(''), step: 'confirm', progress }, store)
    }
    const blocked = await fail(submitLaunch(request, {}, deps))
    expect(blocked.lifecycle).toBe('blocked')
    calls.length = 0

    const interrupted = await fail(cancelLaunch('pj', blocked.progress, deps))
    expect(interrupted.lifecycle).toBe('storage')
    expect(calls).toEqual([])
    // Still a requested cancel (the page keeps 「取り消しを続ける」), with no unsent key left behind.
    expect(interrupted.progress.lifecycle).toMatchObject({ operationId: OP, cancelRequested: true })
    expect(interrupted.progress.lifecycle?.continuation).toBeUndefined()

    storageFull = false
    deps.save = (progress) => saveCreateSession({ version: 1, values: initialValues(''), step: 'confirm', progress }, store)
    expect(await cancelLaunch('pj', interrupted.progress, deps)).toEqual({})
    expect(calls).toEqual(['cancel', 'removeApp'])
  })

  test('a refused draft create (a 4xx) made nothing: no hold, and the next 作る may create it', async () => {
    const refusal = () => json({ error: 'department_required', message: 'a group is required' }, 400)
    const { deps, calls } = server({ createApp: [refusal] })
    const refused = await fail(submitLaunch(request, {}, deps))
    expect(refused.lifecycle).toBeUndefined()
    expect(refused.progress.draftUnknown).toBeUndefined()
    calls.length = 0
    await submitLaunch(request, refused.progress, deps)
    expect(calls).toEqual(['createApp', 'me', 'validate', 'execute', 'updateApp', 'bindApp'])
  })
})

describe('a blocked launch goes on only by the user', () => {
  test('a newly required department stops personal re-entry but not readback or cancellation', async () => {
    const { deps, calls } = server({
      execute: [() => json(result('blocked'), 202)], read: [() => json(result('blocked'))],
      me: [() => json(me), departmentRequired],
    })
    const blocked = await fail(submitLaunch(request, {}, deps))
    calls.length = 0
    const reloaded = await readLaunch('pj', blocked.progress, deps.lifecycle)
    const refused = await fail(submitLaunch(request, reloaded, deps))
    expect(refused.message).toBe(text.personal.groupRequired)
    expect(refused.progress.lifecycle).toEqual(blocked.progress.lifecycle)
    expect(await cancelLaunch('pj', refused.progress, deps)).toEqual({})
    expect(calls).toEqual(['read', 'me', 'cancel', 'removeApp'])
  })

  test('blocked → reload reads it → the user continues: one resume; blocked again stops at once; the next continue binds', async () => {
    const id = 'a-reentry1'
    const blocked = () => json(result('blocked'), 202)
    const { deps, calls, keys } = server({ execute: [blocked], read: [() => json(result('blocked'))], resume: [blocked] }, { ...wireDraft, id, path: `-/personal/${id}` })
    const stopped = await fail(submitLaunch(request, {}, deps))
    expect(stopped.lifecycle).toBe('blocked')
    // A blocked answer is never retried on its own.
    expect(calls).toEqual(['createApp', 'me', 'validate', 'execute', 'updateApp'])

    // A reload only reads it.
    calls.length = 0
    const reloaded = await readLaunch('pj', stopped.progress, deps.lifecycle)
    expect(reloaded.lifecycle?.stage).toBe('blocked')
    expect(calls).toEqual(['read'])

    // The user's 「続きから作る」: exactly one resume; Platform is still blocked, so it stops there.
    calls.length = 0
    const still = await fail(submitLaunch(request, reloaded, deps))
    expect(still.lifecycle).toBe('blocked')
    expect(calls).toEqual(['me', 'resume'])
    expect(hasCreatedAppAccess(id)).toBe(false)

    // The cause is gone and the user continues again: one resume (a new key), then the bind.
    calls.length = 0
    const app = await submitLaunch(request, still.progress, deps)
    expect(calls).toEqual(['me', 'resume', 'bindApp'])
    expect(keys.resume?.[1]).not.toBe(keys.resume?.[0] ?? '')
    expect(app.stackId).toBe(NAME)
    expect(hasCreatedAppAccess(id)).toBe(true)
  })

  test('a stage creation cannot go on from never resumes and never binds', async () => {
    for (const stage of ['cancelled', 'cancelling'] as const) {
      const { deps, calls } = server()
      const failure = await fail(submitLaunch(request, { draft: undefined, lifecycle: { appName: NAME, operationId: OP, linked: true, stage } }, deps))
      expect(failure.lifecycle).toBe(stage)
      expect(calls).toEqual([])
    }
  })
})

describe('binding the launched app', () => {
  const ready = (id: string) => ({ ...wireDraft, id, path: `-/personal/${id}` })
  const consoleError = (status: number, error: string, message: string) => json({ error, message }, status)

  test('access is queued only once the Console answers this draft bound to the operation’s Application and stack', async () => {
    const { deps, bodies } = server({}, ready('a-bound001'))
    const app = await submitLaunch(request, {}, deps)
    expect(bodies.bindApp?.[0]).toEqual({ stackId: NAME, appName: NAME, applicationId: NAME })
    expect([app.id, app.lifecycleOperationId, app.applicationId, app.stackId]).toEqual(['a-bound001', OP, NAME, NAME])
    expect(hasCreatedAppAccess('a-bound001')).toBe(true)
  })

  test('a refused bind queues no access; going on reads the draft back and binds once', async () => {
    const { deps, calls } = server({ bindApp: [() => consoleError(409, 'conflict', 'stack is bound to another app')] }, ready('a-refused1'))
    const refused = await fail(submitLaunch(request, {}, deps))
    expect(refused.data?.message ?? refused.message).toContain('stack is bound to another app')
    expect(refused.progress.lifecycle).toMatchObject({ stage: 'ready', bindSent: true })
    expect(hasCreatedAppAccess('a-refused1')).toBe(false)
    calls.length = 0
    await submitLaunch(request, refused.progress, deps)
    expect(calls).toEqual(['app', 'bindApp'])
    expect(hasCreatedAppAccess('a-refused1')).toBe(true)
  })

  test('a bind answering another stack or Application is not this launch’s app: no access is queued', async () => {
    for (const [id, other] of [['a-mismat01', { stackId: 'someone-else' }], ['a-mismat02', { applicationId: 'someone-else' }], ['a-mismat03', { lifecycleOperationId: `alc-${'b'.repeat(52)}` }]] as const) {
      const bound = { ...wireDraft, id, path: `-/personal/${id}`, lifecycleOperationId: OP, stackId: NAME, appName: NAME, applicationId: NAME }
      const { deps } = server({ bindApp: [() => json({ ...bound, ...other })] }, ready(id))
      const failure = await fail(submitLaunch(request, {}, deps))
      expect(failure.message).toBe(text.launch.boundElsewhere)
      expect(hasCreatedAppAccess(id)).toBe(false)
    }
  })

  test('a lost bind answer queues nothing; going on reads the draft back, finds it bound and queues the access without binding again', async () => {
    const { deps, calls } = server({}, ready('a-lostbnd1'))
    // The Console applied the bind, but its answer never came back.
    let applied = false
    const bind = deps.api.bindApp
    deps.api = { ...deps.api, bindApp: async (...args) => { await bind(...args); applied = true; throw new Error('connection reset') } }
    const lostBind = await fail(submitLaunch(request, {}, deps))
    expect(applied).toBe(true)
    expect(lostBind.lifecycle).toBe('unknown')
    expect(hasCreatedAppAccess('a-lostbnd1')).toBe(false)
    calls.length = 0
    deps.api = { ...deps.api, bindApp: bind }
    const app = await submitLaunch(request, lostBind.progress, deps)
    expect(calls).toEqual(['app'])
    expect(app.stackId).toBe(NAME)
    expect(hasCreatedAppAccess('a-lostbnd1')).toBe(true)
  })
})

describe('usesLifecycle', () => {
  const kept = { draft: undefined }
  test('every newly started ひな形 (in a group or 自分だけ), or a launch already started, goes through the lifecycle', () => {
    expect(usesLifecycle(request, kept)).toBe(true)
    expect(usesLifecycle(groupRequest, kept)).toBe(true)
    expect(usesLifecycle({ path: { kind: 'image', imageRef: 'ghcr.io/acme/demo:1' } }, kept)).toBe(false)
    expect(usesLifecycle({ path: { kind: 'existing', repository: { fullName: 'acme/app', defaultBranch: 'main' } } }, kept)).toBe(false)
    // A ひな形 attempt a saved session already started on the older path finishes there.
    expect(usesLifecycle(groupRequest, { attempts: { source: { key: 'k', origin: { appName: NAME, kind: 'template' } } } })).toBe(false)
    expect(usesLifecycle(groupRequest, { sourceRepositoryId: `${NAME}-src` })).toBe(false)
    expect(usesLifecycle({ path: { kind: 'image', imageRef: 'x' } }, { lifecycle: { appName: NAME, operationId: OP } })).toBe(true)
  })

  test('the older path never starts a 自分だけ ひな形 in its place', async () => {
    const { deps, api, calls } = server()
    await expect(submitCreate(request, {}, { api, catalog: deps.catalog, domain: deps.domain, destination: deps.destination, onPhase: () => {} })).rejects.toThrow()
    expect(calls).toEqual([])
  })
})
