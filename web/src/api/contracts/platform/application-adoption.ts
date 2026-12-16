// First-manager adoption (application-adoption 03 §5) read with the published
// Platform contract (`@appthrust/api-schema` 0.1.10): coverage, the binding
// create and its read-back, identity lookups, Platform groups and an
// Application's use-plane role bindings. A value outside the published contract
// (a new candidate strength, say) is refused, never read as something known.
// A create answer is a success only when it is the binding asked for.
import { platformApiRouter as routes } from '@appthrust/api-schema/platform-api-router'
import { platformContract } from '../define'
import { sameSubjects } from '../../../model/application-adoption'
import type { BindingSubject } from '../../../model/contracts/adoption'

/** The published output schema of one route; every route used here declares one. */
function published<S>(schema: S | undefined): S {
  if (!schema) throw new Error('the published Platform route declares no output schema')
  return schema
}

const coverageWire = published(routes.platformApiGetApplicationAuthorityCoverage['~orpc'].outputSchema)
const bindingWire = published(routes.platformApiCreateApplicationAuthorityBinding['~orpc'].outputSchema)

export const authorityCoverageContract = (projectId: string) => platformContract({
  operationId: 'platformApiGetApplicationAuthorityCoverage', method: 'GET', routeTemplate: '/api/v1/projects/{id}/application-authority-coverage',
  successStatuses: [200], reader: coverageWire.refine((coverage) => coverage.projectId === projectId, { path: ['projectId'] }),
})

export const createAuthorityBindingContract = (app: string, name: string, asked: { projectId: string; role: string; subjects: readonly BindingSubject[] }) => platformContract({
  operationId: 'platformApiCreateApplicationAuthorityBinding', method: 'POST', routeTemplate: '/api/v1/projects/{id}/applications/{app}/authority-bindings',
  successStatuses: [201],
  reader: bindingWire.refine((binding) =>
    binding.projectId === asked.projectId && binding.application === app && binding.name === name && binding.role === asked.role
    && sameSubjects(binding.subjects, asked.subjects), { path: ['name'] }),
})

export const listAuthorityBindingsContract = platformContract({
  operationId: 'platformApiListApplicationAuthorityBindings', method: 'GET', routeTemplate: '/api/v1/projects/{id}/applications/{app}/authority-bindings',
  successStatuses: [200], reader: published(routes.platformApiListApplicationAuthorityBindings['~orpc'].outputSchema),
})

export const searchIdentitiesContract = platformContract({
  operationId: 'platformApiSearchIdentities', method: 'GET', routeTemplate: '/api/v1/identity/search',
  successStatuses: [200], reader: published(routes.platformApiSearchIdentities['~orpc'].outputSchema),
})

export const resolveIdentityProfilesContract = platformContract({
  operationId: 'platformApiResolveIdentityProfiles', method: 'POST', routeTemplate: '/api/v1/identity/profiles',
  successStatuses: [200], reader: published(routes.platformApiResolveIdentityProfiles['~orpc'].outputSchema).transform(({ profiles }) => profiles),
})

export const listPlatformGroupsContract = platformContract({
  operationId: 'platformApiListGroups', method: 'GET', routeTemplate: '/api/v1/groups',
  successStatuses: [200], reader: published(routes.platformApiListGroups['~orpc'].outputSchema),
})

export const listUseRoleBindingsContract = platformContract({
  operationId: 'platformApiListApplicationRoleBindings', method: 'GET', routeTemplate: '/api/v1/projects/{projectId}/applications/{app}/role-bindings',
  successStatuses: [200], reader: published(routes.platformApiListApplicationRoleBindings['~orpc'].outputSchema),
})
