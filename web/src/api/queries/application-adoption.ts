// Adoption reads (Platform API). Coverage reads the whole Project's inventory,
// so it is read on demand (page open, after each write, the reload button) and
// never polled. Identity and group lookups are stable for a visit.
import { queryOptions } from '@tanstack/react-query'
import { applicationUseRoles, authorityBindings, authorityCoverage, platformGroups, resolveIdentityProfiles, searchIdentities } from '../application-adoption'
import type { PlatformUser } from '../../model/contracts/adoption'

export const adoptionKeys = {
  coverage: (projectId: string) => ['application-adoption', projectId, 'coverage'] as const,
  bindings: (projectId: string, app: string) => ['application-adoption', projectId, 'bindings', app] as const,
  search: (q: string) => ['identity-search', q] as const,
  profiles: (users: readonly PlatformUser[]) => ['identity-profiles', ...users.map((user) => `${user.issuer} ${user.subject}`).sort()] as const,
  groups: ['platform-groups'] as const,
  useRoles: (projectId: string, app: string) => ['application-adoption', projectId, 'use-roles', app] as const,
}

const STABLE = { refetchInterval: false, staleTime: 5 * 60_000 } as const

export const coverageQuery = (projectId: string) => queryOptions({
  queryKey: adoptionKeys.coverage(projectId), queryFn: () => authorityCoverage(projectId), refetchInterval: false, refetchOnWindowFocus: false,
})

export const authorityBindingsQuery = (projectId: string, app: string) => queryOptions({
  queryKey: adoptionKeys.bindings(projectId, app), queryFn: () => authorityBindings(projectId, app), refetchInterval: false,
})

/** The Platform's identity search; a person's email resolves them (model/application-adoption `resolvePerson`). */
export const identitySearchQuery = (q: string) => queryOptions({ queryKey: adoptionKeys.search(q), queryFn: () => searchIdentities(q), ...STABLE })

/** Names for Platform candidates; display only, never evidence. */
export const identityProfilesQuery = (users: readonly PlatformUser[]) => queryOptions({
  queryKey: adoptionKeys.profiles(users), queryFn: () => resolveIdentityProfiles(users), ...STABLE,
})

export const platformGroupsQuery = queryOptions({ queryKey: adoptionKeys.groups, queryFn: platformGroups, ...STABLE })

/** The Application's use-plane bindings, read when its assign dialog opens (H4). */
export const appUseRolesQuery = (projectId: string, app: string) => queryOptions({
  queryKey: adoptionKeys.useRoles(projectId, app), queryFn: () => applicationUseRoles(projectId, app), refetchInterval: false, staleTime: 0, retry: false,
})
