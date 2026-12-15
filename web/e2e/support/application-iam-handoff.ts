import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  AppInstallation, ApplicationAccess, ApplicationAccessRequest, ApplicationAccessRequestMutationResponse,
  ApplicationAccessUser, ApplicationAudiencePolicy, ApplicationInvitation, MyApplicationAccessRequest, Project, Publish,
} from '@appthrust/api-schema/platform-api'
import type { Browser, BrowserContext, Locator } from '@playwright/test'
import { z } from 'zod'

// Never include a response, a storage state, or a Zod error in the reporter.
export function requireProof(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().min(1)
const label = z.string().max(63).regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/)
const origin = z.url().refine(value => value.startsWith('https://') && new URL(value).origin === value && !new URL(value).port)
const person = z.strictObject({ issuer: id, subject: id })
type Person = z.infer<typeof person>
const samePerson = (a: Person, b: Person) => a.issuer === b.issuer && a.subject === b.subject

// The operator's MigrationSpec, not a Console slug or a URL supplied at click time.
const mapping = z.strictObject({
  project: label, app: label, consoleAppId: z.uuid(), stackUid: id, sourceUid: id, origin, acceptRequests: z.literal(true),
  target: z.strictObject({ trustDomain: id, organizationUid: id, projectUid: id, applicationUid: id, accessUid: id }),
})
const review = z.strictObject({ dashboardOrigin: origin, consoleOrigin: origin, expectedText: id, former: person, owner: person, mapping })
const activation = z.object({
  ...mapping.shape, state: z.literal('platform'), digest, legacyIntake: z.literal('personal-hidden'),
  platformIntake: z.literal('members'), legacyScope: z.literal('private'), platformAllMembers: z.literal(false),
})
const approved = z.object({ plan: digest, requestId: id, submitId: id, approveId: id })
const snapshot = z.object({ until: z.iso.datetime(), requests: digest, invitations: digest, users: digest, grants: digest, audit: digest })
const phaseName = z.enum(['hidden', 'approve', 'before-removal', 'after-removal'])

type Fixture = z.infer<typeof review> & {
  name: string
  project: string
  access: string
  file(name: string): string
  record(stage: string, data: object): void
}
type Migrated = Fixture & { since: string } & (
  | { phase: 'approve'; plan: string }
  | { phase: 'before-removal' | 'after-removal'; ids: z.infer<typeof approved>; before?: z.infer<typeof snapshot> }
)
export type Handoff = (Fixture & { phase: 'hidden' }) | Migrated

export interface Actor {
  context: BrowserContext
  get<T>(path: string, base?: string, status?: number): Promise<T>
  identify(base?: string): Promise<void>
  mine(): Promise<MyApplicationAccessRequest>
  click(button: Locator, url: string, body: object): Promise<ApplicationAccessRequestMutationResponse>
  clean(): void
}

function decode<T>(text: string, schema: z.ZodType<T>, name: string): T {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error(`Invalid ${name} JSON`) }
  const result = schema.safeParse(parsed)
  requireProof(result.success, `Invalid ${name} evidence`)
  return result.data
}

// The same private, per-run directory spans four independent invocations. Only
// the two browser POSTs need the separately reviewed migration plan digest.
export function handoffInput(): Handoff {
  const env = process.env
  requireProof(env.APPTHRUST_E2E_LIVE_APPLICATION_IAM_HANDOFF === '1', 'Application IAM handoff is not enabled')
  const phase = phaseName.safeParse(env.APPTHRUST_E2E_IAM_HANDOFF_PHASE)
  requireProof(phase.success, 'Select hidden, approve, before-removal or after-removal explicitly')
  const dir = env.APPTHRUST_E2E_IAM_HANDOFF_DIR
  requireProof(dir && isAbsolute(dir) && dir === realpathSync(dir) && (statSync(dir).mode & 0o077) === 0, 'Use a private absolute handoff directory')
  const file = (name: string) => join(dir, `${name}.json`)
  const read = (name: string) => readFileSync(file(name), 'utf8')
  const raw = read('review')
  const pin = sha(raw)
  requireProof(pin === env.APPTHRUST_E2E_IAM_HANDOFF_REVIEW_SHA256, 'Exact operator-reviewed handoff SHA-256 required')
  const config = decode(raw, review, 'review')
  const { mapping: m, dashboardOrigin, consoleOrigin, former, owner } = config
  const name = new URL(m.origin).hostname.split('.')[0]
  requireProof(/^iam-handoff-[a-z0-9]{6,24}$/.test(name) && consoleOrigin.startsWith(`https://console.${m.project}.`) &&
    m.origin === consoleOrigin.replace('https://console.', `https://${name}.`) && ![m.origin, consoleOrigin].includes(dashboardOrigin),
    'Expected a dedicated iam-handoff-<run> publication beside the reviewed Project Console')
  requireProof(former.issuer === owner.issuer && former.subject !== owner.subject, 'Two distinct reviewed identities in the Console issuer required')
  const record = (stage: string, data: object) => writeFileSync(file(stage), JSON.stringify({ pin, ...data }), { flag: 'wx', mode: 0o600 })
  const prior = <T>(stage: string, schema: z.ZodType<T>) =>
    decode(read(stage), schema.and(z.object({ pin: z.literal(pin) })), stage)
  const project = `/api/v1/projects/${m.project}`
  const base = { ...config, file, record, name, project, access: `${project}/applications/${m.app}/access` }
  if (phase.data === 'hidden') return { ...base, phase: phase.data } as const
  const { since } = prior('hidden', z.object({ since: z.iso.datetime() }))
  if (phase.data === 'approve') {
    const receipt = decode(read('activation'), activation, 'migration activation')
    requireProof(receipt.digest === env.APPTHRUST_E2E_IAM_HANDOFF_APPROVED_PLAN_SHA256 &&
      Object.entries(m).every(([key, value]) => isDeepStrictEqual(receipt[key as keyof typeof m], value)),
      'Activation does not match the reviewed plan and immutable target')
    requireProof(!existsSync(file('write-started')), 'This run already attempted a write; reconcile it externally')
    return { ...base, phase: phase.data, since, plan: receipt.digest } as const
  }
  const ids = prior('approved', approved)
  const before = phase.data === 'after-removal' ? prior('before-removal', snapshot) : undefined
  return { ...base, phase: phase.data, since, ids, before } as const
}

export const minePath = '/api/v1/application-access-requests'

export async function openActor(browser: Browser, run: Handoff, role: 'former' | 'owner'): Promise<Actor> {
  const context = await browser.newContext({ storageState: run.file(role), serviceWorkers: 'block', locale: 'ja-JP' })
    .catch(() => { throw new Error(`Could not load the dedicated ${role} browser state`) })
  const allowed = new Set([run.dashboardOrigin, run.mapping.origin])
  if (run.phase === 'hidden' || run.phase === 'approve') allowed.add(run.consoleOrigin)
  let dashboardAuthorization = ''
  let permit: { url: string; body: object } | undefined
  let blocked = false
  let attempted = false
  await context.route('**/*', async route => {
    const request = route.request()
    if (allowed.has(new URL(request.url()).origin) && ['GET', 'HEAD'].includes(request.method())) return route.continue()
    if (permit && !request.redirectedFrom() && request.method() === 'POST' && request.url() === permit.url && request.headers()['idempotency-key'] &&
      request.headers()['content-type']?.startsWith('application/json') &&
      (new URL(permit.url).origin !== run.dashboardOrigin || (dashboardAuthorization && (await request.allHeaders()).authorization === dashboardAuthorization))) {
      const expected = permit.body
      permit = undefined
      let body: unknown
      try { body = request.postDataJSON() } catch { blocked = true }
      if (!blocked && isDeepStrictEqual(body, expected)) return route.continue()
    }
    blocked = true
    await route.abort()
  })
  function clean() { requireProof(!blocked, 'Unexpected browser origin or write blocked during handoff') }
  async function click(button: Locator, url: string, body: object) {
    requireProof(run.phase === 'approve' && !attempted && allowed.has(new URL(url).origin), 'Not authorized for a browser write')
    clean()
    attempted = true
    permit = { url, body }
    const [response] = await Promise.all([
      button.page().waitForResponse(r => r.url() === url && r.request().method() === 'POST'), button.click(),
    ])
    clean()
    requireProof(!permit && response.ok(), `IAM action failed (HTTP ${response.status()})`)
    const result: ApplicationAccessRequestMutationResponse = await response.json().catch(() => { throw new Error('Invalid IAM action response') })
    requireProof(result.operation?.writeChannel === 'W' && result.operation.id && result.resource?.id &&
      result.operation.resource.kind === 'ApplicationAccessRequest' && result.operation.resource.id === result.resource.id &&
      samePerson(result.resource, run.former), 'Uncorrelated IAM operation')
    return result
  }
  async function get<T>(path: string, base = run.dashboardOrigin, status = 200): Promise<T> {
    requireProof(allowed.has(base) && new URL(base + path).origin === base, 'Unreviewed API origin')
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (base === run.dashboardOrigin && path !== '/api/auth/session') {
      requireProof(dashboardAuthorization, 'Dashboard identity not established')
      headers.Authorization = dashboardAuthorization
    }
    const response = await context.request.get(base + path, { headers, maxRedirects: 0, timeout: 10_000 })
      .catch(() => { throw new Error('Handoff API transport failed') })
    try {
      requireProof(response.status() === status, `Unexpected HTTP ${response.status()} reading ${path.split('?')[0]}`)
      return await response.json().catch(() => { throw new Error('Invalid handoff API response') })
    } finally { await response.dispose() }
  }
  async function identify(base = run.dashboardOrigin) {
    // Console uses its own edge cookie. Never forward the Dashboard bearer there.
    if (base === run.dashboardOrigin) {
      const auth = await get<{ bearerToken?: string; idToken?: string }>('/api/auth/session')
      const token = auth.bearerToken || auth.idToken
      requireProof(typeof token === 'string' && token && !/\s/.test(token), 'Missing Dashboard session')
      dashboardAuthorization = `Bearer ${token}`
    }
    const session = await get<Person & { platformAdmin: boolean }>('/api/v1/auth/whoami', base)
    requireProof(session.platformAdmin === false && samePerson(session, run[role]), `Wrong ${role} browser identity`)
  }
  const mine = () => get<MyApplicationAccessRequest>(`${minePath}?target=${encodeURIComponent(run.mapping.origin)}`)
  return { context, get, identify, click, mine, clean }
}

// Verify the installation via Platform even when the Console origin is gone.
export async function target(run: Handoff, owner: Actor) {
  const { mapping: m } = run
  const project = await owner.get<Project>(run.project)
  requireProof(project.uid === m.target.projectUid && project.id === m.project && project.name === run.name && !project.deleting,
    'Expected a dedicated Project named for this handoff run and the reviewed Project UID')
  const installs = await owner.get<{ data: AppInstallation[]; meta: { total: number; nextCursor?: string } }>(`${run.project}/app-installations`)
  requireProof(installs.meta.total === installs.data.length && !installs.meta.nextCursor &&
    installs.data.every(item => item.projectId === m.project && item.definitionId), 'Incomplete Project installation inventory')
  const consoles = installs.data.filter(item => item.definitionId === 'builder-console')
  requireProof(run.phase === 'after-removal' ? consoles.length === 0 : consoles.length === 1 && consoles[0].url.replace(/\/$/, '') === run.consoleOrigin,
    'Builder Console installation does not match the requested phase')
  const access = await owner.get<ApplicationAccess>(run.access)
  requireProof(access.applicationUID === m.target.applicationUid, 'Application incarnation changed')
  const publishes = await owner.get<{ data: Publish[] }>(`${run.project}/publishes?applicationId=${m.app}`)
  requireProof(publishes.data.filter(p => p.projectId === m.project && p.applicationId === m.app && p.serving &&
    p.publicUrl?.replace(/\/$/, '') === m.origin).length === 1, 'Reviewed publication is not serving this Application')
  if (run.phase !== 'hidden') {
    requireProof(access.targetKind === 'ApplicationAccess' && access.canManageBindings && access.standardAccess &&
      !access.standardAccessPending && access.organizationSource?.sourceUID === m.sourceUid, 'Expected the reviewed ordinary Application and management authority')
    const policy = await owner.get<ApplicationAudiencePolicy>(`${run.access}/audience-policy`)
    requireProof(policy.applied && policy.acceptRequests && policy.effective.acceptRequests, 'Member intake is not applied')
  }
  return access
}

export async function personalApp(run: Handoff, owner: Actor) {
  await owner.identify(run.consoleOrigin)
  const { consoleAppId, project, app } = run.mapping
  const me = await owner.get<{ projectId: string; person: { subject: string } }>('/api/console/me', run.consoleOrigin)
  requireProof(me.projectId === project && me.person.subject === run.owner.subject, 'Console owner or Project mismatch')
  const item = await owner.get<{
    id: string; path: string; appName: string; applicationId: string; stackId: string; managementGroupId?: string
    applicationIAM?: string; owners: { subject: string }[]; createdBy: { subject: string }; permissions: { maintain: boolean }
    share: { scope: string; groupIds: string[]; extraPersonIds: string[] }
  }>(`/api/console/apps/${consoleAppId}`, run.consoleOrigin)
  requireProof(item.id === consoleAppId && item.path === `-/personal/${consoleAppId}` && !item.managementGroupId &&
    item.appName === run.name && item.applicationId === app && item.stackId && item.permissions.maintain &&
    item.owners.length === 1 && item.owners[0].subject === run.owner.subject && item.createdBy.subject === run.former.subject &&
    item.share.scope === 'private' && !item.share.groupIds.length && !item.share.extraPersonIds.length &&
    item.applicationIAM === (run.phase === 'hidden' ? undefined : 'platform'), 'Not the reviewed private app, former creator, sole new owner or handoff phase')
  return `${run.consoleOrigin}/${item.path}`
}

async function rows<T extends { id: string }>(owner: Actor, path: string) {
  const data: T[] = []
  const seen = new Set<string>()
  let cursor = ''
  do {
    const page = await owner.get<{ data: T[]; nextCursor?: string }>(`${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
    for (const row of page.data) {
      requireProof(row.id && !seen.has(row.id), 'Malformed or repeated IAM row')
      seen.add(row.id)
      data.push(row)
    }
    cursor = page.nextCursor ?? ''
    requireProof(!cursor || page.data.length > 0, 'Empty IAM continuation page')
  } while (cursor)
  return data
}

type AuditEvent = {
  id: string; requestId: string; operation: string; stage: string; reason?: string; status: number; outcome: string
  actor: { kind: string; subject: string }; scope: { projectId: string }; target: { kind: string; id: string }
}

const fingerprint = (records: unknown[]) => sha(records.map(row => sha(JSON.stringify(row))).sort().join(''))

// Platform audit summaries identify the Project, not the app. Bind only via
// migration and action operation IDs, never a display name or a time match.
export async function audit(run: Migrated, owner: Actor) {
  const projectId = run.mapping.project
  const plan = run.phase === 'approve' ? run.plan : run.ids.plan
  const adoption = `adoption-${plan.slice(0, 32)}`
  const wanted = new Set([adoption])
  const params = new URLSearchParams({ projectId, since: run.since, limit: '200' })
  if (run.phase === 'approve') params.set('operation', 'applications.access.audience-policy.update')
  else {
    wanted.add(run.ids.submitId).add(run.ids.approveId)
    if (run.before) params.set('until', run.before.until)
  }
  const events: AuditEvent[] = []
  let until = ''
  do {
    const page = await owner.get<{
      items: AuditEvent[]; coverage: { state: string }; nextCursor: string | null; window: { until: string }
    }>(`/api/v1/audit-events?${params}`)
    requireProof(page.coverage.state === 'available' && (!until || page.window.until === until), 'Incomplete or unstable audit window')
    until = page.window.until
    for (const event of page.items) if (wanted.has(event.requestId)) events.push(event)
    if (page.nextCursor === null) break
    requireProof(page.nextCursor && params.get('cursor') !== page.nextCursor, 'Invalid audit continuation')
    params.set('cursor', page.nextCursor)
  } while (true)
  function evidence(requestId: string, operation: string, reason: string, subject: string) {
    const intent = reason.endsWith('.authorized')
    requireProof(events.some(e => e.id && e.requestId === requestId && e.scope.projectId === projectId &&
      e.target.kind === 'project' && e.target.id === projectId && e.actor.kind === 'User' && e.actor.subject === subject &&
      e.operation === `applications.access.${operation}` && e.reason === reason && e.outcome === 'Allowed' &&
      e.stage === (intent ? 'Intent' : 'Result') && e.status === (intent ? 202 : 200)), `Missing correlated audit: ${reason}`)
  }
  evidence(adoption, 'audience-policy.update', 'policy.migrated', run.owner.subject)
  if (run.phase !== 'approve') {
    evidence(run.ids.submitId, 'requests.submit', 'submit.authorized', run.former.subject)
    evidence(run.ids.approveId, 'requests.approve', 'approve.authorized', run.owner.subject)
    evidence(run.ids.approveId, 'requests.approve', 'approve.applied', run.owner.subject)
    evidence(run.ids.approveId, 'grant.apply', 'request-grant.applied', run.owner.subject)
  }
  return { until, audit: fingerprint(events) }
}

export async function continuity(run: Exclude<Migrated, { phase: 'approve' }>, owner: Actor, access: ApplicationAccess) {
  const requests = await rows<ApplicationAccessRequest>(owner, `${run.access}/requests`)
  const invitations = await rows<ApplicationInvitation>(owner, `${run.access}/invitations`)
  const users = await rows<ApplicationAccessUser>(owner, `${run.access}/users`)
  requireProof(requests.some(r => r.id === run.ids.requestId && r.state === 'approved' && samePerson(r, run.former)) &&
    requests.some(r => r.state === 'pending'), 'Need the approved handoff request and a separate pending request')
  requireProof(invitations.length && invitations.every(i => i.state && i.expiresAt), 'A real invitation history is required; this story never enables or sends invitations')
  requireProof(users.some(u => u.active && u.kind === 'member' && samePerson(u, run.former)), 'Former owner has no active member grant')
  requireProof(access.bindings.some(b => b.managedFor === 'share' && b.role === 'app-user' && b.projected &&
    b.subjects.some(s => s.kind === 'User' && samePerson(s, run.former))), 'Missing projected app-user share')
  const result = {
    requests: fingerprint(requests), invitations: fingerprint(invitations), users: fingerprint(users),
    grants: fingerprint(access.bindings), ...await audit(run, owner),
  }
  if (run.before) {
    for (const field of Object.keys(snapshot.shape) as (keyof typeof result)[]) {
      requireProof(result[field] === run.before[field], `Platform ${field} changed across Console removal`)
    }
  }
  run.record(run.phase, result)
}
