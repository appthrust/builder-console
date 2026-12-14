import type { z } from 'zod'
import type { SourceRepositoryRequest, StackRequest } from '../model/contracts/catalog'
import { meContract } from './contracts/console/me'
import {
  continueLifecycleContract, executeLifecycleContract, planRetirementContract, readLifecycleContract,
  retireApplicationContract, validateLifecycleContract,
} from './contracts/platform/lifecycle'
import {
  type lifecycleExecution, lifecycleInputs, type lifecycleResult, type lifecycleValidation, type retirementInput, retirementPlan, type retirementRequest,
} from './contracts/platform/lifecycle-router'
import { apiGateway, type ApiGateway } from './gateway'

// Catalog builders return the general create requests. The lifecycle boundary
// accepts only their private template subset, without an existing source ID.
export interface LifecyclePlan {
  source: SourceRepositoryRequest
  stack: Omit<StackRequest, 'source' | 'publish'> & {
    source: { kind: 'application-source-repository' }
    publish?: NonNullable<StackRequest['publish']> & { access?: { mode: 'Authenticated' } }
  }
  authorizer: 'builder-console'
}
export type LifecycleValidation = z.infer<typeof lifecycleValidation>
export type LifecycleExecution = Omit<z.infer<typeof lifecycleExecution>, 'plan'> & { plan: LifecyclePlan }
export type LifecycleResult = z.infer<typeof lifecycleResult>
export type RetirementInput = z.infer<typeof retirementInput>
export type RetirementPlan = z.infer<typeof retirementPlan>
export type RetirementRequest = z.infer<typeof retirementRequest>

/** Database details a stored retirement kept, read with Platform's own schema; undefined when they do not fit it. */
export function readStoredDatabases(value: unknown): RetirementPlan['databases'] {
  return retirementPlan.shape.databases.safeParse(value).data
}

export interface LifecycleApi {
  consoleRequiresDepartment(projectId: string): Promise<boolean>
  validate(projectId: string, plan: LifecyclePlan): Promise<LifecycleValidation>
  execute(projectId: string, request: LifecycleExecution, idempotencyKey: string): Promise<LifecycleResult>
  read(projectId: string, id: string): Promise<LifecycleResult>
  resume(projectId: string, id: string, idempotencyKey: string): Promise<LifecycleResult>
  cancel(projectId: string, id: string, idempotencyKey: string): Promise<LifecycleResult>
  planRetirement(projectId: string, app: string, request: RetirementInput): Promise<RetirementPlan>
  retire(projectId: string, app: string, request: RetirementRequest, idempotencyKey: string): Promise<LifecycleResult>
}

// OpenAPILink serializes inputs but does not parse them. Do not send arbitrary
// stored fields or expose their contents via a validation exception.
function validated<D>(schema: z.ZodType<D>, input: unknown): D {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new TypeError('Invalid application lifecycle request')
  return parsed.data
}

const headers = (key: string) => ({ 'Idempotency-Key': key })

export function createLifecycleApi(gateway: ApiGateway): LifecycleApi {
  const continuation = async (action: 'resume' | 'cancel', projectId: string, id: string, key: string) => {
    const input = validated(lifecycleInputs.continuation, { params: { projectId, id }, headers: headers(key) })
    return gateway.platform(continueLifecycleContract(action, projectId, id), input)
  }
  return {
    async consoleRequiresDepartment(projectId) {
      const me = await gateway.console(meContract, undefined)
      if (me.projectId !== projectId) throw new Error('The Console answered for another project')
      return me.requireDepartment
    },
    async validate(projectId, body) {
      const input = validated(lifecycleInputs.validate, { params: { projectId }, body })
      return gateway.platform(validateLifecycleContract(input.body), input)
    },
    async execute(projectId, body, key) {
      const input = validated(lifecycleInputs.execute, { params: { projectId }, headers: headers(key), body })
      return gateway.platform(executeLifecycleContract(projectId), input)
    },
    async read(projectId, id) {
      const input = validated(lifecycleInputs.read, { projectId, id })
      return gateway.platform(readLifecycleContract(projectId, id), input)
    },
    resume: (projectId, id, key) => continuation('resume', projectId, id, key),
    cancel: (projectId, id, key) => continuation('cancel', projectId, id, key),
    async planRetirement(projectId, app, body) {
      const input = validated(lifecycleInputs.preview, { params: { projectId, app }, body })
      return gateway.platform(planRetirementContract, input)
    },
    async retire(projectId, app, body, key) {
      const input = validated(lifecycleInputs.retire, { params: { projectId, app }, headers: headers(key), body })
      return gateway.platform(retireApplicationContract(projectId, app, input.body), input)
    },
  }
}

export const lifecycleApi = createLifecycleApi(apiGateway)
