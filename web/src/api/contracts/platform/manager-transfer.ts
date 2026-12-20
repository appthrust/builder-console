import { platformApiRouter } from '@appthrust/api-schema/platform-api-router'
import type { PlatformUser } from '../../../model/contracts/adoption'
import { platformContract } from '../define'

type User = Pick<PlatformUser, 'issuer' | 'subject'>
export interface ManagerGrant {
  name: string
  projectUid: string
  applicationUid: string
  bindingUid: string
  resourceVersion: string
  previous: User
}
export interface ManagerTransfer {
  projectId: string
  app: string
  binding: ManagerGrant
  successor: User
}

const options = platformApiRouter.platformApiListManagerTransferOptions['~orpc'].outputSchema
const receipt = platformApiRouter.platformApiTransferApplicationManager['~orpc'].outputSchema
const candidates = platformApiRouter.platformApiListManagerTransferCandidates['~orpc'].outputSchema
if (!options || !receipt || !candidates) throw new Error('Application handover response schemas are required')
const bindings = '/api/v1/projects/{id}/applications/{app}/authority-bindings'

export const managerCandidatesContract = (email: string) => platformContract({
  operationId: 'platformApiListManagerTransferCandidates', method: 'GET', routeTemplate: `${bindings}/transfer-candidates`,
  successStatuses: [200],
  reader: candidates.refine(rows => rows.every(row => row.email.toLowerCase() === email.trim().toLowerCase())),
})

export const managerOptionsContract = (projectId: string, app: string) => platformContract({
  operationId: 'platformApiListManagerTransferOptions', method: 'GET', routeTemplate: `${bindings}/transfer-options`,
  successStatuses: [200],
  reader: options.refine(rows => rows.every(row => row.projectId === projectId && row.application === app &&
    row.applicationUid === rows[0]?.applicationUid && row.projectUid === rows[0]?.projectUid))
    .transform(rows => rows.map(({ name, projectUid, applicationUid, uid, resourceVersion, subjects }): ManagerGrant => {
      const { issuer, subject } = subjects[0]!
      return { name, projectUid, applicationUid, bindingUid: uid, resourceVersion, previous: { issuer, subject } }
    })),
})

export const managerTransferContract = ({ projectId, app, binding, successor }: ManagerTransfer) => platformContract({
  operationId: 'platformApiTransferApplicationManager', method: 'PUT', routeTemplate: `${bindings}/{name}/transfer`,
  successStatuses: [200],
  reader: receipt.refine(row => row.projectId === projectId && row.application === app &&
    row.name === binding.name && row.projectUid === binding.projectUid && row.applicationUid === binding.applicationUid &&
    row.uid === binding.bindingUid && row.resourceVersion !== binding.resourceVersion &&
    row.subjects[0]?.issuer === successor.issuer && row.subjects[0]?.subject === successor.subject),
})
