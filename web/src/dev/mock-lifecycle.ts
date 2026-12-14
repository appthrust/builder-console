// Dev-only Platform fixture. The operation journal belongs to the same seed as
// the live registrations, stacks and policies. Reads never drive a checkpoint.
import { createHash, randomUUID } from 'node:crypto'
import type { ApplicationSourceRepository } from '@appthrust/api-schema/platform-api'
import { z } from 'zod'
import {
  lifecycleExecution, lifecyclePlan, lifecycleRoutes, retirementInput, retirementRequest,
  type lifecycleResult, type lifecycleValidation, type retirementPlan,
} from '../api/contracts/platform/lifecycle-router'
import { mockLifecycleAccess, mockPersonSubject, mockSubject } from './mock-console'
import type { MockLifecyclePlatform as Platform, MockRoute, MockStack } from './mock-platform'

type Plan = z.infer<typeof lifecyclePlan>
type Result = z.infer<typeof lifecycleResult>
type Action = keyof typeof lifecycleRoutes
interface Receipt {
  subject: string
  requestHash: string
  plan?: Plan
  result: Result
}

// Only this path creates an independent root and grants its requester control.
// Never adopt a seeded or legacy Stack by matching its name or Console owner.
interface Root {
  creation: Receipt
  source?: ApplicationSourceRepository
  stack?: MockStack
  retiring?: string
  /** The Application's Platform Admin after an explicit succession; the creator until then. Console owners never set it. */
  admin?: string
}

// POST /api/v1/__mock/lifecycle replaces the fault settings; {} disarms them.
// A hold counts pending write replies, including the first. A dropped reply
// happens once, after writing. None of these controls grants access.
const controls = z.strictObject({
  holdAt: z.enum(['pending', 'application', 'source', 'stack', 'access']).optional(),
  times: z.number().int().positive().optional(),
  block: z.boolean().optional(),
  dropAnswer: z.enum(['execute', 'retire']).optional(),
  holdRetire: z.boolean().optional(),
  // The next retirement stops before it commits and is compensated (lifecycle_retire_execution.go `retirement_aborted`):
  // nothing is removed, the lock goes, and the same key replays the stop forever. Once.
  abortRetire: z.boolean().optional(),
  retireBlocker: z.string().trim().min(1).optional(),
  unverifiedWithBackupPolicy: z.boolean().optional(),
  finalSnapshotPreview: z.strictObject({
    retentionDays: z.number().int().min(1).max(36_500),
    estimatedMonthlyCents: z.number().int().nonnegative().optional(),
  }).optional(),
  retainDays: z.number().int().positive().optional(),
})

export function seedLifecycle() {
  return {
    projectUID: randomUUID(),
    apps: new Map<string, Root>(),
    receipts: new Map<string, Receipt>(),
    settings: controls.parse({}),
  }
}

const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')

// Lowercase, unpadded base32 of the scoped key digest, as in lifecycle_record.go.
function operationId(p: Platform, subject: string, key: string, kind: string, app = '') {
  const scope = [p.projectId, p.state().lifecycle.projectUID, subject, kind, app, key]
  const bytes = createHash('sha256').update(JSON.stringify(scope)).digest()
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  let value = 0, bits = 0, id = 'alc-'
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      id += alphabet[(value >>> bits) & 31]
    }
  }
  return id + alphabet[(value << (5 - bits)) & 31]
}

function begin(p: Platform, id: string, type: Result['operation']['type'], subject: string, requestHash: string): Receipt {
  const createdAt = p.stamp()
  const receipt: Receipt = {
    subject, requestHash,
    result: {
      stage: 'pending',
      operation: {
        id, type, state: 'pending', writeChannel: 'W', createdAt, updatedAt: createdAt,
        resource: { kind: 'ApplicationLifecycleExecution', id, projectId: p.projectId },
        links: { self: `/api/v1/projects/${p.projectId}/application-lifecycle/executions/${id}` },
      },
    },
  }
  p.state().lifecycle.receipts.set(id, receipt)
  return receipt
}

function checkpoint(p: Platform, result: Result, stage: Result['stage']) {
  result.stage = stage
  result.operation.state = stage === 'ready' || stage === 'deleted' ? 'succeeded'
    : stage === 'cancelled' ? 'canceled' : stage === 'blocked' ? 'failed' : stage === 'pending' ? 'pending' : 'running'
  result.operation.updatedAt = p.stamp()
  result.operation.resource.applicationId = result.applicationId
}

function accepted(p: Platform, result: Result, action: Action, replayed: boolean) {
  const { settings } = p.state().lifecycle
  if (settings.dropAnswer === action) {
    delete settings.dropAnswer
    return p.error(502, 'unavailable', 'Lost the application lifecycle response')
  }
  return p.json(replayed ? { ...result, operation: { ...result.operation, replayed: true } } : result, 202)
}

function planFingerprint(p: Platform, subject: string, plan: Plan) {
  return digest([p.state().lifecycle.projectUID, subject, plan])
}

function admission(p: Platform, plan: Plan, root?: Root) {
  const state = p.state()
  const { source, stack } = plan
  const { name } = stack.application
  const template = state.templates.find((item) => item.id === stack.templateId)
  const definition = p.definitions.find((item) => item.id === stack.definitionRef.name)
  if (!template?.githubTemplate || !template.availability.sources.some((item) => item.kind === 'github-template' && item.available)
    || template.githubTemplate.repository !== source.template.repository || template.githubTemplate.branch !== source.template.ref
    || !definition?.versions?.some((version) => version.default && version.served && (!stack.definitionRef.version || stack.definitionRef.version === version.name))
    || !definition.components.some((component) => component.id === 'database' && component.definitionRef.name === 'postgresql')
    || !definition.connections?.some((item) => item.name === stack.connection.connectionName) || stack.publish.customDomain !== p.domain) {
    return p.error(400, 'invalid_argument', 'Use a private catalog template and the Project domain')
  }
  if (state.accessForbidden) return p.error(403, 'forbidden', 'Authenticated launch is not allowed')
  const prepared = p.prepareNewRepository(source)
  if (prepared.rejection) return p.rejected(prepared.rejection)
  if (!root) {
    const problem = p.nameProblem(name)
    if (problem) return p.error(409, 'conflict', problem, { reason: 'NameTaken' })
  }
  if (!root?.source) {
    if (state.githubRepositoryNames.has(name)) return p.githubRepositoryExists(name)
    if (state.repositories.has(p.childId(name, 'src'))) return p.error(409, 'conflict', 'Source registration already exists')
  }
  if (state.rejectNextValidation) {
    state.rejectNextValidation = false
    return p.error(400, 'invalid_argument', 'The Stack source is not ready')
  }
  if (state.creationPublishConflict || p.publishProblem(stack.publish, root?.stack?.id)) {
    state.creationPublishConflict = false
    return p.error(409, 'conflict', 'Another publish already uses this URL.', { reason: 'PublishURLConflict' })
  }
  return prepared
}

function graphBlocker(p: Platform, name: string, root: Root) {
  const state = p.state()
  if (state.stacks.get(name) !== root.stack || (root.source && state.repositories.get(root.source.id) !== root.source)
    || (root.stack && root.stack.sourceRepositoryId !== root.source?.id)) {
    return 'Application ownership or composition is unverified; ask a Project administrator to resolve it.'
  }
  for (const stack of state.stacks.values()) {
    if (root.source && stack !== root.stack && stack.sourceRepositoryId === root.source.id) return 'Another consumer uses this resource.'
  }
  for (const workspace of state.workspaces.values()) {
    if (workspace.applicationId === name || (root.source && workspace.sourceRepositoryId === root.source.id)) return 'A workspace is still using the application.'
  }
}

function removeGraph(p: Platform, name: string, root: Root, detachOnly: boolean) {
  const state = p.state()
  if (root.stack) {
    const web = p.webId(root.stack)
    state.access.delete(web)
    for (const key of state.accessReplays.keys()) if (key.startsWith(`${web}:`)) state.accessReplays.delete(key)
    state.stacks.delete(root.stack.id)
    delete root.stack
  }
  // Removing the registration never removes provider code or frees its name.
  if (!detachOnly) {
    if (root.source) state.repositories.delete(root.source.id)
    state.lifecycle.apps.delete(name)
  }
}

function advanceCreation(p: Platform, receipt: Receipt, plan: Plan, cancel: boolean) {
  const { result } = receipt
  if (result.stage === 'ready' || result.stage === 'cancelled') return
  const state = p.state()
  const { apps, settings } = state.lifecycle
  const name = plan.stack.application.name
  let root = apps.get(name)
  if (root?.creation !== receipt && (root || result.applicationId)) return p.error(409, 'conflict', 'Application identity changed')
  if (cancel || result.stage === 'cancelling') {
    if (root?.stack && state.accessForbidden) return p.error(403, 'forbidden', 'Publication permission is required')
    checkpoint(p, result, 'cancelling')
    if (root) {
      const blocker = graphBlocker(p, name, root)
      if (blocker) return p.error(412, 'failed_precondition', blocker, { reason: 'retirement_blocked' })
      removeGraph(p, name, root, false)
    }
    return checkpoint(p, result, 'cancelled')
  }
  const approved = admission(p, plan, root)
  if (approved instanceof Response) return approved
  if (root && graphBlocker(p, name, root)) return p.error(409, 'conflict', 'Application composition changed')
  if (settings.block) return checkpoint(p, result, 'blocked')
  function held(stage: Result['stage']) {
    if (settings.holdAt !== stage) return false
    settings.times = (settings.times ?? 1) - 1
    if (!settings.times) delete settings.holdAt
    checkpoint(p, result, stage)
    return true
  }
  if (!root) {
    if (held('pending')) return
    root = { creation: receipt }
    apps.set(name, root)
    result.applicationId = name
  }
  if (!root.source) {
    if (held('application')) return
    root.source = p.registerTemplateRepository(name, approved.imagePath, plan.source.template)
    state.githubRepositories.push({ fullName: `acme/${name}`, private: true, defaultBranch: 'main' })
    result.sourceRepositoryId = root.source.id
  }
  if (!root.stack) {
    if (held('source')) return
    const conflict = p.takeStackConflict(name)
    if (conflict) {
      return p.error(409, 'conflict', conflict.message, conflict.reason ? { reason: conflict.reason } : undefined)
    }
    root.stack = p.registerStack(name, { ...plan.stack, source: { ...plan.stack.source, sourceRepositoryId: root.source.id } })
    result.stackId = root.stack.id
    // Install the private policy in the same synchronous write as the Stack,
    // before advance() can expose any URL. Never use the default Public policy.
    state.access.set(p.webId(root.stack), {
      value: { mode: 'Authenticated', authorization: { defaultAction: 'Allow', ruleCount: 0, external: { appInstallation: plan.authorizer, path: '/authz' } } },
      pendingReads: 0,
    })
  }
  if (held('stack') || held('access')) return
  checkpoint(p, result, 'ready')
}

function creation(p: Platform, subject: string, action: Action, target: string, key: string, body: unknown) {
  const { receipts } = p.state().lifecycle
  let receipt: Receipt | undefined
  let replayed = false
  if (action === 'execute') {
    const parsed = lifecycleExecution.safeParse(body)
    if (!parsed.success) return p.error(400, 'invalid_argument', 'Invalid lifecycle execution')
    const input = parsed.data
    const id = operationId(p, subject, key, 'create')
    receipt = receipts.get(id)
    const hash = digest(input)
    if (receipt) {
      if (receipt.requestHash !== hash) return p.error(409, 'idempotency_conflict', 'Idempotency-Key already used with another request')
      replayed = true
    } else {
      if (input.fingerprint !== planFingerprint(p, subject, input.plan)) return p.error(409, 'conflict', 'The creation plan changed; validate it again')
      receipt = begin(p, id, 'applicationLifecycle.create', subject, hash)
      receipt.plan = input.plan
    }
  } else {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) return p.error(400, 'invalid_argument', 'A continuation takes no input')
    receipt = receipts.get(target)
    if (!receipt || receipt.subject !== subject) return p.error(404, 'not_found', 'Execution not found')
  }
  if (!receipt.plan) return p.error(409, 'conflict', 'Only a creation can be resumed or cancelled here')
  const failure = advanceCreation(p, receipt, receipt.plan, action === 'cancel')
  if (failure) {
    if (receipt.result.stage !== 'cancelling') checkpoint(p, receipt.result, 'blocked')
    return failure
  }
  return accepted(p, receipt.result, action, replayed)
}

function inventory(p: Platform, name: string, root: Root, stack: MockStack, detach: boolean): z.infer<typeof retirementPlan> {
  const state = p.state()
  const { settings } = state.lifecycle
  const web = p.webId(stack), db = p.dbId(stack)
  const remove = [`ApplicationStack/${stack.id}`, `HTTPPublish/${web}`, `Component/${web}`, `Component/${db}`]
  const retain = ['Project domain and certificates']
  const owned = detach ? retain : remove
  owned.push(`Application/${name}`, 'Application authority bindings')
  if (root.source) {
    owned.push(`ApplicationSourceRepository/${root.source.id}`)
    retain.push(`External code for ${root.source.id}`)
  }
  const blockers: string[] = []
  if (root.creation.result.stage !== 'ready') blockers.push('Finish creating the Application before retirement.')
  const blocker = graphBlocker(p, name, root)
  if (blocker) blockers.push(blocker)
  if (settings.retireBlocker) blockers.push(settings.retireBlocker)
  const databases: NonNullable<z.infer<typeof retirementPlan>['databases']> = []
  if (settings.unverifiedWithBackupPolicy) {
    // The schedule stays, but it is not proof of a surviving copy or a retention period.
    retain.push(`ComponentBackupPolicy/${db}`)
    blockers.push('Database protection, retention period or Project custody is unverified; ask a database administrator to resolve it.')
    databases.push({
      componentId: db, protection: 'unverified', custodian: 'unknown',
      restore: 'unavailable', costEstimate: 'unknown', reason: 'backupPolicyPresent',
    })
  } else if (settings.finalSnapshotPreview) {
    // Omit the estimate independently of blockers to exercise the Console's own confirmation gate.
    const { retentionDays, estimatedMonthlyCents } = settings.finalSnapshotPreview
    retain.push(`Database/${db}: final snapshot required, retained for ${retentionDays} days`)
    databases.push({
      componentId: db, protection: 'finalSnapshot', custodian: 'platform', retentionSeconds: retentionDays * 86_400,
      restore: 'available', costEstimate: 'estimated', estimatedMonthlyCents,
    })
  } else {
    const hours = (settings.retainDays ?? 7) * 24
    retain.push(`Database/${db}: Project retains for ${hours}h0m0s`)
    databases.push({
      componentId: db, protection: 'retainedTenant', custodian: 'project', retentionSeconds: hours * 3600,
      restore: 'unavailable', costEstimate: 'unknown', reason: 'recoveryUnsupported',
    })
  }
  const plan = { remove: remove.sort(), retain: retain.sort(), blockers, databases }
  // Include identities and desired configuration, not build or serving status.
  const fingerprint = digest([root.creation.result.operation.id, root.source?.createdAt, stack.host, stack.publishPath, stack.env,
    state.access.get(web)?.value, detach, plan])
  return { ...plan, fingerprint }
}

function retirement(p: Platform, subject: string, action: Action, name: string, key: string, body: unknown) {
  const { apps, receipts, settings } = p.state().lifecycle
  const root = apps.get(name)
  if (p.state().accessForbidden || (!mockLifecycleAccess().canManageProject && (root?.admin ?? root?.creation.subject) !== subject)) {
    return p.error(403, 'forbidden', 'Application management and publication permission are required')
  }
  const parsed = (action === 'preview' ? retirementInput : retirementRequest).safeParse(body)
  if (!parsed.success) return p.error(400, 'invalid_argument', 'Invalid retirement request')
  const { stackId, detachOnly = false } = parsed.data
  const kind = detachOnly ? 'detach' : 'retire'
  if (!('fingerprint' in parsed.data)) {
    if (!root?.stack || root.stack.id !== stackId) return p.error(404, 'not_found', 'No lifecycle Stack for this Application')
    if (root.retiring) return p.error(409, 'conflict', 'Application retirement already in progress')
    return p.json(inventory(p, name, root, root.stack, detachOnly))
  }
  if (settings.finalSnapshotPreview) {
    return p.error(412, 'failed_precondition', 'Final snapshot fixture supports previews only.', { reason: 'retirement_blocked' })
  }
  const id = operationId(p, subject, key, kind, name)
  const hash = digest([stackId, detachOnly, parsed.data.fingerprint])
  let receipt = receipts.get(id)
  const replayed = !!receipt
  if (receipt) {
    if (receipt.requestHash !== hash) return p.error(409, 'idempotency_conflict', 'Idempotency-Key already used with another request')
    if (receipt.result.stage === 'deleted' || receipt.result.operation.reason === 'retirement_aborted') return accepted(p, receipt.result, action, true)
  }
  if (!root?.stack || root.stack.id !== stackId) return p.error(404, 'not_found', 'No lifecycle Stack for this Application')
  if (root.retiring && root.retiring !== receipt?.result.operation.id) return p.error(409, 'conflict', 'Application retirement already in progress')
  const plan = inventory(p, name, root, root.stack, detachOnly)
  if (plan.blockers.length || plan.fingerprint !== parsed.data.fingerprint) {
    if (receipt) checkpoint(p, receipt.result, 'blocked')
    return plan.blockers.length
      ? p.error(412, 'failed_precondition', plan.blockers[0], { reason: 'retirement_blocked' })
      : p.error(409, 'conflict', 'Application resources changed; review a new retirement plan.')
  }
  if (!receipt) {
    receipt = begin(p, id, `applicationLifecycle.${kind}`, subject, hash)
    receipt.result.applicationId = name
    receipt.result.stackId = stackId
    receipt.result.retirement = plan
    root.retiring = id
  }
  if (settings.abortRetire) {
    delete settings.abortRetire
    checkpoint(p, receipt.result, 'blocked')
    receipt.result.operation.reason = 'retirement_aborted'
    delete root.retiring
  } else if (settings.holdRetire) {
    delete settings.holdRetire
    checkpoint(p, receipt.result, 'deleting')
  } else {
    removeGraph(p, name, root, detachOnly)
    delete root.retiring
    checkpoint(p, receipt.result, 'deleted')
  }
  return accepted(p, receipt.result, action, replayed)
}

export function mockLifecycleRoutes(p: Platform): MockRoute[] {
  const routes: MockRoute[] = [['POST', /^\/api\/v1\/__mock\/lifecycle$/, async (_, request) => {
    const input = controls.safeParse(await request.json().catch(() => null))
    if (!input.success) return p.error(400, 'invalid_argument', 'Invalid lifecycle controls')
    p.state().lifecycle.settings = input.data
    return p.json(input.data)
  }], ['POST', /^\/api\/v1\/__mock\/lifecycle-admin$/, async (_, request) => {
    const input = z.strictObject({ application: z.string().min(1), personId: z.string().min(1) }).safeParse(await request.json().catch(() => null))
    if (!input.success) return p.error(400, 'invalid_argument', 'Invalid Application Admin succession')
    const root = p.state().lifecycle.apps.get(input.data.application)
    const subject = mockPersonSubject(input.data.personId)
    if (!root || !subject) return p.error(400, 'invalid_argument', 'Invalid Application Admin succession')
    root.admin = subject
    return p.json(input.data)
  }]]
  for (const action of Object.keys(lifecycleRoutes) as Action[]) {
    const route = lifecycleRoutes[action]
    const pattern = new RegExp(`^${route.path.replace(/\{\w+\}/g, '([^/]+)')}$`)
    routes.push([route.method, pattern, async ([, projectId, target], request, url) => {
      const payload = request.method === 'POST' ? await request.text() : ''
      let body: unknown = {}
      if (payload) {
        try {
          body = JSON.parse(payload)
        } catch {
          return p.error(400, 'invalid_argument', 'Invalid lifecycle JSON')
        }
      }
      const access = mockLifecycleAccess()
      const subject = mockSubject()
      if (projectId !== p.projectId || !access.member || !subject) return p.error(403, 'forbidden', 'Project membership is required')
      if (url.search) return p.error(400, 'invalid_argument', 'Application lifecycle does not accept query parameters')
      if (action === 'read') {
        const receipt = p.state().lifecycle.receipts.get(target)
        return receipt?.subject === subject ? p.json(receipt.result) : p.error(404, 'not_found', 'Execution not found')
      }
      if (p.state().role === 'Viewer') return p.error(403, 'forbidden', 'Viewer cannot write applications')
      const key = request.headers.get('Idempotency-Key')?.trim() ?? ''
      if (route.successStatus === 202 && !key) return p.error(400, 'invalid_argument', 'Idempotency-Key is required')
      if (action === 'preview' || action === 'retire') return retirement(p, subject, action, target, key, body)
      if (!access.canCreateApps) return p.error(403, 'forbidden', 'application.create is required')
      if (action === 'validate') {
        const parsed = lifecyclePlan.safeParse(body)
        if (!parsed.success) return p.error(400, 'invalid_argument', 'Invalid private catalog plan')
        const approved = admission(p, parsed.data)
        if (approved instanceof Response) return approved
        const { source, stack, authorizer } = parsed.data
        return p.json({
          fingerprint: planFingerprint(p, subject, parsed.data),
          conditions: {
            templateId: stack.templateId, templateRef: source.template.ref, repositoryNamespace: approved.resolved.repositoryNamespace,
            repositoryName: source.destination.repositoryName, destinationRevision: approved.resolved.revision, branchId: stack.branch.id,
            hostname: `${stack.publish.subdomain}.${stack.publish.customDomain}`, database: 'postgresql', access: 'Authenticated', authorizer,
          },
        } satisfies z.infer<typeof lifecycleValidation>)
      }
      return creation(p, subject, action, target, key, body)
    }])
  }
  return routes
}
