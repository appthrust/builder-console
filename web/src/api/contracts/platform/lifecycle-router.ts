// Reuse the Platform plan and keep only Console's narrower receipt checks.
import {
  ApplicationLifecyclePlan,
  DnsLabelName,
  ProjectChildParams,
  ProjectScopedParams,
  PublicOperation,
} from '@appthrust/api-schema/platform-api'
import { z } from 'zod'

const nonblank = z.string().regex(/\S/)
const authenticated = z.literal('Authenticated')
export const lifecyclePlan = ApplicationLifecyclePlan

// Approval conditions are a Platform answer, never evidence supplied by the caller.
const fingerprintOnly = z.strictObject({ fingerprint: nonblank })
export const lifecycleValidation = fingerprintOnly.extend({
  conditions: z.strictObject({
    templateId: nonblank, templateRef: nonblank, repositoryNamespace: nonblank, repositoryName: DnsLabelName,
    destinationRevision: lifecyclePlan.shape.source.shape.destinationRevision, branchId: DnsLabelName, hostname: nonblank,
    database: z.literal('postgresql'), access: authenticated, authorizer: lifecyclePlan.shape.authorizer,
  }),
})
export const lifecycleExecution = fingerprintOnly.extend({ plan: lifecyclePlan, clientRequestId: z.string().trim().min(1).max(128) })
export const retirementInput = z.strictObject({ stackId: DnsLabelName, detachOnly: z.boolean().optional() })
export const retirementRequest = retirementInput.extend(fingerprintOnly.shape)
export const retirementPlan = fingerprintOnly.extend({
  remove: z.array(nonblank), retain: z.array(nonblank), blockers: z.array(nonblank),
  databases: z.array(z.strictObject({
    componentId: DnsLabelName,
    protection: z.enum(['unverified', 'retainedTenant', 'finalSnapshot']),
    custodian: z.enum(['unknown', 'project', 'tenant', 'platform']),
    retentionSeconds: z.number().int().positive().optional(),
    restore: z.enum(['unavailable', 'available']),
    costEstimate: z.enum(['unknown', 'included', 'estimated']),
    estimatedMonthlyCents: z.number().int().nonnegative().optional(),
    reason: z.enum(['protectionUnverified', 'recoveryUnsupported', 'backupPolicyPresent']).optional(),
  })).optional(),
})

// Operation IDs are opaque path segments. Keep Go's UTC strings intact (a Date
// would discard sub-millisecond precision). Never carry private request data.
const operation = PublicOperation.pick({ createdAt: true, updatedAt: true, replayed: true }).extend({
  id: DnsLabelName,
  type: z.enum(['applicationLifecycle.create', 'applicationLifecycle.retire', 'applicationLifecycle.detach']),
  state: PublicOperation.shape.state.exclude(['accepted']),
  // Only the reason this client acts on is kept: a retirement Platform called off and compensated before it committed.
  // Any other reason (or none) reads as absent, so it never changes what the client does.
  reason: z.literal('retirement_aborted').optional().catch(undefined),
  writeChannel: z.literal('W'),
  resource: PublicOperation.shape.resource.pick({ applicationId: true }).extend({
    kind: z.literal('ApplicationLifecycleExecution'), id: DnsLabelName, projectId: DnsLabelName,
  }),
  links: PublicOperation.shape.links.pick({ self: true }),
})
const stage = z.enum(['pending', 'application', 'source', 'stack', 'access', 'ready', 'blocked', 'cancelling', 'cancelled', 'deleting', 'deleted'])
const stateByStage: Record<z.infer<typeof stage>, z.infer<typeof operation>['state']> = {
  pending: 'pending', application: 'running', source: 'running', stack: 'running', access: 'running', ready: 'succeeded',
  blocked: 'failed', cancelling: 'running', cancelled: 'canceled', deleting: 'running', deleted: 'succeeded',
}
export const lifecycleResult = z.strictObject({
  operation, stage, applicationId: DnsLabelName.optional(), sourceRepositoryId: DnsLabelName.optional(),
  stackId: DnsLabelName.optional(), retirement: retirementPlan.optional(),
}).refine(({ operation, stage }) => operation.state === stateByStage[stage], { path: ['operation', 'state'] })
  .refine(({ operation: { resource, id, links }, applicationId }) => resource.id === id && resource.applicationId === applicationId
    && links.self === `/api/v1/projects/${resource.projectId}/application-lifecycle/executions/${id}`, { path: ['operation'] })
  .refine(({ operation, stage, applicationId, sourceRepositoryId, stackId, retirement }) => {
    if (operation.type !== 'applicationLifecycle.create') {
      return !!applicationId && !!stackId && !!retirement && (stage === 'pending' || stage === 'blocked' || stage === 'deleting'
        || (stage === 'deleted' && retirement.blockers.length === 0))
    }
    if (retirement || stage === 'deleting' || stage === 'deleted') return false
    if ((sourceRepositoryId && !applicationId) || (stackId && !sourceRepositoryId)) return false
    if (stage === 'source') return !!applicationId
    if (stage === 'stack') return !!sourceRepositoryId
    if (stage === 'access' || stage === 'ready') return !!stackId
    return true
  })

const applicationParams = ProjectScopedParams.extend({ app: DnsLabelName })
// No empty or implicitly trimmed keys: a retry must carry exactly the caller's key.
const headers = z.strictObject({ 'Idempotency-Key': z.string().regex(/^[\x21-\x7e][\x20-\x7e]*$/).refine((key) => key === key.trim()) })
export const lifecycleInputs = {
  validate: z.strictObject({ params: ProjectScopedParams, body: lifecyclePlan }),
  execute: z.strictObject({ params: ProjectScopedParams, headers, body: lifecycleExecution }),
  read: ProjectChildParams,
  continuation: z.strictObject({ params: ProjectChildParams, headers }),
  preview: z.strictObject({ params: applicationParams, body: retirementInput }),
  retire: z.strictObject({ params: applicationParams, headers, body: retirementRequest }),
}

const lifecycle = '/api/v1/projects/{projectId}/application-lifecycle'
const application = '/api/v1/projects/{projectId}/applications/{app}'
const post = { method: 'POST', inputStructure: 'detailed' } as const
export const lifecycleRoutes = {
  validate: { ...post, operationId: 'platformApiValidateApplicationLifecycle', path: `${lifecycle}/validations`, successStatus: 200 },
  execute: { ...post, operationId: 'platformApiExecuteApplicationLifecycle', path: `${lifecycle}/executions`, successStatus: 202 },
  read: { method: 'GET', operationId: 'platformApiGetApplicationLifecycleExecution', path: `${lifecycle}/executions/{id}`, successStatus: 200 },
  resume: { ...post, operationId: 'platformApiResumeApplicationLifecycleExecution', path: `${lifecycle}/executions/{id}/resume`, successStatus: 202 },
  cancel: { ...post, operationId: 'platformApiCancelApplicationLifecycleExecution', path: `${lifecycle}/executions/{id}/cancel`, successStatus: 202 },
  preview: { ...post, operationId: 'platformApiPreviewApplicationRetirement', path: `${application}/retirement-plans`, successStatus: 200 },
  retire: { ...post, operationId: 'platformApiRetireApplication', path: `${application}/retirements`, successStatus: 202 },
} as const

export const lifecycleOperations = new Set<string>(Object.values(lifecycleRoutes).map((route) => route.operationId))
