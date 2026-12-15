import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApplicationAccessRequestMutationResponse, MyApplicationAccessRequest } from '@appthrust/api-schema/platform-api'
import {
  audit, confirmIdentity, continuity, handoffInput, hasRequestState, hiddenIntake, minePath,
  personalApp, privateStep, requestAction, target, type Handoff,
} from '../e2e/support/application-iam-handoff'

// Synthetic wire projections only. No Playwright, network, session files or process environment.
const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const name = 'iam-handoff-sample1'
const project = 'pj-proof'
const app = 'personal'
const origin = `https://${name}.${project}.example.invalid`
const consoleOrigin = `https://console.${project}.example.invalid`
const dashboardOrigin = 'https://dashboard.example.invalid'
const issuer = 'https://issuer.example.invalid'
const former = { issuer, subject: 'former-principal' }
const owner = { issuer, subject: 'new-principal' }
const requestId = '679d08d2-e88d-7b9d-b27e-61b406983035'
const submitId = '995b2383-5393-4f90-b017-f0170100c198'
const approveId = '07326fa8-d5e3-4459-8ac3-6dc5b191e8aa'
const plan = 'a'.repeat(64)
const adoptionId = `adoption-${plan.slice(0, 32)}`
const projectPath = `/api/v1/projects/${project}`
const accessPath = `${projectPath}/applications/${app}/access`
const message = `Access for ${name}`
const key = 'private-intent-key'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'iam-handoff-'))
  directories.push(dir)
  const path = (stage: string) => join(dir, `${stage}.json`)
  function save(stage: string, value: unknown) {
    const text = JSON.stringify(value)
    writeFileSync(path(stage), text, { mode: 0o600 })
    return createHash('sha256').update(text).digest('hex')
  }
  const mapping = {
    project, app, origin, consoleAppId: '3bc9eb90-8587-45aa-8730-08542698e3ef', stackUid: 'stack-uid', sourceUid: 'source-uid',
    acceptRequests: true, target: { trustDomain: 'test', organizationUid: 'org-uid', projectUid: 'project-uid', applicationUid: 'app-uid', accessUid: 'access-uid' },
  }
  const release = { releaseVersion: '1.2.3', artifactDigest: `sha256:${'1'.repeat(64)}`, sourceRevision: '2'.repeat(40), releaseClosureDigest: `sha256:${'3'.repeat(64)}` }
  let time = Date.parse('2026-12-15T10:00:00Z')
  const review = {
    dashboardOrigin, consoleOrigin, expectedText: 'private app body', former, owner, mapping, publishId: 'personal-url',
    notBefore: new Date(time - 60_000).toISOString(), expiresAt: new Date(time + 3_600_000).toISOString(),
    api: release, dashboard: { ...release, artifactDigest: `sha256:${'4'.repeat(64)}` },
    console: { releaseVersion: '1.2.0', artifactDigest: `sha256:${'5'.repeat(64)}` },
    legacy: { releaseId: 'legacy-release', artifactDigest: `sha256:${'6'.repeat(64)}` },
  }
  const activation = {
    ...mapping, digest: plan, state: 'platform', legacyScope: 'private', legacyIntake: 'personal-hidden',
    platformIntake: 'members', platformAllMembers: false,
  }
  const serving = { releaseId: 'app-release', artifactDigest: `sha256:${'7'.repeat(64)}`, commitSha: '8'.repeat(40), sourceDigest: `sha256:${'9'.repeat(64)}` }
  const approval = { ...serving, plan, policyETag: 'b'.repeat(64) }
  const env: Record<string, string> = {
    APPTHRUST_E2E_LIVE_APPLICATION_IAM_HANDOFF: '1', APPTHRUST_E2E_IAM_HANDOFF_DIR: dir,
    APPTHRUST_E2E_IAM_HANDOFF_REVIEW_SHA256: save('review', review), APPTHRUST_E2E_IAM_HANDOFF_APPROVED_PLAN_SHA256: plan,
  }
  function phase<P extends Handoff['phase']>(value: P) {
    const run = handoffInput({ ...env, APPTHRUST_E2E_IAM_HANDOFF_PHASE: value }, () => time)
    if (run.phase !== value) throw new Error('Unexpected phase')
    return run as Extract<Handoff, { phase: P }>
  }

  const publication = {
    id: review.publishId, applicationId: app, projectId: project, publicUrl: origin + '/', serving: true,
    access: { mode: 'Authenticated' }, exposure: { enforcement: 'AppVerified', reach: 'Assigned' },
    runningAccessCheck: { state: 'passed', policyRevision: 'app-access/v2', reason: 'AllServingVersionsPassed', servingVersions: [{ ...serving }] },
  }
  const installation = { id: 'console-install', definitionId: 'builder-console', url: consoleOrigin, projectId: project }
  const share = {
    role: 'app-user', name: 'app-share', projected: true, managedFor: 'share', etag: 'binding/1',
    subjects: [{ kind: 'User', ...owner }],
  }
  const refs = [{ sourceUID: mapping.sourceUid, personID: 'one' }, { sourceUID: mapping.sourceUid, personID: 'two' }]
  const access = {
    applicationUID: mapping.target.applicationUid, organizationSource: { sourceUID: mapping.sourceUid }, targetKind: 'ApplicationAccess',
    standardAccess: true, canManageBindings: true, pending: false, digest: 'accepted', acceptedDigest: 'accepted',
    snapshot: { roles: [{ name: 'app-user', permissions: ['app:use'] }] },
    bindings: [share, { name: 'readers', role: 'reader', subjects: [], organizationPersonRefs: refs, projected: true }],
  }
  const policy = { etag: approval.policyETag, applied: true, acceptRequests: true, effective: { acceptRequests: true } }
  const installations = [{ ...installation }]
  const dashboard = { ...review.dashboard }
  const api = { schemaVersion: 'platform-release-identity/v1', component: 'platform-api', ...review.api }
  const sessions = { former: { ...former, platformAdmin: false }, owner: { ...owner, platformAdmin: false } }
  const mine: MyApplicationAccessRequest = { exists: false }
  const legacy = { appName: name, exists: false }
  const migrationAt = new Date(time + 1000).toISOString()
  const migrationUntil = new Date(time + 2000).toISOString()
  const at = new Date(time + 2500).toISOString()
  const until = new Date(time + 3000).toISOString()
  const request = { ...former, id: requestId, message, requestedAt: at, expiresAt: review.expiresAt, state: 'approved' }
  const requests = [request, { ...request, id: 'pending-id', subject: 'other-member', message: 'private message', state: 'pending' }]
  const invitations = ['invite-1', 'invite-2'].map(id => ({ id, state: 'expired', expiresAt: review.notBefore }))
  const users = [former, owner].map((person, index) => ({ ...person, id: `member-${index}`, kind: 'member', active: true }))
  function event(requestId: string, subject: string, operation: string, reason: string) {
    const intent = reason.endsWith('.authorized')
    const receivedAt = requestId === adoptionId ? migrationAt : at
    return {
      id: `event-${reason}`, requestId, actor: { kind: 'User', subject }, scope: { projectId: project }, target: { kind: 'project', id: project },
      time: receivedAt, receivedAt, operation: `applications.access.${operation}`, reason,
      outcome: 'Allowed', stage: intent ? 'Intent' : 'Result', status: intent ? 202 : 200,
    }
  }
  const events = [
    event(adoptionId, owner.subject, 'audience-policy.update', 'policy.authorized'),
    event(adoptionId, owner.subject, 'audience-policy.update', 'policy.migrated'),
    event(submitId, former.subject, 'requests.submit', 'submit.authorized'),
    event(approveId, owner.subject, 'requests.approve', 'approve.authorized'),
    event(approveId, owner.subject, 'requests.approve', 'approve.applied'),
    event(approveId, owner.subject, 'grant.apply', 'request-grant.authorized'),
    event(approveId, owner.subject, 'grant.apply', 'request-grant.applied'),
  ]
  const coverage = { state: 'available', indexedThrough: until }
  function response(status: 200 | 201 | 202): ApplicationAccessRequestMutationResponse {
    const submit = status === 201
    return {
      resource: { ...request, state: submit ? 'pending' : status === 202 ? 'applying' : 'approved' },
      operation: {
        id: submit ? submitId : approveId, type: `applications.access.requests.${submit ? 'submit' : 'approve'}`,
        writeChannel: 'W', state: status === 202 ? 'accepted' : 'succeeded', idempotencyKey: key, createdAt: at,
        resource: { kind: 'ApplicationAccessRequest', id: requestId, ...(submit ? {} : { projectId: project, applicationId: app }) },
        links: { self: submit ? minePath : `${accessPath}/requests/${requestId}/approve` },
      },
    }
  }

  function actor(run: Handoff, role: 'former' | 'owner') {
    function read(route: string, base = dashboardOrigin, status = 200) {
      const { pathname, searchParams } = new URL(route, base)
      if (base === consoleOrigin && run.phase !== 'hidden' && run.phase !== 'approve') throw new Error('Unexpected Console dependency')
      if (pathname === '/api/v1/auth/whoami') return sessions[role]
      if (base === consoleOrigin) {
        if (pathname === '/releasez') return review.console
        if (role === 'former' && pathname === `/api/console/apps/${mapping.consoleAppId}` && status === 404) return { error: 'not_found' }
        if (role === 'former' && route === `/api/console/access-requests/mine?appName=${name}`) return legacy
        if (pathname === '/api/console/me') return { projectId: project, person: owner }
        if (pathname === `/api/console/apps/${mapping.consoleAppId}`) return {
          id: mapping.consoleAppId, appName: name, applicationId: app, path: `-/personal/${mapping.consoleAppId}`, stackId: 'stack',
          permissions: { maintain: true }, owners: [owner], createdBy: former, applicationIAM: run.phase === 'hidden' ? undefined : 'platform',
          share: { scope: 'private', groupIds: [], extraPersonIds: [] },
        }
      }
      if (pathname === '/releasez') return dashboard
      if (pathname === '/api/v1/release-identity') return api
      if (pathname === projectPath) return { id: project, uid: mapping.target.projectUid, name }
      if (pathname === `${projectPath}/app-installations`) return { data: installations, meta: { total: installations.length } }
      if (pathname === accessPath) return access
      if (pathname === `${accessPath}/audience-policy`) return policy
      if (pathname === `${projectPath}/publishes` && searchParams.get('applicationId') === app) return {
        meta: { total: 1 }, data: [run.phase === 'hidden' ? {
          ...publication, access: { mode: 'Authenticated', authorization: { external: { appInstallation: installation.id } } },
          exposure: { enforcement: 'EdgeAuthorizer' }, runningAccessCheck: { servingVersions: [review.legacy] },
        } : publication],
      }
      const second = searchParams.get('cursor') === 'page+/2'
      if (pathname === '/api/v1/audit-events' && searchParams.get('projectId') === project) {
        const operation = searchParams.get('operation')
        const items = events.filter(e => !operation || e.operation === operation)
        if (run.phase === 'after-removal' && searchParams.get('until') !== until) throw new Error('Audit window not pinned')
        return {
          items: second ? items.slice(1) : items.slice(0, 1), nextCursor: second ? null : 'page+/2',
          coverage: operation ? { ...coverage, indexedThrough: migrationUntil } : coverage,
          window: { since: searchParams.get('since'), until: operation ? migrationUntil : until },
        }
      }
      for (const [kind, rows] of Object.entries({ requests, users, invitations })) {
        if (pathname === `${accessPath}/${kind}`) return second || rows.length <= 1
          ? { data: second ? rows.slice(1) : rows } : { data: rows.slice(0, 1), nextCursor: 'page+/2' }
      }
      throw new Error('Unexpected offline request')
    }
    const reader = { async get<T>(route: string, base?: string, status?: number) { return read(route, base, status) as T } }
    return { ...reader, identify: (base?: string) => confirmIdentity(run, reader, role, base), async mine() { return mine } }
  }
  async function observe(run: Handoff) {
    const manager = actor(run, 'owner')
    const requester = actor(run, 'former')
    await manager.identify()
    await requester.identify()
    const model = await target(run, manager)
    if (run.phase === 'hidden' || run.phase === 'approve') await personalApp(run, manager)
    return { manager, requester, model }
  }
  async function migrate() {
    const hidden = phase('hidden')
    const { requester } = await observe(hidden)
    await hiddenIntake(hidden, requester)
    hidden.finish()
    time += 2000
    Object.assign(mine, { exists: true, state: 'available', returnUrl: origin })
    save('activation', activation)
    env.APPTHRUST_E2E_IAM_HANDOFF_APPROVAL_SHA256 = save('approval', approval)
    return phase('approve')
  }
  async function approve() {
    const run = await migrate()
    const { manager, requester } = await observe(run)
    expect(await hasRequestState(run, requester, 'available')).toBe(true)
    run.start(await audit(run, manager))
    const submitted = requestAction(run, response(201), 201, key)
    Object.assign(mine, { state: 'pending', id: submitted.requestId })
    expect(await hasRequestState(run, requester, { pending: submitted.requestId })).toBe(true)
    const decided = requestAction(run, response(202), 202, key, submitted)
    delete mine.id
    mine.state = 'granted'
    share.subjects.unshift({ kind: 'User', ...former })
    time += 1000
    run.finish({ requestId: submitted.requestId, request: submitted.request, submitId: submitted.operationId, approveId: decided.operationId })
  }
  async function compare(stage: 'before-removal' | 'after-removal') {
    const run = phase(stage)
    const { manager, requester, model } = await observe(run)
    await continuity(run, manager, requester, model)
  }
  return {
    env, path, save, phase, migrate, observe, response, approve, compare, review, activation, approval, publication, access, policy,
    installations, dashboard, api, sessions, legacy, mine, requests, invitations, users, events, coverage, share, refs,
  }
}

describe('private IAM handoff evidence', () => {
  test('retains the same history across pagination, reordered rows, binding subjects and unrelated audit activity', async () => {
    const f = fixture()
    await f.approve()
    await f.compare('before-removal')
    f.installations.pop()
    f.share.subjects.reverse()
    f.refs.reverse()
    f.access.bindings.reverse()
    f.requests.reverse()
    f.invitations.reverse()
    f.users.reverse()
    f.events.reverse()
    f.events.push({ ...f.events[0], requestId: 'unrelated', id: 'unrelated' })
    await f.compare('after-removal')
    const receipt = (name: string) => JSON.parse(readFileSync(f.path(name), 'utf8'))
    expect(receipt('after-removal').data).toEqual(receipt('before-removal').data)
    for (const stage of ['hidden', 'write-started', 'approved', 'before-removal', 'after-removal']) {
      const text = readFileSync(f.path(stage), 'utf8')
      for (const value of [key, issuer, former.subject, owner.subject, origin, message, 'private message', 'invite-1']) expect(text).not.toContain(value)
      expect(statSync(f.path(stage)).mode & 0o077).toBe(0)
    }
    for (const phase of ['hidden', 'approve', 'before-removal', 'after-removal'] as const) expect(() => f.phase(phase)).toThrow('already attempted')
  })

  test('denies disclosure, an already assigned former owner and a different personal request', async () => {
    const f = fixture()
    f.legacy.exists = true
    await expect(f.migrate()).rejects.toThrow('disclosed')
    f.legacy.exists = false
    f.mine.returnUrl = origin
    await expect(f.migrate()).rejects.toThrow('disclosed')
    delete f.mine.returnUrl
    const run = await f.migrate()
    const { requester } = await f.observe(run)
    Object.assign(f.mine, { state: 'pending', id: 'another-request' })
    expect(await hasRequestState(run, requester, { pending: requestId })).toBe(false)
    f.share.subjects.push({ ...former, kind: 'User' })
    await expect(f.observe(run)).rejects.toThrow('already has a direct')
  })

  test('requires the real write-ahead marker and fences interrupted and concurrent approvals', async () => {
    const f = fixture()
    expect(() => f.phase('approve')).toThrow('Missing hidden')
    const run = await f.migrate()
    const competing = f.phase('approve')
    const { manager } = await f.observe(run)
    const migration = await audit(run, manager)
    expect(() => run.finish({ requestId, submitId, approveId, request: plan })).toThrow('transition')
    run.start(migration)
    expect(() => competing.start(migration)).toThrow('fresh handoff receipt')
    expect(() => f.phase('approve')).toThrow('already attempted')
    expect(() => f.phase('before-removal')).toThrow('Missing approved')
    expect(existsSync(f.path('approved'))).toBe(false)
  })

  test('refuses stale or re-pinned receipts, missing prerequisites, an expired review and a foreign activation', async () => {
    const f = fixture()
    await f.approve()
    expect(() => f.phase('after-removal')).toThrow('Missing before-removal')
    f.save('activation', { ...f.activation, target: { ...f.activation.target, accessUid: 'other' } })
    expect(() => f.phase('before-removal')).toThrow('immutable target')
    f.save('activation', f.activation)
    const pin = f.save('approval', { ...f.approval, policyETag: 'c'.repeat(64) })
    expect(() => f.phase('before-removal')).toThrow('operator-approved')
    f.env.APPTHRUST_E2E_IAM_HANDOFF_APPROVAL_SHA256 = pin
    expect(() => f.phase('before-removal')).toThrow('Approval changed')
    f.env.APPTHRUST_E2E_IAM_HANDOFF_APPROVAL_SHA256 = f.save('approval', f.approval)
    await f.compare('before-removal')
    const old = JSON.parse(readFileSync(f.path('approved'), 'utf8'))
    f.save('approved', { ...old, data: { ...old.data, approveId: '21d7dc06-af69-46e1-8884-398f4ca2a227' } })
    expect(() => f.phase('after-removal')).toThrow('Invalid before-removal')
    unlinkSync(f.path('write-started'))
    expect(() => f.phase('after-removal')).toThrow('Missing write-started')
    f.env.APPTHRUST_E2E_IAM_HANDOFF_REVIEW_SHA256 = f.save('review', { ...f.review, expiresAt: f.review.notBefore })
    expect(() => f.phase('after-removal')).toThrow('window')
  })

  test('correlates the personal submit with one scoped decision, not an HTTP success or a reused operation', async () => {
    const f = fixture()
    const run = await f.migrate()
    const submit = f.response(201)
    expect(() => requestAction(run, submit, 201, key)).toThrow('Uncorrelated')
    const { manager } = await f.observe(run)
    run.start(await audit(run, manager))
    const stale = f.response(201)
    stale.operation.createdAt = stale.resource.requestedAt = run.since
    expect(() => requestAction(run, stale, 201, key)).toThrow('Uncorrelated')
    const sent = requestAction(run, submit, 201, key)
    expect(requestAction(run, f.response(200), 200, key, sent)).toMatchObject({ operationId: approveId, requestId })
    expect(() => requestAction(run, submit, 201, 'different-key')).toThrow('Uncorrelated')
    expect(() => requestAction(run, submit, 200, key)).toThrow('new pending')
    const wrong = f.response(201)
    wrong.resource.issuer = 'other-issuer'
    expect(() => requestAction(run, wrong, 201, key)).toThrow('Uncorrelated')
    for (const change of [
      (r: typeof submit) => { r.operation.resource.applicationId = 'other' },
      (r: typeof submit) => { r.operation.resource.projectId = 'other' },
      (r: typeof submit) => { r.operation.resource.id = submitId },
      (r: typeof submit) => { r.operation.replayed = true },
      (r: typeof submit) => { r.operation.id = submitId },
      (r: typeof submit) => { r.operation.state = 'accepted' },
      (r: typeof submit) => { r.resource.message = 'not ours' },
      (r: typeof submit) => { r.resource.subject = owner.subject },
      (r: typeof submit) => { r.resource.expiresAt = new Date(Date.parse(r.resource.expiresAt) + 1000).toISOString() },
    ]) {
      const decision = f.response(200)
      change(decision)
      expect(() => requestAction(run, decision, 200, key, sent)).toThrow(/Uncorrelated|Wrong approval/)
    }
  })

  const refusals: [string, (f: ReturnType<typeof fixture>) => void, string][] = [
    ['another Application UID', f => { f.access.applicationUID = 'replacement' }, 'incarnation'],
    ['wrong publication', f => { f.publication.applicationId = 'other' }, 'publication'],
    ['another Directory', f => { f.access.organizationSource.sourceUID = 'other' }, 'ordinary Application'],
    ['another release', f => { f.publication.runningAccessCheck.servingVersions[0].releaseId = 'replacement' }, 'serving release'],
    ['changed digest', f => { f.publication.runningAccessCheck.servingVersions[0].artifactDigest = f.review.legacy.artifactDigest }, 'serving release'],
    ['mixed rollout', f => { f.publication.runningAccessCheck.servingVersions.push({ ...f.approval, releaseId: 'other' }) }, 'serving release'],
    ['legacy build proof', f => { f.publication.runningAccessCheck.policyRevision = 'app-access/v1' }, 'IAM build'],
    ['wrong source', f => { f.publication.runningAccessCheck.servingVersions[0].commitSha = 'f'.repeat(40) }, 'IAM build'],
    ['changed API artifact', f => { f.api.artifactDigest = 'replacement' }, 'API release'],
    ['changed Dashboard source', f => { f.dashboard.sourceRevision = 'replacement' }, 'API release'],
    ['changed policy', f => { f.policy.etag = '1'.repeat(64) }, 'policy revision'],
    ['unapplied intake', f => { f.policy.applied = false }, 'policy revision'],
    ['switched owner', f => { f.sessions.owner.subject = former.subject }, 'owner browser identity'],
    ['same subject in another issuer', f => { f.sessions.former.issuer = 'other' }, 'former browser identity'],
    ['administrator session', f => { f.sessions.owner.platformAdmin = true }, 'owner browser identity'],
    ['wrong personal return URL', f => { f.mine.returnUrl = consoleOrigin }, 'original URL'],
    ['lost pending request', f => { f.requests.pop() }, 'separate pending'],
    ['unrelated approved request', f => { f.requests[0].id = 'other' }, 'approved handoff'],
    ['changed approved row', f => { f.requests[0].message = 'different' }, 'approved handoff'],
    ['no invitation history', f => { f.invitations.length = 0 }, 'real invitation'],
    ['lost member grant', f => { f.users[0].active = false }, 'active member'],
    ['wrong projected principal', f => { f.share.subjects[0].issuer = 'other' }, 'projected app-user'],
    ['unprojected share', f => { f.share.projected = false }, 'projected app-user'],
    ['grant escalation', f => { f.access.snapshot.roles[0].permissions.push('access:manage') }, 'projected app-user'],
    ['partial audit', f => { f.coverage.state = 'partial' }, 'audit window'],
    ['switched audit target', f => { f.events[3].target.id = 'other' }, 'correlated audit event'],
    ['another migration audit', f => { f.events[1].id = 'replacement' }, 'Migration audit'],
    ['wrong approver', f => { f.events[3].actor.subject = former.subject }, 'approve.authorized'],
    ['wrong requester', f => { f.events[2].actor.subject = owner.subject }, 'submit.authorized'],
    ['grant assigned to request instead of decision', f => { f.events[6].requestId = requestId }, 'request-grant.applied'],
    ['dropped grant audit', f => { f.events.pop() }, 'request-grant.applied'],
    ['dropped decision audit', f => { f.events.splice(4, 1) }, 'approve.applied'],
    ['wrong audit stage', f => { f.events[5].stage = 'Result' }, 'request-grant.authorized'],
  ]
  for (const [label, change, reason] of refusals) {
    test(`cannot take a green baseline with ${label}`, async () => {
      const f = fixture()
      await f.approve()
      change(f)
      await expect(f.compare('before-removal')).rejects.toThrow(reason)
      expect(existsSync(f.path('before-removal'))).toBe(false)
    })
  }

  test('requires a real removal and refuses partial losses even with all headline witnesses present', async () => {
    const f = fixture()
    await f.approve()
    await f.compare('before-removal')
    await expect(f.compare('after-removal')).rejects.toThrow('Console installation')
    f.installations.pop()
    f.invitations.pop()
    await expect(f.compare('after-removal')).rejects.toThrow('invitations changed')
    f.invitations.push({ ...f.invitations[0], id: 'invite-2' })
    f.refs.pop()
    await expect(f.compare('after-removal')).rejects.toThrow('grants changed')
    f.refs.push({ sourceUID: f.review.mapping.sourceUid, personID: 'two' })
    f.events[2].id = 'substituted'
    await expect(f.compare('after-removal')).rejects.toThrow('audit changed')
    expect(existsSync(f.path('after-removal'))).toBe(false)
  })

  test('does not surface underlying transport or browser diagnostics', async () => {
    await expect(privateStep(async () => { throw new Error(`browser body ${message}`) })).rejects.toThrow(/^Private IAM handoff step failed$/)
  })
})
