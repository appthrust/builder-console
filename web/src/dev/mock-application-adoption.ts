// Dev-only first-manager adoption routes of the mock Platform API (mounted by ./mock-platform.ts):
// `GET /projects/{id}/application-authority-coverage`, `GET|POST /projects/{id}/applications/{app}/authority-bindings`,
// `GET /projects/{id}/applications/{app}/authority/explanation`, `GET /identity/search?q=`,
// `POST /identity/profiles` and `GET /groups`. A fixture for screen tests, not integration evidence.
// - Applications: the platform mock's seeded apps, plus `old-report` (no console record) and `tracker`
//   (owned by an AppInstallation). `mitsumori` has a manager (山田); `kintai` and `keihi` have a `protected`
//   candidate (田中, 山田), `nippo` a `recorded` one (鈴木); the rest have none (no protected marker, so no
//   Platform candidate).
//   A binding counts only on its app's current UID; the count is distinct subjects of Admin bindings, a Claim
//   group counts once, and an empty Local group (`kanri-empty`) does not count.
// - Coverage, binding writes and identity reads need Project management: the console mock's Admin
//   persona (`mockLifecycleAccess().canManageProject`); anyone else gets 403.
// - The identity directory is the console mock's signed-in people and realm-only users (issuer below).
// - `POST /api/v1/__mock/adoption {coverage?, recreate?, conflict?, refuse?, identitySearch?, developer?}`:
//   `coverage: 'unavailable'` makes coverage answer 503 (an incomplete inventory), `'ok'` restores it;
//   `recreate: <app>` re-creates the app under a new UID (its bindings go), so a write for the old UID answers 412;
//   `conflict: {app, subject}` lets another administrator create the app's adoption binding first (`subject` is a
//   binding subject), so the next write answers 409; `refuse: 403 | 503` makes the next binding write answer that
//   status; `identitySearch: 'forbidden' | 'ok'` makes identity reads answer 403 (no `identity.search`) or not;
//   `developer: {app, personId}` grants scoped development on one app; null revokes it. The explanation reports that
//   developer (and a Project administrator) as managing the app, with `project.network.write` for the first URL.
// Reset (`POST /api/v1/__mock/reset`) calls `resetApplicationAdoption`.
import { mockIdentities, mockLifecycleAccess, mockPersonSubject, mockSubject } from './mock-console'
import type { MockRoute } from './mock-platform'

const ISSUER = 'https://id.appthrust.test/realms/commerce'
const P = '/api/v1/projects/([^/]+)'
const NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/

type User = { kind: 'User'; issuer: string; subject: string }
type Subject = User | { kind: 'Group'; name: string }
interface Binding { name: string; role: string; subjects: Subject[]; uid: string; version?: number }
interface Candidate { source: string; strength: 'protected' | 'recorded'; subject: User; recordedAt?: string }
interface MockApplication { name: string; uid: string; generation: number; installation: boolean; candidates: Candidate[]; bindings: Binding[] }

const user = (subject: string): User => ({ kind: 'User', issuer: ISSUER, subject })
const uidOf = (index: number, generation: number) =>
  `${(index + 1).toString(16).padStart(8, '0')}-a0b1-4c2d-8e3f-${generation.toString(16).padStart(12, '0')}`

const GROUPS = [
  { name: 'sales-leads', displayName: '営業リーダー', source: { kind: 'Claim', claim: { issuer: ISSUER, value: '/sales/leads' } }, referencedBy: 0 },
  { name: 'soumu-staff', displayName: '総務スタッフ', source: { kind: 'Claim', claim: { issuer: ISSUER, value: '/soumu' } }, referencedBy: 0 },
  // Named like the 営業企画部 department, yet unrelated to it; a Local group nobody is in yet.
  { name: 'kanri-empty', displayName: '営業企画部', source: { kind: 'Local' }, referencedBy: 0 },
]
const EMPTY_LOCAL_GROUPS: Record<string, true> = { 'kanri-empty': true }

interface AdoptionState {
  apps: MockApplication[]
  coverageUnavailable: boolean
  refuse?: 403 | 503
  identityForbidden: boolean
  developer?: { app: string; subject: string }
}

function seed(names: readonly string[]): AdoptionState {
  const apps = [...names, 'old-report', 'tracker'].map((name, index): MockApplication => ({
    name, uid: uidOf(index, 1), generation: 1, installation: name === 'tracker', candidates: [], bindings: [],
  }))
  const app = (name: string) => apps.find((entry) => entry.name === name)
  const mitsumori = app('mitsumori')
  if (mitsumori) mitsumori.bindings.push({ name: 'creator-mitsumori', role: 'Admin', subjects: [user('sub-yamada')], uid: mitsumori.uid })
  app('kintai')?.candidates.push({ source: 'creator-grant-owed', strength: 'protected', subject: user('sub-tanaka') })
  app('keihi')?.candidates.push({ source: 'creator-grant-owed', strength: 'protected', subject: user('sub-yamada') })
  app('nippo')?.candidates.push({ source: 'creator-record', strength: 'recorded', subject: user('sub-suzuki'), recordedAt: '2026-10-02T04:11:09Z' })
  return { apps, coverageUnavailable: false, identityForbidden: false }
}

let names: readonly string[] = []
let state: AdoptionState = seed(names)

export function resetApplicationAdoption(): void {
  state = seed(names)
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const error = (status: number, code: string, message: string) => json({ error: { code, message } }, status)
const forbidden = (action: string) => error(403, 'forbidden', `${action} is required`)
const manages = () => mockLifecycleAccess().canManageProject

const current = (app: MockApplication) => app.bindings.filter((binding) => binding.uid === app.uid)
const usable = (subject: Subject) => subject.kind === 'User' || !Object.hasOwn(EMPTY_LOCAL_GROUPS, subject.name)
const managers = (app: MockApplication) =>
  new Set(current(app).filter((binding) => binding.role === 'Admin').flatMap((binding) => binding.subjects.filter(usable).map((subject) => JSON.stringify(subject)))).size
const wireBinding = (projectId: string, app: MockApplication, binding: Binding) =>
  ({ name: binding.name, role: binding.role, subjects: binding.subjects, projectId, application: app.name })

function validSubject(value: unknown): value is Subject {
  if (!value || typeof value !== 'object') return false
  const subject = value as Record<string, unknown>
  if (subject.kind === 'User') return typeof subject.issuer === 'string' && subject.issuer !== '' && typeof subject.subject === 'string' && subject.subject !== ''
  return subject.kind === 'Group' && typeof subject.name === 'string' && NAME.test(subject.name)
}

const profile = (identity: { subject: string; email: string; displayName: string }) => ({ issuer: ISSUER, ...identity })

const transferRow = (projectId: string, app: MockApplication, binding: Binding) => ({
  ...wireBinding(projectId, app, binding), projectUid: 'project-uid-commerce', applicationUid: app.uid,
  uid: `${binding.name}-${app.uid}`, resourceVersion: String(binding.version ?? 1),
})
const transferable = (binding: Binding) =>
  binding.role === 'Admin' && binding.subjects.length === 1 && binding.subjects[0]?.kind === 'User'
const managesApp = (name: string) => manages() || scopedDeveloper(name)

export function scopedDeveloper(app: string): boolean {
  return state.developer?.app === app && state.developer.subject === mockSubject() && mockLifecycleAccess().member
}

/** The adoption routes over the platform mock's seeded app names (kept for every reset). */
export function mockApplicationAdoptionRoutes(seededNames: readonly string[]): MockRoute[] {
  names = seededNames
  state = seed(names)
  return [
    ['GET', new RegExp(`^${P}/application-authority-coverage$`), (match) => {
      if (!manages()) return forbidden('project.manage')
      if (state.coverageUnavailable) return error(503, 'unavailable', 'the application inventory is incomplete; retry later')
      return json({
        projectId: match[1], projectUID: 'project-uid-commerce',
        applications: state.apps.map((app) => {
          const count = managers(app)
          return {
            application: app.name, applicationUid: app.uid, management: count > 0 ? 'managed' : 'unmanaged', applicationManagers: count,
            appInstallationManaged: app.installation, candidates: count > 0 || app.installation ? [] : app.candidates,
          }
        }),
      })
    }],
    ['GET', new RegExp(`^${P}/applications/([^/]+)/authority-bindings/transfer-options$`), (match) => {
      const name = decodeURIComponent(match[2]!)
      if (!managesApp(name)) return forbidden('project.manage')
      const app = state.apps.find(entry => entry.name === name)
      return json(app ? current(app).filter(transferable).map(binding => transferRow(match[1]!, app, binding)) : [])
    }],
    ['GET', new RegExp(`^${P}/applications/([^/]+)/authority-bindings/transfer-candidates$`), (match, _, url) => {
      if (!managesApp(decodeURIComponent(match[2]!))) return forbidden('project.manage')
      const email = url.searchParams.get('email')?.trim().toLowerCase()
      const hits = mockIdentities().filter(person => person.email.toLowerCase() === email)
      return json(hits.length === 1 ? hits.map(profile) : [])
    }],
    ['PUT', new RegExp(`^${P}/applications/([^/]+)/authority-bindings/([^/]+)/transfer$`), async (match, request) => {
      const name = decodeURIComponent(match[2]!)
      if (!managesApp(name)) return forbidden('project.manage')
      const app = state.apps.find(entry => entry.name === name)
      const binding = app && current(app).find(entry => entry.name === decodeURIComponent(match[3]!) && transferable(entry))
      if (!app || !binding) return error(404, 'not_found', 'manager not found')
      const target = transferRow(match[1]!, app, binding)
      const body = await request.json() as { projectUid: string; applicationUid: string; bindingUid: string; resourceVersion: string; previous: User; successor: User }
      const before = binding.subjects[0]
      if (body.applicationUid !== app.uid || body.projectUid !== target.projectUid || body.bindingUid !== target.uid ||
        body.resourceVersion !== target.resourceVersion || before?.kind !== 'User' || before.subject !== body.previous?.subject ||
        before.issuer !== body.previous?.issuer) return error(412, 'precondition_failed', 'manager changed')
      if (body.successor?.issuer !== ISSUER || body.successor.subject === before.subject ||
        !mockIdentities().some(person => person.subject === body.successor.subject)) return error(400, 'invalid_argument', 'invalid successor')
      binding.subjects = [user(body.successor.subject)]
      binding.version = (binding.version ?? 1) + 1
      return json(transferRow(match[1]!, app, binding))
    }],
    ['GET', new RegExp(`^${P}/applications/([^/]+)/authority-bindings$`), (match) => {
      const app = state.apps.find((entry) => entry.name === decodeURIComponent(match[2]!))
      if (!app) return error(404, 'not_found', 'application not found')
      return json(current(app).map((binding) => wireBinding(match[1]!, app, binding)))
    }],
    ['POST', new RegExp(`^${P}/applications/([^/]+)/authority-bindings$`), async (match, request) => {
      const refuse = state.refuse
      state.refuse = undefined
      if (refuse === 403 || !manages()) return forbidden('project.manage')
      if (refuse === 503) return error(503, 'unavailable', 'authority bindings are temporarily unavailable')
      const app = state.apps.find((entry) => entry.name === decodeURIComponent(match[2]!))
      if (!app) return error(404, 'not_found', 'application not found')
      const body = await request.json() as { name?: unknown; role?: unknown; applicationUid?: unknown; subjects?: unknown }
      if (typeof body.name !== 'string' || !NAME.test(body.name) || body.name.length > 63) return error(400, 'invalid_argument', 'name must be a DNS label')
      if (body.role !== 'Admin' && body.role !== 'Editor' && body.role !== 'Viewer') return error(422, 'unprocessable_entity', 'unknown role')
      if (!Array.isArray(body.subjects) || body.subjects.length === 0 || !body.subjects.every(validSubject)) return error(400, 'invalid_argument', 'subjects are invalid')
      if (body.applicationUid !== undefined && body.applicationUid !== app.uid) return error(412, 'precondition_failed', 'the application UID no longer matches')
      if (app.bindings.some((binding) => binding.name === body.name)) return error(409, 'already_exists', `authority binding ${body.name} already exists`)
      const binding: Binding = { name: body.name, role: body.role, subjects: body.subjects, uid: app.uid }
      app.bindings.push(binding)
      return json(wireBinding(match[1]!, app, binding), 201)
    }],
    ['GET', new RegExp(`^${P}/applications/([^/]+)/authority/explanation$`), (match) => {
      const caller = mockLifecycleAccess()
      if (!caller.member) return forbidden('project.read')
      const application = decodeURIComponent(match[2]!)
      const actions = ['project.application.read', 'project.database.read']
      const developer = scopedDeveloper(application)
      if (caller.canCreateApps || developer) {
        actions.push('project.application.write', 'project.database.write', 'project.database.data.read', 'project.database.data.write', 'project.network.write')
      }
      return json({ projectId: match[1], application, canManage: caller.canManageProject || developer, actions: actions.map((action) => ({ action, grants: [] })) })
    }],
    ['GET', /^\/api\/v1\/identity\/search$/, (_, __, url) => {
      if (!manages() || state.identityForbidden) return forbidden('identity.search')
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
      if (!q) return error(400, 'invalid_argument', 'q is required')
      return json(mockIdentities()
        .filter((identity) => [identity.email, identity.displayName, identity.subject].some((value) => value.toLowerCase().includes(q)))
        .map(profile))
    }],
    ['POST', /^\/api\/v1\/identity\/profiles$/, async (_, request) => {
      if (!manages() || state.identityForbidden) return forbidden('identity.search')
      const body = await request.json() as { users?: Array<{ issuer?: string; subject?: string }> }
      if (!Array.isArray(body.users)) return error(400, 'invalid_argument', 'users must be an array')
      const wanted = body.users.filter((entry) => entry.issuer === ISSUER).map((entry) => entry.subject)
      return json({ profiles: mockIdentities().filter((identity) => wanted.includes(identity.subject)).map(profile) })
    }],
    ['GET', /^\/api\/v1\/groups$/, () => json(GROUPS)],
    ['POST', /^\/api\/v1\/__mock\/adoption$/, async (_, request) => {
      const body = await request.json() as {
        coverage?: 'ok' | 'unavailable'; recreate?: string; conflict?: { app: string; subject: Subject }; refuse?: 403 | 503
        identitySearch?: 'ok' | 'forbidden'; developer?: { app: string; personId: string } | null
      }
      if (body.coverage) state.coverageUnavailable = body.coverage === 'unavailable'
      if (body.identitySearch) state.identityForbidden = body.identitySearch === 'forbidden'
      if (body.developer === null) delete state.developer
      else if (body.developer) {
        const subject = mockPersonSubject(body.developer.personId)
        if (!subject || !NAME.test(body.developer.app)) return error(400, 'invalid_argument', 'unknown developer or invalid app')
        state.developer = { app: body.developer.app, subject }
      }
      if (body.refuse) state.refuse = body.refuse
      const recreated = state.apps.find((entry) => entry.name === body.recreate)
      if (recreated) {
        recreated.generation += 1
        recreated.uid = uidOf(state.apps.indexOf(recreated), recreated.generation)
        recreated.bindings = []
      }
      const conflicted = state.apps.find((entry) => entry.name === body.conflict?.app)
      if (conflicted && body.conflict) conflicted.bindings.push({ name: `adopted-${conflicted.uid}`, role: 'Admin', subjects: [body.conflict.subject], uid: conflicted.uid })
      return json({ ok: true })
    }],
  ]
}
