import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AuditEventsResponse } from '@appthrust/api-schema'
import type {
  AppInstallation, ApplicationAccess, ApplicationAccessRequest, ApplicationAccessRequestMutationResponse,
  ApplicationAccessUser, ApplicationAudiencePolicy, ApplicationInvitation, MyApplicationAccessRequest, Project, PublishListResponse,
} from '@appthrust/api-schema/platform-api'
import type { Browser, BrowserContext, Locator, TestInfo } from '@playwright/test'
import { z } from 'zod'

// Never include a response, a storage state, a browser call log or a Zod error in the reporter.
class ProofFailure extends Error {}

export function requireProof(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new ProofFailure(reason)
}

export async function privateStep<T>(action: () => Promise<T>): Promise<T> {
  try { return await action() }
  catch (error) { throw error instanceof ProofFailure ? error : new ProofFailure('Private IAM handoff step failed') }
}

export function requirePrivateRunner(info: TestInfo) {
  const { use } = info.project
  requireProof(info.config.workers === 1 && info.project.repeatEach === 1 && !info.project.retries && !info.retry &&
    info.config.reporter.every(([name]) => name === 'list' || name === 'dot') &&
    use.trace === 'off' && use.video === 'off' && use.screenshot === 'off' && process.env.PLAYWRIGHT_NO_COPY_PROMPT === '1' &&
    !process.env.DEBUG && !process.env.PWDEBUG && !process.env.PLAYWRIGHT_LIST_PRINT_STEPS &&
    !process.env.APPTHRUST_E2E_AUTH_SHIM && !process.env.PLATFORM_API_DEV_AUTH_ACTOR,
  'Use the dedicated single-run IAM config without recording, debugging or authentication overrides')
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
const artifact = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const revision = z.string().regex(/^[a-f0-9]{40}$/)
const release = z.strictObject({ releaseVersion: id, sourceRevision: revision, artifactDigest: artifact, releaseClosureDigest: artifact })
const serving = z.strictObject({ releaseId: id, artifactDigest: artifact })
const review = z.strictObject({
  dashboardOrigin: origin, consoleOrigin: origin, expectedText: id, former: person, owner: person, mapping,
  notBefore: z.iso.datetime(), expiresAt: z.iso.datetime(), publishId: label, legacy: serving,
  dashboard: release, api: release,
  console: z.strictObject({ releaseVersion: id, artifactDigest: artifact, sourceRevision: revision.optional() }),
})
const activation = z.object({
  ...mapping.shape, state: z.literal('platform'), digest, legacyIntake: z.literal('personal-hidden'),
  platformIntake: z.literal('members'), legacyScope: z.literal('private'), platformAllMembers: z.literal(false),
})
// The new release and policy UID need not exist when the legacy app is reviewed.
const approval = serving.extend({
  plan: digest, policyETag: digest, commitSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), sourceDigest: artifact,
})
const started = z.strictObject({ approval: digest, migrationAudit: digest, migrationUntil: z.iso.datetime() })
const approved = z.strictObject({ requestId: z.uuid(), submitId: z.uuid(), approveId: z.uuid(), request: digest })
  .refine(ids => new Set([ids.requestId, ids.submitId, ids.approveId]).size === 3)
const snapshot = z.strictObject({ until: z.iso.datetime(), requests: digest, invitations: digest, users: digest, grants: digest, audit: digest })
const phaseName = z.enum(['hidden', 'approve', 'before-removal', 'after-removal'])
const stages = ['hidden', 'write-started', 'approved', 'before-removal', 'after-removal'] as const
type Stage = typeof stages[number]
type Snapshot = z.infer<typeof snapshot>
type IDs = z.infer<typeof approved>

type Fixture = z.infer<typeof review> & {
  name: string
  project: string
  access: string
  session(role: 'former' | 'owner'): string
}
type Migrated = Fixture & { since: string; approval: z.infer<typeof approval> }
type Approving = Migrated & {
  phase: 'approve'
  readonly migrationUntil?: string
  start(migration: Pick<Snapshot, 'audit' | 'until'>): void
  finish(ids: IDs): void
}
type Comparing = Migrated & { ids: IDs; migrationAudit: string; migrationUntil: string; finish(snapshot: Snapshot): void } & (
  | { phase: 'before-removal'; before?: never }
  | { phase: 'after-removal'; before: Snapshot }
)
export type Handoff = (Fixture & { phase: 'hidden'; finish(): void }) | Approving | Comparing

export interface Actor {
  context: BrowserContext
  get<T>(path: string, base?: string, status?: number): Promise<T>
  identify(base?: string): Promise<void>
  mine(): Promise<MyApplicationAccessRequest>
  click(button: Locator, url: string, body: object, submitted?: Action): Promise<Action>
  clean(): void
}

type Reader = Pick<Actor, 'get'>

function checked<T>(input: unknown, schema: z.ZodType<T>, name: string): T {
  const result = schema.safeParse(input)
  requireProof(result.success, `Invalid ${name} evidence`)
  return result.data
}

function decode<T>(text: string, schema: z.ZodType<T>, name: string): T {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new ProofFailure(`Invalid ${name} JSON`) }
  return checked(parsed, schema, name)
}

function privatePath(path: string, directory = false) {
  const stat = lstatSync(path)
  requireProof((directory ? stat.isDirectory() : stat.isFile()) && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    'Handoff inputs must be private, owner-controlled files')
  return path
}

// No phase infers its approval from the live API. The operator pins review.json
// throughout, then approval.json and the migration plan on every migrated read.
export function handoffInput(env: Record<string, string | undefined> = process.env, clock = Date.now): Handoff {
  requireProof(env.APPTHRUST_E2E_LIVE_APPLICATION_IAM_HANDOFF === '1', 'Application IAM handoff is not enabled')
  const phase = phaseName.safeParse(env.APPTHRUST_E2E_IAM_HANDOFF_PHASE)
  requireProof(phase.success, 'Select hidden, approve, before-removal or after-removal explicitly')
  const dir = env.APPTHRUST_E2E_IAM_HANDOFF_DIR
  requireProof(dir && isAbsolute(dir) && dir === realpathSync(dir), 'Use a private absolute handoff directory')
  privatePath(dir, true)
  const file = (name: string) => join(dir, `${name}.json`)
  const read = (name: string) => {
    requireProof(existsSync(file(name)), `Missing ${name} evidence`)
    return readFileSync(privatePath(file(name)), 'utf8')
  }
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
  let earliest = Date.parse(config.notBefore)
  const end = Date.parse(config.expiresAt)
  const entered = clock()
  requireProof(earliest <= entered && entered < end, 'Outside the reviewed handoff window')
  const next = phase.data === 'approve' ? 'write-started' : phase.data
  let index = stages.indexOf(next)
  requireProof(!stages.slice(index).some(stage => existsSync(file(stage))), 'Handoff phase already attempted or out of order; reconcile externally')

  // Link each receipt to the exact bytes of its predecessor, not just the
  // operator review. A partial write must stay fenced even if approval failed.
  let previous = pin
  function prior<T>(stage: Stage, schema: z.ZodType<T>) {
    const text = read(stage)
    const receipt = decode(text, z.strictObject({ stage: z.literal(stage), previous: z.literal(previous), at: z.iso.datetime(), data: z.unknown() }), stage)
    const at = Date.parse(receipt.at)
    requireProof(at >= earliest && at <= entered, 'Stale or out-of-order handoff receipt')
    earliest = at
    previous = sha(text)
    return { at: receipt.at, data: checked(receipt.data, schema, stage) }
  }
  function record(stage: Stage, data: object) {
    const now = clock()
    requireProof(stage === stages[index] && now >= earliest && now < end, 'Invalid handoff transition or expired window')
    const text = JSON.stringify({ stage, previous, at: new Date(now).toISOString(), data })
    try { writeFileSync(file(stage), text, { flag: 'wx', mode: 0o600 }) }
    catch { throw new ProofFailure('Cannot reserve a fresh handoff receipt; reconcile externally') }
    previous = sha(text)
    earliest = now
    index++
  }
  const project = `/api/v1/projects/${m.project}`
  const session = (role: 'former' | 'owner') => privatePath(file(role))
  const base = { ...config, session, name, project, access: `${project}/applications/${m.app}/access` }
  if (phase.data === 'hidden') {
    requireProof(!existsSync(file('activation')) && !existsSync(file('approval')), 'Cannot start after migration')
    return { ...base, phase: phase.data, finish: () => record('hidden', {}) }
  }
  const since = prior('hidden', z.strictObject({})).at
  const receipt = decode(read('activation'), activation, 'migration activation')
  const reviewed = read('approval')
  const approvalPin = sha(reviewed)
  requireProof(approvalPin === env.APPTHRUST_E2E_IAM_HANDOFF_APPROVAL_SHA256, 'Exact operator-approved release and policy SHA-256 required')
  const expected = decode(reviewed, approval, 'approval')
  requireProof(receipt.digest === env.APPTHRUST_E2E_IAM_HANDOFF_APPROVED_PLAN_SHA256 && expected.plan === receipt.digest &&
    Object.entries(m).every(([key, value]) => isDeepStrictEqual(receipt[key as keyof typeof m], value)),
    'Activation does not match the reviewed plan and immutable target')
  const migrated = { ...base, since, approval: expected }
  if (phase.data === 'approve') {
    let migrationUntil: string | undefined
    return {
      ...migrated, phase: phase.data,
      get migrationUntil() { return migrationUntil },
      start: migration => {
        const data = { approval: approvalPin, migrationAudit: migration.audit, migrationUntil: migration.until }
        record('write-started', checked(data, started, 'write-started'))
        migrationUntil = migration.until
      },
      finish: ids => record('approved', checked(ids, approved, 'approved')),
    }
  }
  const opening = prior('write-started', started).data
  requireProof(opening.approval === approvalPin, 'Approval changed since the write')
  const ids = prior('approved', approved).data
  const comparison = {
    ...migrated, ids, migrationAudit: opening.migrationAudit, migrationUntil: opening.migrationUntil,
    finish: (result: Snapshot) => record(next, checked(result, snapshot, 'snapshot')),
  }
  return phase.data === 'before-removal'
    ? { ...comparison, phase: phase.data }
    : { ...comparison, phase: phase.data, before: prior('before-removal', snapshot).data }
}

export const minePath = '/api/v1/application-access-requests'

export async function hiddenIntake(run: Extract<Handoff, { phase: 'hidden' }>, former: Pick<Actor, 'get' | 'identify' | 'mine'>) {
  await former.identify(run.consoleOrigin)
  await former.get(`/api/console/apps/${run.mapping.consoleAppId}`, run.consoleOrigin, 404)
  const legacy = await former.get(`/api/console/access-requests/mine?appName=${run.name}`, run.consoleOrigin)
  requireProof(isDeepStrictEqual(legacy, { appName: run.name, exists: false }) &&
    isDeepStrictEqual(await former.mine(), { exists: false }), 'Legacy or Platform self-service disclosed the private app')
}

export async function hasRequestState(run: Handoff, former: Pick<Actor, 'mine'>, expected: 'available' | 'granted' | { pending: string }) {
  const details = typeof expected === 'string' ? { state: expected } : { state: 'pending', id: expected.pending }
  return isDeepStrictEqual(await former.mine(), { exists: true, returnUrl: run.mapping.origin, ...details })
}

export async function confirmIdentity(run: Handoff, reader: Reader, role: 'former' | 'owner', base = run.dashboardOrigin) {
  const session = await reader.get<Person & { platformAdmin: boolean }>('/api/v1/auth/whoami', base)
  requireProof(session.platformAdmin === false && samePerson(session, run[role]), `Wrong ${role} browser identity`)
}

type Action = { requestId: string; operationId: string; request: string }
const requestHash = (r: ApplicationAccessRequest) => sha(JSON.stringify([r.id, r.issuer, r.subject, r.message, r.requestedAt, r.expiresAt]))
export const handoffMessage = (run: Handoff) => `Access for ${run.name}`

// Submission is a personal endpoint: its response intentionally has no Project
// or Application ID. Approval must be scoped to both and the identical request.
export function requestAction(run: Approving, result: ApplicationAccessRequestMutationResponse, status: number, key: string, submitted?: Action): Action {
  const { operation: op, resource: row } = result
  const applying = status === 202
  const scope = submitted ? { projectId: run.mapping.project, applicationId: run.mapping.app } : {}
  const path = submitted ? `${run.access}/requests/${submitted.requestId}/approve` : minePath
  requireProof(z.uuid().safeParse(row?.id).success && z.uuid().safeParse(op?.id).success && op.id !== row.id &&
    op.writeChannel === 'W' && !op.replayed && key && op.idempotencyKey === key && op.links.self === path &&
    op.type === `applications.access.requests.${submitted ? 'approve' : 'submit'}` &&
    isDeepStrictEqual(op.resource, { kind: 'ApplicationAccessRequest', id: row.id, ...scope }) &&
    samePerson(row, run.former) && row.message === handoffMessage(run) &&
    run.migrationUntil && Date.parse(row.requestedAt) >= Date.parse(run.migrationUntil) && Date.parse(row.expiresAt) > Date.parse(row.requestedAt) &&
    Date.parse(op.createdAt) >= Date.parse(row.requestedAt) && Date.parse(op.createdAt) < Date.parse(run.expiresAt),
  'Uncorrelated IAM operation')
  const request = requestHash(row)
  if (submitted) {
    requireProof((status === 200 || applying) && op.state === (applying ? 'accepted' : 'succeeded') &&
      row.state === (applying ? 'applying' : 'approved') && row.id === submitted.requestId &&
      op.id !== submitted.operationId && request === submitted.request, 'Wrong approval or target')
  } else {
    requireProof(status === 201 && op.state === 'succeeded' && row.state === 'pending' &&
      op.createdAt === row.requestedAt, 'Expected a new pending member request')
  }
  return { requestId: row.id, operationId: op.id, request }
}

export async function openActor(browser: Browser, run: Handoff, role: 'former' | 'owner'): Promise<Actor> {
  const context = await browser.newContext({ storageState: run.session(role), serviceWorkers: 'block', locale: 'ja-JP' })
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
    if (permit && !request.redirectedFrom() && request.method() === 'POST' && request.url() === permit.url) {
      const expected = permit.body
      permit = undefined
      const headers = await request.allHeaders()
      let body: unknown
      try { body = request.postDataJSON() } catch { blocked = true }
      const authenticated = role === 'former'
        ? dashboardAuthorization && headers.authorization === dashboardAuthorization
        : !headers.authorization
      if (!blocked && authenticated && headers['idempotency-key'] && headers['content-type']?.startsWith('application/json') &&
        isDeepStrictEqual(body, expected) && Date.now() < Date.parse(run.expiresAt)) return route.continue()
    }
    blocked = true
    await route.abort()
  })
  function clean() { requireProof(!blocked, 'Unexpected browser origin or write blocked during handoff') }
  async function click(button: Locator, url: string, body: object, submitted?: Action) {
    requireProof(run.phase === 'approve' && run.migrationUntil && !attempted && (submitted
      ? role === 'owner' && url === `${run.consoleOrigin}${run.access}/requests/${submitted.requestId}/approve`
      : role === 'former' && url === run.dashboardOrigin + minePath), 'Not authorized for a browser write')
    clean()
    attempted = true
    permit = { url, body }
    const [response] = await Promise.all([
      button.page().waitForResponse(r => r.url() === url && r.request().method() === 'POST'), button.click(),
    ])
    clean()
    requireProof(!permit && response.ok(), `IAM action failed (HTTP ${response.status()})`)
    const result: ApplicationAccessRequestMutationResponse = await response.json().catch(() => { throw new Error('Invalid IAM action response') })
    return requestAction(run, result, response.status(), response.request().headers()['idempotency-key'], submitted)
  }
  async function get<T>(path: string, base = run.dashboardOrigin, status = 200): Promise<T> {
    requireProof(allowed.has(base) && new URL(base + path).origin === base, 'Unreviewed API origin')
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (base === run.dashboardOrigin && path.startsWith('/api/v1/') && path !== '/api/v1/release-identity') {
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
    await confirmIdentity(run, { get }, role, base)
  }
  const mine = () => get<MyApplicationAccessRequest>(`${minePath}?target=${encodeURIComponent(run.mapping.origin)}`)
  return { context, get, identify, click, mine, clean }
}

// Verify the installation via Platform even when the Console origin is gone.
export async function target(run: Handoff, owner: Reader) {
  const { mapping: m } = run
  requireProof(isDeepStrictEqual(await owner.get('/releasez'), run.dashboard) &&
    isDeepStrictEqual(await owner.get('/api/v1/release-identity'), { schemaVersion: 'platform-release-identity/v1', component: 'platform-api', ...run.api }),
  'Dashboard or Platform API release changed')
  const project = await owner.get<Project>(run.project)
  requireProof(project.uid === m.target.projectUid && project.id === m.project && project.name === run.name && !project.deleting &&
    !project.releaseCanary && !project.pendingSync && !project.awaitingReview && project.runtime?.profile !== 'production',
    'Expected a dedicated Project named for this handoff run and the reviewed Project UID')
  const installs = await owner.get<{ data: AppInstallation[]; meta: { total: number; nextCursor?: string } }>(`${run.project}/app-installations`)
  requireProof(installs.meta.total === installs.data.length && !installs.meta.nextCursor &&
    installs.data.every(item => item.projectId === m.project && item.definitionId), 'Incomplete Project installation inventory')
  const consoles = installs.data.filter(item => item.definitionId === 'builder-console' || item.url.replace(/\/$/, '') === run.consoleOrigin)
  requireProof(run.phase === 'after-removal' ? consoles.length === 0 : consoles.length === 1 &&
    consoles[0].definitionId === 'builder-console' && consoles[0].url.replace(/\/$/, '') === run.consoleOrigin,
    'Builder Console installation does not match the requested phase')
  const access = await owner.get<ApplicationAccess>(run.access)
  requireProof(access.applicationUID === m.target.applicationUid, 'Application incarnation changed')
  const publishes = await owner.get<PublishListResponse>(`${run.project}/publishes?applicationId=${m.app}`)
  const matched = publishes.data.filter(p => p.publicUrl?.replace(/\/$/, '') === m.origin)
  const pub = matched[0]
  requireProof(publishes.meta.total === publishes.data.length && matched.length === 1 && pub.id === run.publishId &&
    pub.projectId === m.project && pub.applicationId === m.app && pub.serving && !pub.pendingSync && !pub.awaitingReview &&
    pub.access?.mode === 'Authenticated' && !pub.access.pending, 'Reviewed publication is not serving this Application')
  const proof = pub.runningAccessCheck
  const expected = run.phase === 'hidden' ? run.legacy : run.approval
  requireProof(proof?.servingVersions.length === 1 && proof.servingVersions[0].releaseId === expected.releaseId &&
    proof.servingVersions[0].artifactDigest === expected.artifactDigest, 'Missing or changed serving release')
  if (run.phase === 'hidden') {
    requireProof(pub.access.authorization?.external?.appInstallation === consoles[0].id && pub.exposure?.enforcement === 'EdgeAuthorizer',
      'Expected the legacy Console authorizer')
  } else {
    const version = proof.servingVersions[0]
    requireProof(proof.state === 'passed' && proof.reason === 'AllServingVersionsPassed' && proof.policyRevision === 'app-access/v2' &&
      version.commitSha === run.approval.commitSha && version.sourceDigest === run.approval.sourceDigest &&
      !pub.access.authorization?.external && pub.exposure?.enforcement === 'AppVerified' && pub.exposure.reach === 'Assigned',
    'Expected the approved IAM build and application enforcement')
    requireProof(access.targetKind === 'ApplicationAccess' && access.canManageBindings && access.standardAccess &&
      !access.standardAccessPending && !access.pending && access.digest && access.digest === access.acceptedDigest &&
      access.organizationSource?.sourceUID === m.sourceUid, 'Expected the reviewed ordinary Application and management authority')
    if (run.phase === 'approve') {
      requireProof(!access.bindings.some(b => b.role === 'app-user' && b.subjects.some(s => s.kind === 'User' && samePerson(s, run.former))),
        'Former owner already has a direct app-user assignment')
    }
    const policy = await owner.get<ApplicationAudiencePolicy>(`${run.access}/audience-policy`)
    requireProof(policy.etag === run.approval.policyETag && policy.applied && policy.acceptRequests && policy.effective.acceptRequests,
      'Member intake or approved policy revision changed')
  }
  return access
}

export async function personalApp(run: Handoff, owner: Pick<Actor, 'get' | 'identify'>) {
  await owner.identify(run.consoleOrigin)
  requireProof(isDeepStrictEqual(await owner.get('/releasez', run.consoleOrigin), run.console), 'Builder Console release changed')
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

async function rows<T extends { id: string }>(owner: Reader, path: string) {
  const data: T[] = []
  const seen = new Set<string>()
  const cursors = new Set<string>()
  let cursor = ''
  do {
    const page = await owner.get<{ data: T[]; nextCursor?: string }>(`${path}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
    for (const row of page.data) {
      requireProof(row.id && !seen.has(row.id), 'Malformed or repeated IAM row')
      seen.add(row.id)
      data.push(row)
    }
    cursor = page.nextCursor ?? ''
    requireProof(!cursor || (page.data.length > 0 && !cursors.has(cursor)), 'Invalid IAM continuation')
    cursors.add(cursor)
  } while (cursor)
  return data
}

type AuditPage = z.infer<typeof AuditEventsResponse>
type AuditEvent = AuditPage['items'][number]

// All these collections are sets. Project columns in a fixed order, including
// nested binding subjects and directory references. Never retain raw rows.
const fingerprint = <T>(records: T[], fields: (row: T) => unknown) =>
  sha(records.map(row => sha(JSON.stringify(fields(row)))).sort().join(''))

// Tenant summaries disclose the Project and subject, not app UID or issuer.
// Correlate immutable operation IDs; issuer is checked on sessions and the row.
export async function audit(run: Approving | Comparing, owner: Reader) {
  const projectId = run.mapping.project
  const adoption = `adoption-${run.approval.plan.slice(0, 32)}`
  const wanted = new Set([adoption])
  const params = new URLSearchParams({ projectId, since: run.since, limit: '200' })
  if (run.phase === 'approve') params.set('operation', 'applications.access.audience-policy.update')
  else {
    wanted.add(run.ids.submitId).add(run.ids.approveId)
    if (run.before) params.set('until', run.before.until)
  }
  const events: AuditEvent[] = []
  const cursors = new Set<string>()
  const seen = new Set<string>()
  let until = params.get('until')
  do {
    const page = await owner.get<AuditPage>(`/api/v1/audit-events?${params}`)
    until ??= page.window.until
    requireProof(page.coverage.state === 'available' && page.coverage.indexedThrough === until &&
      Date.parse(page.window.since) === Date.parse(run.since) && page.window.until === until &&
      Date.parse(until) > Date.parse(run.since) && Date.parse(until) <= Date.parse(run.expiresAt),
    'Incomplete or unstable audit window')
    for (const event of page.items) {
      if (!wanted.has(event.requestId)) continue
      const received = Date.parse(event.receivedAt)
      requireProof(event.id && !seen.has(event.id) && event.scope.projectId === projectId &&
        event.target.kind === 'project' && event.target.id === projectId && event.actor.kind === 'User' &&
        received >= Date.parse(run.since) && received < Date.parse(until) &&
        (run.phase === 'approve' || event.requestId === adoption || received >= Date.parse(run.migrationUntil)),
      'Invalid or repeated correlated audit event')
      seen.add(event.id)
      events.push(event)
    }
    if (page.nextCursor === null) break
    requireProof(page.nextCursor && !cursors.has(page.nextCursor), 'Invalid audit continuation')
    cursors.add(page.nextCursor)
    params.set('cursor', page.nextCursor)
  } while (true)

  function evidence(requestId: string, operation: string, reason: string, subject: string) {
    const intent = reason.endsWith('.authorized')
    const matches = events.filter(e => e.requestId === requestId && e.reason === reason)
    requireProof(matches.length && matches.every(e => e.actor.subject === subject &&
      e.operation === `applications.access.${operation}` && e.outcome === 'Allowed' &&
      e.stage === (intent ? 'Intent' : 'Result') && e.status === (intent ? 202 : 200)), `Missing correlated audit: ${reason}`)
  }
  evidence(adoption, 'audience-policy.update', 'policy.authorized', run.owner.subject)
  evidence(adoption, 'audience-policy.update', 'policy.migrated', run.owner.subject)
  const fields = (e: AuditEvent) => [e.id, e.time, e.receivedAt, e.requestId, e.actor.subject, e.operation, e.reason, e.outcome, e.stage, e.status]
  if (run.phase !== 'approve') {
    requireProof(fingerprint(events.filter(e => e.requestId === adoption), fields) === run.migrationAudit, 'Migration audit changed after approval')
    evidence(run.ids.submitId, 'requests.submit', 'submit.authorized', run.former.subject)
    evidence(run.ids.approveId, 'requests.approve', 'approve.authorized', run.owner.subject)
    evidence(run.ids.approveId, 'requests.approve', 'approve.applied', run.owner.subject)
    evidence(run.ids.approveId, 'grant.apply', 'request-grant.authorized', run.owner.subject)
    evidence(run.ids.approveId, 'grant.apply', 'request-grant.applied', run.owner.subject)
  }
  return { until, audit: fingerprint(events, fields) }
}

export async function continuity(run: Comparing, owner: Reader, former: Pick<Actor, 'mine'>, access: ApplicationAccess) {
  requireProof(await hasRequestState(run, former, 'granted'),
    'The former owner no longer has access to the original URL')
  const requests = await rows<ApplicationAccessRequest>(owner, `${run.access}/requests`)
  const invitations = await rows<ApplicationInvitation>(owner, `${run.access}/invitations`)
  const users = await rows<ApplicationAccessUser>(owner, `${run.access}/users`)
  requireProof(requests.some(r => r.id === run.ids.requestId && r.state === 'approved' && samePerson(r, run.former) &&
    requestHash(r) === run.ids.request) && requests.some(r => r.state === 'pending' && r.issuer && r.subject && !samePerson(r, run.former)),
  'Need the approved handoff request and a separate pending request')
  requireProof(invitations.length && invitations.every(i => i.state && Number.isFinite(Date.parse(i.expiresAt))),
    'A real invitation history is required; this story never enables or sends invitations')
  requireProof(users.some(u => u.active && u.kind === 'member' && samePerson(u, run.former)), 'Former owner has no active member grant')
  requireProof(access.snapshot.roles.some(r => r.name === 'app-user' && isDeepStrictEqual(r.permissions, ['app:use'])) &&
    access.bindings.some(b => b.managedFor === 'share' && b.role === 'app-user' && b.projected &&
      b.subjects.some(s => s.kind === 'User' && samePerson(s, run.former))), 'Missing projected app-user share')
  const result = {
    requests: fingerprint(requests, r => [requestHash(r), r.state]),
    invitations: fingerprint(invitations, i => [i.id, i.state, i.expiresAt]),
    users: fingerprint(users, u => [u.id, u.issuer, u.subject, u.kind, u.active, u.expiresAt]),
    grants: fingerprint(access.bindings, b => [b.name, b.role, b.default, b.managedFor, b.etag, b.projected, b.organizationGroupSourceRef?.sourceUID,
      fingerprint(b.subjects, s => [s.kind, s.issuer, s.subject, s.name, s.action]),
      fingerprint(b.organizationPersonRefs ?? [], ref => [ref.sourceUID, ref.personID])]),
    ...await audit(run, owner),
  }
  if (run.before) {
    for (const field of Object.keys(snapshot.shape) as (keyof Snapshot)[]) {
      requireProof(result[field] === run.before[field], `Platform ${field} changed across Console removal`)
    }
  }
  run.finish(result)
}
