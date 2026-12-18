import { queryOptions, skipToken, useQuery } from '@tanstack/react-query'
import { applicationOperationsContract } from '../contracts/platform/application-operations'
import { apiGateway } from '../gateway'

export const applicationOperationsQuery = (projectId: string, applicationId: string | undefined) => queryOptions({
  queryKey: ['application-operations', projectId, applicationId] as const,
  queryFn: applicationId ? ({ signal }) => apiGateway.platform(
    applicationOperationsContract(projectId, applicationId), { id: projectId, app: applicationId }, { signal },
  ) : skipToken,
  staleTime: 0,
  retry: false,
})

/** Use only a successful answer for the current target, never stale data after a refusal. */
export function useApplicationOperations(projectId: string, applicationId: string | undefined) {
  const result = useQuery(applicationOperationsQuery(projectId, applicationId))
  return applicationId && result.isSuccess ? result.data : undefined
}
