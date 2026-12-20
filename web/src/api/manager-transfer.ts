import { apiGateway } from './gateway'
import { managerCandidatesContract, managerOptionsContract, managerTransferContract } from './contracts/platform/manager-transfer'
import type { ManagerTransfer } from './contracts/platform/manager-transfer'

export type { ManagerGrant } from './contracts/platform/manager-transfer'

export function listTransferableManagers(projectId: string, app: string) {
  return apiGateway.platform(managerOptionsContract(projectId, app), { id: projectId, app })
}

export function searchTransferCandidates(projectId: string, app: string, email: string) {
  return apiGateway.platform(managerCandidatesContract(email), { id: projectId, app, email })
}

export async function transferManager(input: ManagerTransfer): Promise<void> {
  const { projectId, app, binding, successor } = input
  const { name, projectUid, applicationUid, bindingUid, resourceVersion, previous } = binding
  await apiGateway.platform(managerTransferContract(input), {
    id: projectId, app, name, projectUid, applicationUid, bindingUid, resourceVersion,
    previous: { issuer: previous.issuer, subject: previous.subject },
    successor: { issuer: successor.issuer, subject: successor.subject },
  })
}
