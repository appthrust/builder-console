import { queryOptions, skipToken, useQuery } from '@tanstack/react-query'
import { applicationOperationsContract } from '../contracts/platform/application-operations'
import { apiGateway } from '../gateway'
import { privateReads } from './private-read'

const applicationOperationsQuery = (projectId: string, applicationId: string | undefined) => queryOptions({
  queryKey: ['application-operations', projectId, applicationId] as const,
  ...privateReads,
  queryFn: applicationId ? ({ signal }) => apiGateway.platform(
    applicationOperationsContract(projectId, applicationId), { id: projectId, app: applicationId }, { signal },
  ) : skipToken,
  staleTime: 0,
  retry: false,
})

/** A cached hint from an earlier visit never enables controls before a fresh read. */
export function useApplicationOperations(projectId: string, applicationId: string | undefined) {
  const read = useQuery(applicationOperationsQuery(projectId, applicationId))
  return {
    operations: applicationId && read.isFetchedAfterMount && read.isSuccess ? read.data : undefined,
    checking: !!applicationId && !read.isFetchedAfterMount,
    error: read.isFetchedAfterMount ? read.error : null,
    refetch: read.refetch,
  }
}
