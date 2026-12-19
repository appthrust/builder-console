// Application IAM reads (Platform API). The policy and lists are per app; the
// person's own request is per target origin. Lists page with the Platform's
// cursor; a later page is only read when asked for.
import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { accessRequests, accessUsers, audiencePolicy, invitations, myAccessRequest, platformStatus, type AppRef } from '../application-iam'
import type { Page } from '../../model/application-iam'
import { isOneOf } from '../../model/contracts/build'
import { POLL_INTERVAL_MS } from './shared'

export const iamKeys = {
  app: (ref: AppRef) => ['application-iam', ref.projectId, ref.app] as const,
  policy: (ref: AppRef) => [...iamKeys.app(ref), 'policy'] as const,
  users: (ref: AppRef) => [...iamKeys.app(ref), 'users'] as const,
  requests: (ref: AppRef) => [...iamKeys.app(ref), 'requests'] as const,
  invitations: (ref: AppRef) => [...iamKeys.app(ref), 'invitations'] as const,
  mine: (target: string, personId: string) => ['application-iam', 'mine', target, personId] as const,
}

const nextCursor = <T>(page: Page<T>) => page.nextCursor

/** A refusal (403 without access:manage, 404 not disclosed) is final: polling it again cannot help. */
const pollUntilRefused = (query: { state: { error: unknown } }) => {
  const status = platformStatus(query.state.error)
  return status !== undefined && status >= 400 && status < 500 ? false : POLL_INTERVAL_MS
}

export const audiencePolicyQuery = (ref: AppRef) => queryOptions({ queryKey: iamKeys.policy(ref), queryFn: () => audiencePolicy(ref), refetchInterval: pollUntilRefused })

export const accessUsersQuery = (ref: AppRef) => infiniteQueryOptions({
  queryKey: iamKeys.users(ref), initialPageParam: undefined as string | undefined, refetchInterval: pollUntilRefused,
  queryFn: ({ pageParam }) => accessUsers(ref, pageParam), getNextPageParam: nextCursor,
})

export const accessRequestsQuery = (ref: AppRef) => infiniteQueryOptions({
  queryKey: iamKeys.requests(ref), initialPageParam: undefined as string | undefined, refetchInterval: pollUntilRefused,
  // The header and the open dialog share one read. A management refusal must
  // not be retried just because a second observer mounted.
  retryOnMount: false,
  queryFn: ({ pageParam }) => accessRequests(ref, pageParam), getNextPageParam: nextCursor,
})

export const invitationsQuery = (ref: AppRef) => infiniteQueryOptions({
  queryKey: iamKeys.invitations(ref), initialPageParam: undefined as string | undefined, refetchInterval: pollUntilRefused,
  queryFn: ({ pageParam }) => invitations(ref, pageParam), getNextPageParam: nextCursor,
})

/** Follow an outstanding decision without polling the editable request form. */
export const myAccessRequestQuery = (target: string, personId: string) => queryOptions({
  queryKey: iamKeys.mine(target, personId), queryFn: () => myAccessRequest(target), refetchOnWindowFocus: 'always',
  refetchInterval: (query) => {
    const answer = query.state.data
    return answer?.exists && isOneOf(answer.state, 'pending', 'applying') ? pollUntilRefused(query) : false
  },
})
