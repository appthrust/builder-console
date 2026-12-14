// Application IAM calls through the gateway. Every write carries the caller's
// Idempotency-Key: an intent keeps its key until the Platform has answered it,
// so re-sending the same action after a lost answer replays it (a 202 is read
// again), and never applies it twice under a new key.
import { apiGateway } from './gateway'
import { isResponseContractError } from './boundary'
import { platformErrorEnvelope } from './platform-error'
import {
  approveAccessRequestContract,
  cancelInvitationContract,
  createInvitationContract,
  declineAccessRequestContract,
  getAudiencePolicyContract,
  getMyAccessRequestContract,
  listAccessRequestsContract,
  listAccessUsersContract,
  listInvitationsContract,
  renewGuestContract,
  revokeGuestContract,
  submitAccessRequestContract,
  updateAudiencePolicyContract,
  withdrawAccessRequestContract,
} from './contracts/platform/application-iam'
import { ifMatch, type AudiencePolicy } from '../model/application-iam'

/** One Platform Application under the caller's Project. */
export interface AppRef { projectId: string; app: string }

export const LIST_LIMIT = 50

export const audiencePolicy = (ref: AppRef) => apiGateway.platform(getAudiencePolicyContract, ref)
export const accessUsers = (ref: AppRef, cursor?: string) => apiGateway.platform(listAccessUsersContract, { ...ref, limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) })
export const accessRequests = (ref: AppRef, cursor?: string) => apiGateway.platform(listAccessRequestsContract, { ...ref, limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) })
export const invitations = (ref: AppRef, cursor?: string) => apiGateway.platform(listInvitationsContract, { ...ref, limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) })
export const myAccessRequest = (target: string) => apiGateway.platform(getMyAccessRequestContract, { target })

export const updateAudiencePolicy = (ref: AppRef, policy: AudiencePolicy, etag: string, key: string) =>
  apiGateway.platform(updateAudiencePolicyContract, {
    params: ref, headers: { 'Idempotency-Key': key, 'If-Match': ifMatch(etag) },
    body: { allowGuests: policy.allowGuests, acceptRequests: policy.acceptRequests, guestMaxDays: policy.guestMaxDays },
  })
export const approveAccessRequest = (ref: AppRef, id: string, key: string) =>
  apiGateway.platform(approveAccessRequestContract, { params: { ...ref, id }, headers: { 'Idempotency-Key': key }, body: {} })
export const declineAccessRequest = (ref: AppRef, id: string, key: string) =>
  apiGateway.platform(declineAccessRequestContract, { params: { ...ref, id }, headers: { 'Idempotency-Key': key }, body: {} })
export const createInvitation = (ref: AppRef, email: string, days: number, key: string) =>
  apiGateway.platform(createInvitationContract, { params: ref, headers: { 'Idempotency-Key': key }, body: { email, days } })
export const cancelInvitation = (ref: AppRef, id: string, key: string) =>
  apiGateway.platform(cancelInvitationContract, { params: { ...ref, id }, headers: { 'Idempotency-Key': key }, body: {} })
export const renewGuest = (ref: AppRef, id: string, days: number, key: string) =>
  apiGateway.platform(renewGuestContract, { params: { ...ref, id }, headers: { 'Idempotency-Key': key }, body: { days } })
export const revokeGuest = (ref: AppRef, id: string, key: string) =>
  apiGateway.platform(revokeGuestContract, { params: { ...ref, id }, headers: { 'Idempotency-Key': key }, body: {} })
export const submitAccessRequest = (target: string, message: string, key: string) =>
  apiGateway.platform(submitAccessRequestContract, { headers: { 'Idempotency-Key': key }, body: message ? { target, message } : { target } })
export const withdrawAccessRequest = (id: string, key: string) =>
  apiGateway.platform(withdrawAccessRequestContract, { params: { id }, headers: { 'Idempotency-Key': key }, body: {} })

/**
 * Whether a failed write may have been applied: anything but a 4xx refusal
 * (nothing answered, a 5xx, or an unreadable 2xx). Its key must then be reused.
 */
export function mayHaveApplied(error: unknown): boolean {
  if (isResponseContractError(error)) return true
  const status = platformStatus(error)
  return status === undefined || status < 400 || status >= 500
}

/**
 * Keys per intent (the action plus every input it sends). An intent keeps its
 * key while its outcome is unknown and drops it once the Platform answered,
 * so a changed input or a new attempt after a refusal gets a fresh key.
 */
export class IntentKeys {
  private readonly keys = new Map<string, string>()

  key(intent: string): string {
    let key = this.keys.get(intent)
    if (!key) {
      key = crypto.randomUUID()
      this.keys.set(intent, key)
    }
    return key
  }

  /** The write was answered (success or refusal); an unknown outcome keeps the key. */
  settle(intent: string, error?: unknown): void {
    if (error === undefined || !mayHaveApplied(error)) this.keys.delete(intent)
  }
}

/** The Platform's status for a failed call, when it answered. */
export function platformStatus(error: unknown): number | undefined {
  return platformErrorEnvelope(error)?.status ?? (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : undefined)
}
