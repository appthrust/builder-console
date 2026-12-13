// Bind a receipt to this request *inside* the response boundary. A mismatched
// 202 is an unconfirmed write, not a result a caller can persist or resume.
import type { z } from 'zod'
import { platformContract } from '../define'
import { type lifecyclePlan, lifecycleResult, lifecycleRoutes as routes, lifecycleValidation, retirementPlan, type retirementRequest } from './lifecycle-router'

type Route = (typeof routes)[keyof typeof routes]
type Receipt = z.infer<typeof lifecycleResult>

function contract<R extends Route, D>(route: R, reader: z.ZodType<D>) {
  return platformContract<R['operationId'], D>({
    operationId: route.operationId, method: route.method, routeTemplate: route.path, successStatuses: [route.successStatus], reader,
  })
}

function receiptFor(projectId: string, matches: (receipt: Receipt) => boolean) {
  return lifecycleResult.refine((receipt) => receipt.operation.resource.projectId === projectId && matches(receipt), { path: ['operation'] })
}

export function validateLifecycleContract({ source, stack }: z.infer<typeof lifecyclePlan>) {
  return contract(routes.validate, lifecycleValidation.refine(({ conditions }) =>
    conditions.templateId === stack.templateId && conditions.templateRef === source.template.ref
    && conditions.repositoryName === source.destination.repositoryName && conditions.destinationRevision === source.destinationRevision
    && conditions.branchId === stack.branch.id && conditions.hostname === `${stack.publish.subdomain}.${stack.publish.customDomain}`,
  { path: ['conditions'] }))
}

export const planRetirementContract = contract(routes.preview, retirementPlan)

export function executeLifecycleContract(projectId: string) {
  return contract(routes.execute, receiptFor(projectId, ({ operation }) => operation.type === 'applicationLifecycle.create'))
}

export function readLifecycleContract(projectId: string, id: string) {
  return contract(routes.read, receiptFor(projectId, ({ operation }) => operation.id === id))
}

export function continueLifecycleContract(action: 'resume' | 'cancel', projectId: string, id: string) {
  return contract(routes[action], receiptFor(projectId, ({ operation }) => operation.id === id && operation.type === 'applicationLifecycle.create'))
}

export function retireApplicationContract(projectId: string, app: string, input: z.infer<typeof retirementRequest>) {
  const type = input.detachOnly ? 'applicationLifecycle.detach' : 'applicationLifecycle.retire'
  return contract(routes.retire, receiptFor(projectId, (receipt) => receipt.operation.type === type && receipt.applicationId === app
    && receipt.stackId === input.stackId && receipt.retirement?.fingerprint === input.fingerprint))
}
