// Application IAM (Platform-governed app users) as this console reads it. The
// Platform is the only authority: the console shows what it answers, never
// derives who may use, request or approve from its own share or roles.
import type { OpenValue } from '../api/boundary'
import type { BusinessApp } from './contracts/console'
import { knownValue } from './contracts/build'

export const applicationIamModes = ['frozen', 'platform'] as const
export type ApplicationIamMode = (typeof applicationIamModes)[number]

/**
 * Who governs an app's users. Absent = the legacy console flow, unchanged.
 * `frozen`: the app is moving to the Platform; nothing writes its users.
 * `platform`: only the Platform API writes them. A marker this console does
 * not know is never read as legacy (that would reopen console writes).
 */
export function applicationIamMode(app: Pick<BusinessApp, 'applicationIAM'>): 'legacy' | ApplicationIamMode {
  if (!app.applicationIAM) return 'legacy'
  return knownValue(app.applicationIAM) ?? 'frozen'
}

/** The Platform Application of a console app: the bound Application id, else its app name. */
export function platformApplicationName(app: Pick<BusinessApp, 'applicationId' | 'appName'>): string | undefined {
  return app.applicationId ?? app.appName ?? undefined
}

export interface AudiencePolicy { allowGuests: boolean; acceptRequests: boolean; guestMaxDays: number }
/** The app's own choice, what is in force after mandatory parents, and whether it is applied. */
export interface AudiencePolicyView extends AudiencePolicy {
  effective: AudiencePolicy
  /** Unquoted; If-Match sends it quoted. */
  etag: string
  applied: boolean
  reason?: string
}

export const GUEST_DAYS_MIN = 1
export const GUEST_DAYS_MAX = 90

export const accessUserKinds = ['member', 'guest'] as const
export interface AccessUser {
  id: string
  issuer: string
  subject: string
  kind: OpenValue<(typeof accessUserKinds)[number]>
  expiresAt?: string
  active: boolean
}

export const audienceRequestStates = ['pending', 'applying', 'approved', 'declined', 'withdrawn', 'cancelled', 'expired'] as const
export type AudienceRequestState = (typeof audienceRequestStates)[number]
export interface AudienceRequest {
  id: string
  state: OpenValue<AudienceRequestState>
  issuer: string
  subject: string
  message?: string
  requestedAt: string
  expiresAt: string
}

export const myRequestStates = ['available', ...audienceRequestStates, 'granted'] as const
export type MyRequestState = (typeof myRequestStates)[number]
export type MyAudienceRequest =
  | { exists: false }
  | { exists: true; state: OpenValue<MyRequestState>; id?: string; returnUrl?: string }

export const invitationStates = ['issued', 'applying', 'accepted', 'declined', 'cancelled', 'expired'] as const
export interface AudienceInvitation { id: string; state: OpenValue<(typeof invitationStates)[number]>; expiresAt: string }

export interface Page<T> { data: T[]; nextCursor?: string }

/** The If-Match value for an unquoted ETag from a policy body. */
export function ifMatch(etag: string): string {
  return `"${etag}"`
}

export interface PolicyChange {
  /** Who newly learns the app exists or may use it. */
  widens: { requests: boolean; guests: boolean; guestDays: boolean }
  /** Who may lose use or a pending request. */
  narrows: { requests: boolean; guests: boolean; guestDays: boolean }
}

/** How a desired policy differs from the saved one, so widening and narrowing are confirmed separately. */
export function policyChange(saved: AudiencePolicy, next: AudiencePolicy): PolicyChange {
  const guestDays = saved.allowGuests && next.allowGuests
  return {
    widens: {
      requests: !saved.acceptRequests && next.acceptRequests,
      guests: !saved.allowGuests && next.allowGuests,
      guestDays: guestDays && next.guestMaxDays > saved.guestMaxDays,
    },
    narrows: {
      requests: saved.acceptRequests && !next.acceptRequests,
      guests: saved.allowGuests && !next.allowGuests,
      guestDays: guestDays && next.guestMaxDays < saved.guestMaxDays,
    },
  }
}

export function needsConfirmation(change: PolicyChange): boolean {
  return Object.values(change.widens).some(Boolean) || Object.values(change.narrows).some(Boolean)
}

export function samePolicy(a: AudiencePolicy, b: AudiencePolicy): boolean {
  return a.allowGuests === b.allowGuests && a.acceptRequests === b.acceptRequests && (!a.allowGuests || a.guestMaxDays === b.guestMaxDays)
}

/** A whole number of days the Platform could accept, capped by what is in force. */
export function validGuestDays(days: number, max = GUEST_DAYS_MAX): boolean {
  return Number.isInteger(days) && days >= GUEST_DAYS_MIN && days <= Math.min(max, GUEST_DAYS_MAX)
}

/**
 * What a person sees on the request page, from the Platform's own answer only.
 * `none` = the Platform does not govern this target (or does not disclose it):
 * the caller decides between the legacy flow and "not found".
 */
export type MyRequestView =
  | { kind: 'none' }
  /** Current app:use. Open is offered only on the Platform's verified return URL. */
  | { kind: 'granted'; returnUrl?: string }
  /** A past approval, not current access (applying, revoked or expired since). */
  | { kind: 'approved' }
  | { kind: 'available' }
  | { kind: 'pending'; id?: string }
  | { kind: 'applying' }
  | { kind: 'closed'; state: 'declined' | 'withdrawn' | 'cancelled' | 'expired' }
  | { kind: 'unknown' }

export function myRequestView(answer: MyAudienceRequest, target: string): MyRequestView {
  if (!answer.exists) return { kind: 'none' }
  const state = knownValue(answer.state)
  if (state === undefined) return { kind: 'unknown' }
  switch (state) {
    case 'granted': {
      const returnUrl = verifiedReturnUrl(answer.returnUrl, target)
      return returnUrl ? { kind: 'granted', returnUrl } : { kind: 'granted' }
    }
    case 'approved': return { kind: 'approved' }
    case 'available': return { kind: 'available' }
    case 'pending': return answer.id ? { kind: 'pending', id: answer.id } : { kind: 'pending' }
    case 'applying': return { kind: 'applying' }
    default: return { kind: 'closed', state }
  }
}

const ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\/?$/

/**
 * The Platform returns to the registered origin it verified (an origin, never a
 * path). It is followed only when it is exactly the target origin, so a forged
 * answer cannot redirect away; anything else offers no Open at all.
 */
export function verifiedReturnUrl(returnUrl: string | undefined, target: string): string | undefined {
  if (!returnUrl || !ORIGIN.test(returnUrl) || !ORIGIN.test(target)) return undefined
  return returnUrl.replace(/\/$/, '') === target.replace(/\/$/, '') ? returnUrl : undefined
}

/**
 * The Dashboard's standard request page for a target, on the Dashboard origin
 * named by this console's server config. Only the target travels, never a reason.
 */
export function dashboardRequestUrl(dashboardUrl: string | undefined, target: string): string | undefined {
  if (!dashboardUrl) return undefined
  try {
    const origin = new URL(dashboardUrl).origin
    const url = new URL('/application-access/request', origin)
    url.searchParams.set('target', target)
    return url.href
  } catch {
    return undefined
  }
}
