// Adoption calls through the gateway (application-adoption §5). The write is
// one POST per Application; the binding name is fixed per Application UID, so a
// resend after a lost answer meets 409 instead of a second binding.
import { apiGateway } from './gateway'
import {
  authorityCoverageContract,
  createAuthorityBindingContract,
  listAuthorityBindingsContract,
  listPlatformGroupsContract,
  listUseRoleBindingsContract,
  resolveIdentityProfilesContract,
  searchIdentitiesContract,
} from './contracts/platform/application-adoption'
import { ADOPTION_ROLE, adoptionBindingName } from '../model/application-adoption'
import type { BindingSubject, PlatformUser } from '../model/contracts/adoption'

export const authorityCoverage = (projectId: string) => apiGateway.platform(authorityCoverageContract(projectId), { id: projectId })

export const authorityBindings = (projectId: string, app: string) => apiGateway.platform(listAuthorityBindingsContract, { id: projectId, app })

export const searchIdentities = (q: string) => apiGateway.platform(searchIdentitiesContract, { q })

export const resolveIdentityProfiles = (users: readonly PlatformUser[]) =>
  apiGateway.platform(resolveIdentityProfilesContract, { users: users.map(({ issuer, subject }) => ({ issuer, subject })) })

export const platformGroups = () => apiGateway.platform(listPlatformGroupsContract, undefined)

/** The Application's use-plane role bindings (access:manage; a Project manager always holds it). */
export const applicationUseRoles = (projectId: string, app: string) => apiGateway.platform(listUseRoleBindingsContract, { projectId, app })

/** The first Admin of one Application, bound to the UID the administrator saw (412 when it was re-created). */
export function assignFirstAdmin(projectId: string, target: { application: string; applicationUid: string }, subject: BindingSubject) {
  const name = adoptionBindingName(target.applicationUid)
  const subjects = [subject]
  return apiGateway.platform(createAuthorityBindingContract(target.application, name, { projectId, role: ADOPTION_ROLE, subjects }), {
    id: projectId, app: target.application, name, role: ADOPTION_ROLE, applicationUid: target.applicationUid, subjects,
  })
}
