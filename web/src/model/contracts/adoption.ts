// First-manager adoption values that arrive through the response boundary
// (api/contracts/platform/application-adoption.ts), derived from the published
// Platform contract (`@appthrust/api-schema`): coverage, the authority binding
// asked for and read back, identity profiles, Platform groups and an
// Application's use-plane role bindings.
import type { InferContractRouterInputs, InferContractRouterOutputs } from '@orpc/contract'
import type { platformApiRouter } from '@appthrust/api-schema/platform-api-router'

type Outputs = InferContractRouterOutputs<typeof platformApiRouter>
type Inputs = InferContractRouterInputs<typeof platformApiRouter>

export type AuthorityCoverage = Outputs['platformApiGetApplicationAuthorityCoverage']
export type CoverageApplication = AuthorityCoverage['applications'][number]
/** A Platform suggestion for the first manager; never a grant. */
export type AdoptionCandidate = CoverageApplication['candidates'][number]
export type CandidateStrength = AdoptionCandidate['strength']
export type PlatformUser = AdoptionCandidate['subject']
/** A subject an authority binding may name: a verified user or a Platform group. */
export type BindingSubject = NonNullable<Inputs['platformApiCreateApplicationAuthorityBinding']['subjects']>[number]
export type AuthorityBinding = Outputs['platformApiCreateApplicationAuthorityBinding']
export type IdentityProfile = Outputs['platformApiSearchIdentities'][number]
export type PlatformGroup = Outputs['platformApiListGroups'][number]
/** An Application's use-plane (ApplicationRoleBinding) bindings, as the access manager reads them. */
export type UseRoleBindings = Outputs['platformApiListApplicationRoleBindings']
export type UseRoleBinding = UseRoleBindings['bindings'][number]
