// Application IAM operations (Platform API, platform-api-router-application-access.ts):
// the app's audience policy, its users, guest invitations and access requests,
// managed per app (access:manage, checked by the Platform on every call), and
// the person's own request for a target origin (no Project membership needed).
// Readers reuse the canonical leaf shapes:
// - every state is an open value: an unknown request, invitation or user kind
//   never reads as granted, pending or a guest;
// - lists are `{data, nextCursor?}`; a write's answer is its `resource`;
// - the policy ETag is kept unquoted, as the Platform writes it.
import {
  ApplicationAccessRequest,
  ApplicationAccessUser,
  ApplicationAudiencePolicy,
  ApplicationInvitation,
  MyApplicationAccessRequest,
} from '@appthrust/api-schema/platform-api'
import { z } from 'zod'
import { openEnum, selectVariant } from '../../boundary'
import { platformContract } from '../define'
import {
  accessUserKinds,
  audienceRequestStates,
  invitationStates,
  myRequestStates,
  type AccessUser,
  type AudienceInvitation,
  type AudiencePolicyView,
  type AudienceRequest,
  type MyAudienceRequest,
  type Page,
} from '../../../model/application-iam'

const A = '/api/v1/projects/{projectId}/applications/{app}'
const MINE = '/api/v1/application-access-requests'

const resourceOf = <D>(reader: z.ZodType<D>) => z.object({ resource: reader }).transform(({ resource }) => resource)
const pageOf = <D>(reader: z.ZodType<D>): z.ZodType<Page<D>> => z.object({ data: z.array(reader), nextCursor: z.string().min(1).optional() })
  .transform(({ data, nextCursor }) => (nextCursor ? { data, nextCursor } : { data }))

const policyReader: z.ZodType<AudiencePolicyView> = ApplicationAudiencePolicy.strip()
export const userReader: z.ZodType<AccessUser> = ApplicationAccessUser.strip().extend({ kind: openEnum(accessUserKinds) })
export const requestReader: z.ZodType<AudienceRequest> = ApplicationAccessRequest.strip().extend({ state: openEnum(audienceRequestStates) })
export const invitationReader: z.ZodType<AudienceInvitation> = ApplicationInvitation.strip().extend({ state: openEnum(invitationStates) })
const absentMine = z.object({ exists: z.literal(false) }).transform((): MyAudienceRequest => ({ exists: false }))
// The canonical shape carries a refinement (a hidden target has nothing else), so it is not extended: its fields are reused.
const existingMine = z.object({ ...MyApplicationAccessRequest.shape, exists: z.literal(true), state: openEnum(myRequestStates) })
export const myRequestReader: z.ZodType<MyAudienceRequest> = selectVariant([absentMine, existingMine], (input) =>
  typeof input === 'object' && input !== null && 'exists' in input && input.exists === false ? absentMine : existingMine,
)

export const getAudiencePolicyContract = platformContract({
  operationId: 'platformApiGetApplicationAudiencePolicy', method: 'GET', routeTemplate: `${A}/access/audience-policy`,
  successStatuses: [200], reader: policyReader,
})
export const updateAudiencePolicyContract = platformContract({
  operationId: 'platformApiUpdateApplicationAudiencePolicy', method: 'PUT', routeTemplate: `${A}/access/audience-policy`,
  successStatuses: [200, 202], reader: resourceOf(policyReader),
})
export const listAccessUsersContract = platformContract({
  operationId: 'platformApiListApplicationAccessUsers', method: 'GET', routeTemplate: `${A}/access/users`,
  successStatuses: [200], reader: pageOf(userReader),
})
export const renewGuestContract = platformContract({
  operationId: 'platformApiRenewApplicationGuest', method: 'POST', routeTemplate: `${A}/access/guests/{id}/renew`,
  successStatuses: [200, 202], reader: resourceOf(userReader),
})
export const revokeGuestContract = platformContract({
  operationId: 'platformApiRevokeApplicationGuest', method: 'POST', routeTemplate: `${A}/access/guests/{id}/revoke`,
  successStatuses: [200, 202], reader: resourceOf(userReader),
})
export const listAccessRequestsContract = platformContract({
  operationId: 'platformApiListApplicationAccessRequests', method: 'GET', routeTemplate: `${A}/access/requests`,
  successStatuses: [200], reader: pageOf(requestReader),
})
export const approveAccessRequestContract = platformContract({
  operationId: 'platformApiApproveApplicationAccessRequest', method: 'POST', routeTemplate: `${A}/access/requests/{id}/approve`,
  successStatuses: [200, 202], reader: resourceOf(requestReader),
})
export const declineAccessRequestContract = platformContract({
  operationId: 'platformApiDeclineApplicationAccessRequest', method: 'POST', routeTemplate: `${A}/access/requests/{id}/decline`,
  successStatuses: [200], reader: resourceOf(requestReader),
})
export const listInvitationsContract = platformContract({
  operationId: 'platformApiListApplicationInvitations', method: 'GET', routeTemplate: `${A}/access/invitations`,
  successStatuses: [200], reader: pageOf(invitationReader),
})
export const createInvitationContract = platformContract({
  operationId: 'platformApiCreateApplicationInvitation', method: 'POST', routeTemplate: `${A}/access/invitations`,
  successStatuses: [200, 201], reader: resourceOf(invitationReader),
})
export const cancelInvitationContract = platformContract({
  operationId: 'platformApiCancelApplicationInvitation', method: 'POST', routeTemplate: `${A}/access/invitations/{id}/cancel`,
  successStatuses: [200, 202], reader: resourceOf(invitationReader),
})
export const getMyAccessRequestContract = platformContract({
  operationId: 'platformApiGetMyApplicationAccessRequest', method: 'GET', routeTemplate: `${MINE}/mine`,
  successStatuses: [200], reader: myRequestReader,
})
export const submitAccessRequestContract = platformContract({
  operationId: 'platformApiSubmitApplicationAccessRequest', method: 'POST', routeTemplate: MINE,
  successStatuses: [200, 201, 202], reader: resourceOf(requestReader),
})
export const withdrawAccessRequestContract = platformContract({
  operationId: 'platformApiWithdrawApplicationAccessRequest', method: 'POST', routeTemplate: `${MINE}/{id}/withdraw`,
  successStatuses: [200], reader: resourceOf(requestReader),
})
