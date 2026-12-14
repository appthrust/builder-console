// Dev-only Application IAM routes of the mock Platform API (mounted by ./mock-platform.ts).
// Only apps marked `platform` in the console mock (`POST /api/console/__mock/application-iam`)
// are governed; every other app answers the person's `mine` with {exists:false} and its
// management routes with 404, like a Platform that does not govern it.
// - The caller is the console mock's signed-in person (`mockSubject`). access:manage = an
//   owner of the console app, unless `POST /api/v1/__mock/application-iam {manage: false}`.
// - Members are the console mock's signed-in people; anyone else is outside.
// - Seed per governed app: policy {allowGuests:false, acceptRequests:true, guestMaxDays:30},
//   the owners as members, and one pending request from 田中 (sub-tanaka).
// - `POST /api/v1/__mock/application-iam {manage?, organizationAllowsGuests?, reason?, applying?}`:
//   `organizationAllowsGuests: false` makes a mandatory parent forbid guests (effective
//   allowGuests false, with `reason`); `applying: true` makes the next approval answer 202
//   applying, settled by the next requests read.
// - `POST /api/v1/__mock/application-iam/accept {invitationId, subject}` accepts an issued
//   invitation as that person: the invitation is accepted and a guest user appears.
// Writes need Idempotency-Key and replay their first answer for the same key.
// Reset (`POST /api/v1/__mock/reset`) calls `resetApplicationIam`.
import { mockApplicationIamApp, mockIsMember, mockSubject } from './mock-console'
import type { MockRoute } from './mock-platform'

const ISSUER = 'https://id.appthrust.test/realms/commerce'
const DAY = 86_400_000

interface Policy { allowGuests: boolean; acceptRequests: boolean; guestMaxDays: number }
interface User { id: string; issuer: string; subject: string; kind: 'member' | 'guest'; expiresAt?: string; active: boolean }
interface AccessRequest { id: string; state: string; issuer: string; subject: string; message?: string; requestedAt: string; expiresAt: string }
interface Invitation { id: string; state: string; expiresAt: string; email: string; days: number }
interface Governed { policy: Policy; version: number; users: User[]; requests: AccessRequest[]; invitations: Invitation[] }

interface IamState {
  apps: Map<string, Governed>
  manage: boolean
  organizationAllowsGuests: boolean
  reason?: string
  applying: boolean
  /** Requests answered 202 applying, settled by the next read. */
  settling: Set<string>
  replies: Map<string, { status: number; body: unknown }>
  serial: number
}

const fresh = (): IamState => ({ apps: new Map(), manage: true, organizationAllowsGuests: true, applying: false, settling: new Set(), replies: new Map(), serial: 0 })
let state = fresh()

export function resetApplicationIam(): void {
  state = fresh()
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const error = (status: number, code: string, message: string) => json({ error: { code, message } }, status)
const notFound = () => error(404, 'not_found', 'application not found')
const now = () => new Date()
const nextId = (prefix: string) => `${prefix}-${++state.serial}`

/** The governed app's records, seeded on first use; undefined when the Platform does not govern it. */
function governed(appName: string): Governed | undefined {
  if (mockApplicationIamApp(appName)?.mode !== 'platform') return undefined
  let entry = state.apps.get(appName)
  if (!entry) {
    const owners = mockApplicationIamApp(appName)?.ownerSubjects ?? []
    const requestedAt = new Date(now().getTime() - DAY)
    entry = {
      policy: { allowGuests: false, acceptRequests: true, guestMaxDays: 30 }, version: 1,
      users: owners.map((subject) => ({ id: nextId('user'), issuer: ISSUER, subject, kind: 'member' as const, active: true })),
      requests: [{
        id: nextId('aar'), state: 'pending', issuer: ISSUER, subject: 'sub-tanaka', message: '総務でも見積を確認したいです',
        requestedAt: requestedAt.toISOString(), expiresAt: new Date(requestedAt.getTime() + 30 * DAY).toISOString(),
      }],
      invitations: [],
    }
    state.apps.set(appName, entry)
  }
  return entry
}

function effective(policy: Policy): Policy {
  return { ...policy, allowGuests: policy.allowGuests && state.organizationAllowsGuests }
}

function policyView(app: Governed) {
  const restricted = app.policy.allowGuests && !state.organizationAllowsGuests
  return {
    ...app.policy, effective: effective(app.policy), etag: `p-${app.version}`, applied: true,
    ...(restricted && state.reason ? { reason: state.reason } : {}),
  }
}

function canManage(appName: string): boolean {
  return state.manage && (mockApplicationIamApp(appName)?.ownerSubjects ?? []).includes(mockSubject())
}

function page<T>(rows: T[], url: URL) {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 100)
  const start = Number(url.searchParams.get('cursor') ?? 0) || 0
  const data = rows.slice(start, start + limit)
  return start + limit < rows.length ? { data, nextCursor: String(start + limit) } : { data }
}

const operation = (kind: string, id: string) => ({ id: nextId('op'), type: `applicationAccess.${kind}`, state: 'succeeded', resource: { kind, id } })

/** A write under its Idempotency-Key: the first answer is replayed for the same key. */
async function write(request: Request, scope: string, run: (body: Record<string, unknown>) => { status: number; body: unknown }): Promise<Response> {
  const key = request.headers.get('Idempotency-Key')
  if (!key) return error(400, 'invalid_argument', 'Idempotency-Key is required')
  const replay = state.replies.get(`${scope}:${key}`)
  if (replay) return json(replay.body, replay.status)
  const body = await request.json().catch(() => undefined) as Record<string, unknown> | undefined
  if (!body || typeof body !== 'object') return error(400, 'invalid_argument', 'a JSON body is required')
  const reply = run(body)
  if (reply.status < 500) state.replies.set(`${scope}:${key}`, reply)
  return json(reply.body, reply.status)
}

const reply = (status: number, body: unknown) => ({ status, body })
const refusal = (status: number, code: string, message: string) => reply(status, { error: { code, message } })

/**
 * The target origin's app: exactly `https://<app>.<host>` (optionally `/`), no port, credentials, path,
 * query or fragment. Matched as text: stories serve the console on 127.0.0.1, so the app host
 * (`<app>.127.0.0.1`) is not a host the URL parser accepts.
 */
function appOfTarget(target: string): string | undefined {
  return /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.[a-z0-9.-]+\/?$/.exec(target)?.[1]
}

function settle(app: Governed): void {
  for (const request of app.requests) {
    if (request.state !== 'applying' || !state.settling.has(request.id)) continue
    state.settling.delete(request.id)
    request.state = 'approved'
  }
}

function canUse(appName: string, app: Governed, subject: string): boolean {
  return (mockApplicationIamApp(appName)?.ownerSubjects ?? []).includes(subject)
    || app.users.some((user) => user.subject === subject && user.active && (user.kind === 'member' || effective(app.policy).allowGuests))
}

const A = '^/api/v1/projects/[^/]+/applications/([^/]+)/access'

export function mockApplicationIamRoutes(): MockRoute[] {
  const managed = (handler: (appName: string, app: Governed, match: RegExpExecArray, request: Request, url: URL) => Response | Promise<Response>) =>
    (match: RegExpExecArray, request: Request, url: URL) => {
      const appName = match[1]!
      const app = governed(appName)
      if (!app) return notFound()
      if (!canManage(appName)) return error(403, 'forbidden', 'access:manage is required')
      return handler(appName, app, match, request, url)
    }
  return [
    ['POST', /^\/api\/v1\/__mock\/application-iam$/, async (_, request) => {
      const input = await request.json() as { manage?: boolean; organizationAllowsGuests?: boolean; reason?: string; applying?: boolean }
      if (input.manage !== undefined) state.manage = input.manage
      if (input.organizationAllowsGuests !== undefined) state.organizationAllowsGuests = input.organizationAllowsGuests
      if (input.reason !== undefined) state.reason = input.reason
      if (input.applying !== undefined) state.applying = input.applying
      return json({ manage: state.manage, organizationAllowsGuests: state.organizationAllowsGuests, applying: state.applying })
    }],
    ['POST', /^\/api\/v1\/__mock\/application-iam\/accept$/, async (_, request) => {
      const input = await request.json() as { invitationId: string; subject: string }
      for (const app of state.apps.values()) {
        const invitation = app.invitations.find((entry) => entry.id === input.invitationId)
        if (!invitation || invitation.state !== 'issued') continue
        invitation.state = 'accepted'
        app.users.push({ id: nextId('user'), issuer: ISSUER, subject: input.subject, kind: 'guest', active: true, expiresAt: new Date(now().getTime() + invitation.days * DAY).toISOString() })
        return json({ accepted: true })
      }
      return notFound()
    }],
    ['GET', new RegExp(`${A}/audience-policy$`), managed((_, app) => json(policyView(app)))],
    ['PUT', new RegExp(`${A}/audience-policy$`), managed((appName, app, _, request) => write(request, `policy:${appName}`, (body) => {
      const ifMatch = request.headers.get('If-Match')
      if (ifMatch !== `"p-${app.version}"`) return refusal(412, 'failed_precondition', 'the policy changed')
      const { allowGuests, acceptRequests, guestMaxDays } = body
      if (typeof allowGuests !== 'boolean' || typeof acceptRequests !== 'boolean' || typeof guestMaxDays !== 'number' || !Number.isInteger(guestMaxDays) || guestMaxDays < 1 || guestMaxDays > 90) {
        return refusal(400, 'invalid_argument', 'allowGuests, acceptRequests and guestMaxDays (1..90) are required')
      }
      app.policy = { allowGuests, acceptRequests, guestMaxDays }
      app.version += 1
      return reply(200, { resource: policyView(app), operation: operation('ApplicationAudiencePolicy', appName) })
    }))],
    ['GET', new RegExp(`${A}/users$`), managed((_, app, __, ___, url) => json(page(app.users, url)))],
    ['POST', new RegExp(`${A}/guests/([^/]+)/(renew|revoke)$`), managed((appName, app, match, request) => write(request, `guest:${appName}`, (body) => {
      const user = app.users.find((entry) => entry.id === match[2] && entry.kind === 'guest')
      if (!user) return refusal(404, 'not_found', 'guest not found')
      if (match[3] === 'revoke') {
        user.active = false
        return reply(200, { resource: user, operation: operation('ApplicationGuest', user.id) })
      }
      const days = body.days
      const cap = effective(app.policy)
      if (!cap.allowGuests) return refusal(403, 'forbidden', 'guests are not allowed')
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > cap.guestMaxDays) return refusal(400, 'invalid_argument', 'days out of range')
      user.expiresAt = new Date(now().getTime() + days * DAY).toISOString()
      return reply(200, { resource: user, operation: operation('ApplicationGuest', user.id) })
    }))],
    ['GET', new RegExp(`${A}/requests$`), managed((_, app, __, ___, url) => {
      const rows = page(app.requests, url)
      settle(app)
      return json(rows)
    })],
    ['POST', new RegExp(`${A}/requests/([^/]+)/(approve|decline)$`), managed((appName, app, match, request) => write(request, `decide:${appName}`, () => {
      const entry = app.requests.find((candidate) => candidate.id === match[2])
      if (!entry) return refusal(404, 'not_found', 'request not found')
      if (entry.state !== 'pending') return refusal(409, 'conflict', 'the request is no longer pending')
      if (match[3] === 'decline') {
        entry.state = 'declined'
        return reply(200, { resource: entry, operation: operation('ApplicationAccessRequest', entry.id) })
      }
      if (!app.users.some((user) => user.subject === entry.subject && user.kind === 'member' && user.active)) {
        app.users.push({ id: nextId('user'), issuer: entry.issuer, subject: entry.subject, kind: 'member', active: true })
      }
      if (state.applying) {
        state.applying = false
        entry.state = 'applying'
        state.settling.add(entry.id)
        return reply(202, { resource: { ...entry }, operation: operation('ApplicationAccessRequest', entry.id) })
      }
      entry.state = 'approved'
      return reply(200, { resource: entry, operation: operation('ApplicationAccessRequest', entry.id) })
    }))],
    ['GET', new RegExp(`${A}/invitations$`), managed((_, app, __, ___, url) => json(page(app.invitations.map(({ id, state: invitationState, expiresAt }) => ({ id, state: invitationState, expiresAt })), url)))],
    ['POST', new RegExp(`${A}/invitations$`), managed((appName, app, _, request) => write(request, `invite:${appName}`, (body) => {
      const cap = effective(app.policy)
      if (!cap.allowGuests) return refusal(403, 'forbidden', 'guests are not allowed for this application')
      const { email, days } = body
      if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return refusal(400, 'invalid_argument', 'email is invalid')
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > cap.guestMaxDays) return refusal(400, 'invalid_argument', 'days out of range')
      const invitation: Invitation = { id: nextId('inv'), state: 'issued', expiresAt: new Date(now().getTime() + 7 * DAY).toISOString(), email, days }
      app.invitations.unshift(invitation)
      return reply(201, { resource: { id: invitation.id, state: invitation.state, expiresAt: invitation.expiresAt }, operation: operation('ApplicationInvitation', invitation.id) })
    }))],
    ['POST', new RegExp(`${A}/invitations/([^/]+)/cancel$`), managed((appName, app, match, request) => write(request, `cancel:${appName}`, () => {
      const invitation = app.invitations.find((entry) => entry.id === match[2])
      if (!invitation) return refusal(404, 'not_found', 'invitation not found')
      if (invitation.state !== 'issued') return refusal(409, 'conflict', 'the invitation is no longer issued')
      invitation.state = 'cancelled'
      return reply(200, { resource: { id: invitation.id, state: invitation.state, expiresAt: invitation.expiresAt }, operation: operation('ApplicationInvitation', invitation.id) })
    }))],
    ['GET', /^\/api\/v1\/application-access-requests\/mine$/, (_, __, url) => {
      const target = url.searchParams.get('target') ?? ''
      const appName = appOfTarget(target)
      const app = appName ? governed(appName) : undefined
      if (!appName || !app) return json({ exists: false })
      settle(app)
      const subject = mockSubject()
      if (canUse(appName, app, subject)) return json({ exists: true, state: 'granted', returnUrl: `${target.replace(/\/$/, '')}/` })
      // Outside the audience: no history, no form, the same answer as an unknown app.
      if (!mockIsMember(subject) || !effective(app.policy).acceptRequests) return json({ exists: false })
      const latest = app.requests.filter((entry) => entry.subject === subject).at(-1)
      if (!latest) return json({ exists: true, state: 'available' })
      return json({ exists: true, state: latest.state, id: latest.id })
    }],
    ['POST', /^\/api\/v1\/application-access-requests$/, (_, request) => write(request, `submit:${mockSubject()}`, (body) => {
      const target = typeof body.target === 'string' ? body.target : ''
      const appName = appOfTarget(target)
      const app = appName ? governed(appName) : undefined
      const subject = mockSubject()
      if (!appName || !app || !mockIsMember(subject) || !effective(app.policy).acceptRequests) return refusal(404, 'not_found', 'application not found')
      if (body.message !== undefined && (typeof body.message !== 'string' || [...body.message].length > 500)) return refusal(400, 'invalid_argument', 'message must be at most 500 characters')
      const open = app.requests.find((entry) => entry.subject === subject && (entry.state === 'pending' || entry.state === 'applying'))
      if (open) return reply(200, { resource: open, operation: operation('ApplicationAccessRequest', open.id) })
      const requestedAt = now()
      const created: AccessRequest = {
        id: nextId('aar'), state: 'pending', issuer: ISSUER, subject, requestedAt: requestedAt.toISOString(),
        expiresAt: new Date(requestedAt.getTime() + 30 * DAY).toISOString(), ...(typeof body.message === 'string' && body.message ? { message: body.message } : {}),
      }
      app.requests.push(created)
      return reply(201, { resource: created, operation: operation('ApplicationAccessRequest', created.id) })
    })],
    ['POST', /^\/api\/v1\/application-access-requests\/([^/]+)\/withdraw$/, (match, request) => write(request, `withdraw:${mockSubject()}`, () => {
      for (const app of state.apps.values()) {
        const entry = app.requests.find((candidate) => candidate.id === match[1] && candidate.subject === mockSubject())
        if (!entry) continue
        if (entry.state !== 'pending') return refusal(409, 'conflict', 'the request is no longer pending')
        entry.state = 'withdrawn'
        return reply(200, { resource: entry, operation: operation('ApplicationAccessRequest', entry.id) })
      }
      return refusal(404, 'not_found', 'request not found')
    })],
  ]
}
