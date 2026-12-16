// Dev-only in-memory implementation of the console contract (`/api/console/*`)
// and of the slice of the Directory API the console uses: the same-origin proxy
// `/api/console/directory/*` and the public `/api/directory/v1/*` origin (avatars).
// `me.directoryPublicURL` is the request origin, so avatars load through Vite's
// `/api` proxy. Fixtures: a 3-level org, 5 people (+2 realm-only users), 6 apps
// bound to the platform mock's seeded stacks, and one redirect for a moved group
// (`sales/tokyo` → `sales/east`). Authorization mirrors the contract closely
// enough to exercise the UI; the real rules live in cmd/server (`domain.Capabilities`
// is mirrored by `permissionsOf`: every app answer carries the caller's permissions).
// Personas (`MOCK_ROLE`, or `POST /api/console/__mock/role`): Admin (default) is Yamada, a console admin who owns
// apps (view maker; inbox: an access request and unread feedback on 経費精算). Viewer and Editor are Kobayashi, a
// 営業企画部 member who owns and manages nothing (view user); Editor can create apps, so Kobayashi may propose on
// 引っ越し見積 (own group, scope group) and 勤怠申請 (scope company). 会議室予約 accepts no proposals (scope off).
// `GET /inbox` derives access requests and unread feedback on apps the caller maintains, like the server;
// `POST /apps/{id}/comments/seen` (maintainers) marks the thread read. Yamada has already read 見積作成.
// `POST /api/console/__mock/bare-500 {times?}` makes the next writes answer a
// bare gateway 500 (no JSON envelope), as during a console rollout.
// `POST /api/console/__mock/not-member {notMember?, teamSlug?}` denies Project
// access (default true); /me still answers with the non-member notice metadata.
// `POST /api/console/__mock/application-iam {appId, mode: 'frozen' | 'platform' | null}` marks who governs an app's
// users (absent = the console). Like the server, a marked app refuses legacy share/owner PATCHes and request
// decisions/lists (409 conflict), new legacy requests (404) and answers `mine` with exists:false; the inbox and
// pending list leave it out. Platform-side users, requests and invitations are ./mock-application-iam.ts.
// `POST /api/console/__mock/caller {personId, role?}` switches signed-in people
// (default role Viewer) for requester/approver stories; reset restores the MOCK_ROLE persona.
// `POST /api/console/__mock/role {role}` switches role and caller: Admin uses Yamada, Viewer and Editor use
// Kobayashi (who cannot open the private keihi app).
// `POST /api/console/__mock/leave-groups {personId?}` removes every direct membership of the person (default the
// caller), who then belongs to no group: `POST /apps` refuses every group, like the server; only 自分だけ is left.
// `POST /api/console/__mock/require-department {required?}` makes a group required for new apps (`/me.requireDepartment`,
// default false like the server): `POST /apps` without `groupId` answers 400 `department_required`.
// `POST /api/console/__mock/comments {state: 'empty' | 'many' | 'quota'}` replaces
// all comments: empty clears them, many seeds 120 on a-mitsumori (100 returned),
// quota seeds 200 there by the current caller so their next POST returns 429.
// `POST /api/console/__mock/reset` returns {reset: true} and reseeds all state,
// including environment-driven role, platform availability and project defaults.
// Screenshots live in memory: 見積作成 (3), 勤怠申請 (2) and 会議室予約 (1) start
// with generated 640×400 PNGs; uploads sniff PNG/JPEG/WebP like the server.
// Profile pictures too: 山田, 佐藤 and 田中 start with generated 96×96 PNGs (鈴木 has none).
// `POST /api/console/__mock/migration {pending?}` sets the release-N Directory
// migration banner state (default pending); `POST /admin/directory-migrate` clears it.
// `GET /apps/{id}/tools` (Built-in app Connect) answers per app: 見積作成 lists two tools,
// 日報 has none yet, 勤怠申請 waits for Tools to install, 会議室予約 cannot reach it,
// the rest have no Tools built-in app (panel hidden), and drafts answer as unbound apps. `POST
// /api/console/__mock/tools {appId, state: 'list' | 'empty' | 'pending' | 'unavailable' | 'absent'}` switches one app.
// `/api/console/v1/build-sessions*` (NEW-APP conversation sessions) is ./mock-build-sessions; reset clears it too,
// and its `__mock` controls (a failed start, 503 + Retry-After reads) are documented there.
// `GET/PUT /admin/conversation` is the NEW-APP conversation setting (Console administrators only; others 403
// `forbidden`): answers carry `ETag: "cs-<version>"`; PUT needs `If-Match` (428 `precondition_required` without,
// 400 when malformed, 412 `version_conflict` with `details.currentVersion` when stale) and validates
// `{mode, allowlist: [{subject}]}` (≤ 200 distinct printable-ASCII subjects). Seeded off at version 0; reset reseeds it.
// `GET /api/console/__mock/config` answers `{newAppConversation}` for the current caller from that setting
// (on → true, allowlist → the caller's subject is listed, off → false): what the dev `/config` (vite.config.ts) passes on.
import type { z } from 'zod'
import { conversationSettingInput } from '../api/contracts/console/schema/schemas'
import type * as wire from '../api/contracts/console/schema/schemas'
import { isValidSlug, type ConversationSettingInput } from '../model/contracts/console'
import { buildSessionMockControl, buildSessionRoutes, resetBuildSessions } from './mock-build-sessions'
import { imageInfo, mockAvatarPng, mockScreenPng, type Rgb, type ScreenshotType } from './mock-images'
// mock-platform imports this module too; the receipt is read only inside the DELETE handler, never at load.
import { mockLifecycleReceipt } from './mock-platform'

// Mock responses use the writer's inferred wire types, not the reader's domain projections.
type AccessRequest = z.output<typeof wire.accessRequest>
type AppTool = z.output<typeof wire.tool>
type AppTools = z.output<typeof wire.tools>
type BusinessApp = z.output<typeof wire.app>
type DirectoryEntry = z.output<typeof wire.directoryEntry>
type DirectoryUser = z.output<typeof wire.directoryUser>
type Membership = z.output<typeof wire.membership>
type MemberRole = Membership['role']
type PersonProfile = z.output<typeof wire.personProfile>
type PlatformSettings = z.output<typeof wire.settings>
type Resolved = z.output<typeof wire.resolved>
type Screenshot = z.output<typeof wire.screenshot>
type SharePolicy = z.output<typeof wire.share>
type ApiError = z.output<typeof wire.error>
type AppComment = z.output<typeof wire.comment>
type DirectoryMigration = z.output<typeof wire.me>['migration']
type DirectoryMigrationResult = z.output<typeof wire.migrationResult>
type Group = z.output<typeof wire.group>
type Me = z.output<typeof wire.me>
type Person = z.output<typeof wire.person>

type Role = 'Admin' | 'Editor' | 'Viewer'
type StoredGroup = Omit<Group, 'path' | 'subgroupCount' | 'memberCount'>
/** `groupId` null = no department; `personal` = born without one, so its address stays `-/personal/<id>`. */
type StoredApp = Omit<BusinessApp, 'group' | 'path' | 'owners' | 'createdBy' | 'permissions'> & { groupId: string | null; personal: boolean; ownerIds: string[]; createdById: string }
type Permissions = z.output<typeof wire.permissions>
type ContributionScope = z.output<typeof wire.contribution>['scope']
type InboxItem = z.output<typeof wire.inbox>['items'][number]
const CONTRIBUTION_SCOPES: readonly ContributionScope[] = ['off', 'group', 'company']
type StoredComment = { comment: AppComment; deletedAt: string | null; deletedBy: string | null }
type StoredScreenshotFile = { appId: string; contentType: ScreenshotType; bytes: Uint8Array<ArrayBuffer> }
type StoredAvatar = { contentType: ScreenshotType; bytes: Uint8Array<ArrayBuffer> }
type ToolsState = 'list' | 'empty' | 'pending' | 'unavailable' | 'absent'
const TOOLS_STATES: readonly ToolsState[] = ['list', 'empty', 'pending', 'unavailable', 'absent']
type StoredConversation = { mode: ConversationSettingInput['mode']; allowlist: string[]; version: number; updatedAt?: string; updatedById?: string }

const MAX_SCREENSHOTS = 5
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024

const T0 = Date.parse('2026-09-01T09:00:00Z')
const at = (days: number) => new Date(T0 + days * 86_400_000).toISOString()

const group = (id: string, parentId: string | null, name: string, slug: string, description = ''): StoredGroup => ({
  id,
  parentId,
  name,
  slug,
  description,
  about: '',
  aboutUpdatedBy: null,
  aboutUpdatedAt: null,
  createdAt: at(0),
  updatedAt: at(0),
})

const share = (scope: SharePolicy['scope'], groupIds: string[] = []): SharePolicy => ({ scope, groupIds, extraPersonIds: [] })
const app = (
  slug: string,
  displayName: string,
  groupId: string,
  owner: string,
  policy: SharePolicy,
  days: number,
  description: string,
  icon: string,
  tags: string[],
): StoredApp => ({
  id: `a-${slug}`,
  slug,
  displayName,
  description,
  icon,
  tags,
  guide: '',
  capabilities: [],
  screenshots: [],
  groupId,
  personal: false,
  managementGroupId: groupId,
  ownerIds: [owner],
  stackId: slug,
  appName: slug,
  share: policy,
  contribution: { scope: 'group' },
  createdById: owner,
  createdAt: at(days),
  updatedAt: at(days + 1),
})

/** Who a persona signs in as: Admin is Yamada (owns apps); Viewer and Editor are Kobayashi (owns and manages nothing). */
const callerFor = (role: Role) => (role === 'Admin' ? 'p-yamada' : 'p-kobayashi')
const ROLES: readonly Role[] = ['Admin', 'Editor', 'Viewer']

function seedConsole() {
  const people: Person[] = [
    { id: 'p-yamada', subject: 'sub-yamada', pending: false, email: 'yamada@example.com', displayName: '山田 太郎', avatarVersion: null },
    { id: 'p-sato', subject: 'sub-sato', pending: false, email: 'sato@example.com', displayName: '佐藤 花子', avatarVersion: null },
    { id: 'p-suzuki', subject: 'sub-suzuki', pending: false, email: 'suzuki@example.com', displayName: '鈴木 一郎', avatarVersion: null },
    { id: 'p-tanaka', subject: 'sub-tanaka', pending: false, email: 'tanaka@example.com', displayName: '田中 美咲', avatarVersion: null },
    { id: 'p-kobayashi', subject: 'sub-kobayashi', pending: false, email: 'kobayashi@example.com', displayName: '小林 由紀', avatarVersion: null },
  ]
  const avatarFiles = new Map<string, StoredAvatar>()
  const seedAvatars: Record<string, Rgb> = { 'p-yamada': [13, 148, 136], 'p-sato': [219, 39, 119], 'p-tanaka': [79, 70, 229] }
  for (const entry of people) {
    const color = seedAvatars[entry.id]
    if (!color) continue
    avatarFiles.set(entry.id, { contentType: 'image/png', bytes: mockAvatarPng(color) })
    entry.avatarVersion = at(2)
  }
  const directoryOnly: DirectoryUser[] = [
    { id: 'd-takahashi', email: 'takahashi@example.com', displayName: '高橋 健' },
    { id: 'd-ito', email: 'ito@example.com', displayName: '伊藤 さくら' },
  ]
  const groups: StoredGroup[] = [
    group('g-sales', null, '営業本部', 'sales', '営業部門全体です。'),
    group('g-sales-east', 'g-sales', '営業1部', 'east'),
    {
      // No description, so the page header shows its count: 2 own members and 1 inherited from 営業本部.
      ...group('g-team-a', 'g-sales-east', '営業1課', 'team-a'),
      about: '# 営業1課について\n\n法人のお客さまへの提案を担当しています。\n\n- 見積書の作成\n- 商談の相談\n\n[窓口に連絡する](mailto:yamada@example.com)',
      aboutUpdatedBy: people[0],
      aboutUpdatedAt: at(35),
      updatedAt: at(35),
    },
    group('g-team-b', 'g-sales-east', '営業2課', 'team-b'),
    group('g-planning', 'g-sales', '営業企画部', 'planning'),
    group('g-soumu', null, '総務部', 'soumu'),
  ]
  /** Direct memberships: group id → person id → role. */
  const memberships = new Map<string, Map<string, MemberRole>>([
    ['g-sales', new Map([['p-sato', 'manager']])],
    ['g-team-a', new Map<string, MemberRole>([['p-yamada', 'member'], ['p-suzuki', 'member']])],
    ['g-planning', new Map<string, MemberRole>([['p-sato', 'member'], ['p-kobayashi', 'member']])],
    ['g-soumu', new Map([['p-tanaka', 'manager']])],
  ])
  const apps: StoredApp[] = [
    {
      ...app('mitsumori', '見積作成', 'g-team-a', 'p-yamada', share('group', ['g-team-a']), 3, '見積書を PDF で出します。', '📄', ['営業', '書類']),
      guide: '# 見積書を作る\n\n1. 「新しい見積」を押します。\n2. お客さまと品目を入力します。\n3. 内容を確認して PDF で保存します。\n\n## 困ったとき\n\n[担当者に相談する](mailto:yamada@example.com)',
      capabilities: ['見積書を PDF で出せる', '過去の見積を検索できる'],
    },
    app('nippo', '日報', 'g-team-a', 'p-suzuki', share('group', ['g-sales-east']), 5, '毎日の営業報告をまとめます。', '📝', ['営業']),
    app('keihi', '経費精算', 'g-team-a', 'p-yamada', share('private'), 20, '交通費と経費を申請します。', '💴', ['経理']),
    app('hikkoshi', '引っ越し見積', 'g-planning', 'p-sato', share('group', ['g-sales']), 30, '引っ越し案件の概算を出します。', '🚚', ['企画']),
    {
      ...app('kintai', '勤怠申請', 'g-soumu', 'p-tanaka', share('company'), 10, '休暇と残業を申請します。', '🕘', ['総務']),
      capabilities: ['休暇を申請できる', '残業の時間を記録できる', '上長が承認できる'],
      contribution: { scope: 'company' },
    },
    { ...app('kaigishitsu', '会議室予約', 'g-soumu', 'p-tanaka', share('public'), 25, '会議室の空きを確認して予約します。', '🏢', ['総務']), contribution: { scope: 'off' } },
  ]
  const screenshotFiles = new Map<string, StoredScreenshotFile>()
  const seedShots: Record<string, { accent: Rgb; captions: string[] }> = {
    'a-mitsumori': { accent: [13, 148, 136], captions: ['見積の一覧', '品目の入力', 'PDF の確認'] },
    'a-kintai': { accent: [79, 70, 229], captions: ['今月の勤怠', ''] },
    'a-kaigishitsu': { accent: [217, 119, 6], captions: ['空いている会議室'] },
  }
  for (const stored of apps) {
    const seed = seedShots[stored.id]
    if (!seed) continue
    stored.screenshots = seed.captions.map((caption, index): Screenshot => {
      const id = `shot-${stored.slug}-${index + 1}`
      screenshotFiles.set(id, { appId: stored.id, contentType: 'image/png', bytes: mockScreenPng(seed.accent, index) })
      return { id, caption, width: 640, height: 400 }
    })
  }
  const accessRequests: AccessRequest[] = [{
    id: 'aar-keihi-suzuki',
    appId: 'a-keihi',
    requester: people[2],
    message: '経費の確認で使います',
    status: 'pending',
    requestedAt: at(39),
    decidedAt: null,
    decidedBy: null,
  }]
  const comments: StoredComment[] = [
    {
      comment: { id: 'cmt-mitsumori-suzuki', appId: 'a-mitsumori', author: people[2], body: '前の見積を探せて助かりました。', createdAt: at(37) },
      deletedAt: null, deletedBy: null,
    },
    {
      comment: { id: 'cmt-mitsumori-yamada', appId: 'a-mitsumori', author: people[0], body: '分からないことがあれば、ここで聞いてください。', createdAt: at(38) },
      deletedAt: null, deletedBy: null,
    },
    {
      comment: { id: 'cmt-keihi-tanaka', appId: 'a-keihi', author: people[3], body: '総務でも使いたいです。相談できますか？', createdAt: at(39) },
      deletedAt: null, deletedBy: null,
    },
  ]
  const role = (process.env.MOCK_ROLE as Role | undefined) ?? 'Admin'
  return {
    callerId: callerFor(role),
    role,
    platformUnavailable: process.env.MOCK_PLATFORM_UNAVAILABLE === '1',
    notMember: false,
    teamSlug: 'commerce-team',
    projectId: process.env.MOCK_PROJECT_ID ?? 'commerce',
    people,
    directoryOnly,
    groups,
    memberships,
    /** Old path → id; consulted only when no current group/app owns the path. */
    groupRedirects: new Map<string, string>([['sales/tokyo', 'g-sales-east']]),
    appRedirects: new Map<string, string>(),
    /** The next writes answer a bare gateway 500 (no JSON). */
    bare500Writes: 0,
    apps,
    accessRequests,
    comments,
    /** Person id → app id → when they last marked the thread read (`POST /apps/{id}/comments/seen`). */
    commentsSeen: new Map<string, Map<string, string>>([['p-yamada', new Map([['a-mitsumori', at(38)]])]]),
    /** App id → what `GET /apps/{id}/tools` answers; missing ids have no Tools built-in app. */
    tools: new Map<string, ToolsState>([['a-mitsumori', 'list'], ['a-nippo', 'empty'], ['a-kintai', 'pending'], ['a-kaigishitsu', 'unavailable']]),
    screenshotFiles,
    avatarFiles,
    migration: { pending: false, people: 0, groups: 0, memberships: 0 } as DirectoryMigration,
    /** The NEW-APP conversation setting: subjects only, names are resolved when answering (like the server). */
    conversation: { mode: 'off', allowlist: [], version: 0 } as StoredConversation,
    /** Replayed on repeat calls, like the server. */
    migrationResult: undefined as DirectoryMigrationResult | undefined,
    /** `/me.requireDepartment`: the Project requires a group for new apps. */
    requireDepartment: false,
  }
}

let state = seedConsole()

// ---------- derived views ----------

function pathOf(groupId: string): string {
  const parts: string[] = []
  for (let current = state.groups.find((g) => g.id === groupId); current; current = state.groups.find((g) => g.id === current?.parentId)) {
    parts.unshift(current.slug)
  }
  return parts.join('/')
}

/** The canonical app path: `<group path>/<slug>`, or `-/personal/<id>` for good once born without a department. */
function appPathOf(stored: StoredApp): string {
  return stored.personal || stored.groupId === null ? `-/personal/${stored.id}` : `${pathOf(stored.groupId)}/${stored.slug}`
}

function subtree(groupId: string): Set<string> {
  const ids = new Set([groupId])
  for (let grew = true; grew; ) {
    grew = false
    for (const g of state.groups) {
      if (g.parentId && ids.has(g.parentId) && !ids.has(g.id)) {
        ids.add(g.id)
        grew = true
      }
    }
  }
  return ids
}

function ancestors(groupId: string): string[] {
  const ids: string[] = []
  for (let current = state.groups.find((g) => g.id === groupId)?.parentId; current; current = state.groups.find((g) => g.id === current)?.parentId) {
    ids.push(current)
  }
  return ids
}

function toGroup(stored: StoredGroup): Group {
  return {
    ...stored,
    path: pathOf(stored.id),
    subgroupCount: state.groups.filter((g) => g.parentId === stored.id).length,
    memberCount: membersOf(stored.id).length,
  }
}

const person = (id: string) => state.people.find((p) => p.id === id) as Person

/** Shared identity and owner data for the mock Platform API proxy. */
export const mockSubject = () => person(state.callerId).subject!
/** A seeded person's subject, for Platform-side mock grants; undefined for an unknown person. */
export const mockPersonSubject = (id: string): string | undefined => state.people.find((entry) => entry.id === id)?.subject ?? undefined
/** The caller's Project standing as the mock lifecycle gates read it, from the same state as `/me`, read fresh per call. */
export const mockLifecycleAccess = (): { member: boolean; canCreateApps: boolean; canManageProject: boolean } =>
  ({ member: !state.notMember && !state.platformUnavailable, canCreateApps: canCreateApps(), canManageProject: isAdmin() })
/** An app the Platform governs (Application IAM), by its app name: its marker and owners' subjects, for ./mock-application-iam.ts. */
export function mockApplicationIamApp(appName: string): { mode: 'frozen' | 'platform'; ownerSubjects: string[] } | undefined {
  const stored = state.apps.find((app) => app.appName === appName)
  if (!stored?.applicationIAM) return undefined
  return { mode: stored.applicationIAM, ownerSubjects: stored.ownerIds.flatMap((id) => person(id)?.subject ? [person(id).subject!] : []) }
}
/** Requests of an app the Platform governs are not console work (the server leaves them out). */
const iamMarked = (appId: string): boolean => Boolean(state.apps.find((app) => app.id === appId)?.applicationIAM)
/** Signed-in people and realm-only users as the identity provider knows them (subject, email, name), for the Platform identity search. */
export const mockIdentities = (): Array<{ subject: string; email: string; displayName: string }> => [
  ...state.people.flatMap((entry) => (entry.subject && !entry.pending ? [{ subject: entry.subject, email: entry.email, displayName: entry.displayName }] : [])),
  ...state.directoryOnly.map((entry) => ({ subject: `sub-${entry.id.replace(/^d-/, '')}`, email: entry.email, displayName: entry.displayName })),
]
/** Whether a subject is a signed-in person of the organization (the mock's verified members). */
export const mockIsMember = (subject: string): boolean => state.people.some((entry) => entry.subject === subject && !entry.pending)
export const mockOwnerSubjects = (stackId: string): string[] =>
  (state.apps.find((app) => app.stackId === stackId)?.ownerIds ?? [])
    .flatMap((id) => person(id)?.subject ? [person(id).subject!] : [])

/**
 * The console's gate in front of `POST application-drafts {kind: 'improvement'}` (server `requireCapability(…, "propose")`):
 * undefined when the caller may propose to the app on that stack, or when no console app owns it (the Platform answers);
 * otherwise the 403 the console returns instead of forwarding.
 */
export function mockProposalRefusal(stackId: string): { code: 'contribution_not_accepted' | 'forbidden'; message: string } | undefined {
  const stored = state.apps.find((app) => app.stackId === stackId)
  if (!stored) return undefined
  const permissions = permissionsOf(stored)
  if (permissions.propose) return undefined
  if (permissions.use && canCreateApps() && stored.contribution.scope === 'off') {
    return { code: 'contribution_not_accepted', message: 'このアプリは、いま提案を受け付けていません。' }
  }
  return { code: 'forbidden', message: 'You do not have permission for this action' }
}

/**
 * Direct rows plus rows inherited from ancestors (Directory rule): a direct membership always stays a direct
 * row carrying the strongest effective role; otherwise the strongest role wins, then the nearest source.
 */
function membersOf(groupId: string): Membership[] {
  const rows = new Map<string, Membership>()
  for (const [personId, memberRole] of state.memberships.get(groupId) ?? []) {
    rows.set(personId, { groupId, person: person(personId), role: memberRole, inheritedFrom: null })
  }
  for (const ancestorId of ancestors(groupId)) {
    for (const [personId, memberRole] of state.memberships.get(ancestorId) ?? []) {
      const existing = rows.get(personId)
      if (!existing || (existing.role === 'member' && memberRole === 'manager')) {
        rows.set(personId, { groupId, person: person(personId), role: memberRole, inheritedFrom: existing?.inheritedFrom === null ? null : ancestorId })
      }
    }
  }
  return [...rows.values()]
}

/** Every group the person is a member of (direct + descendants), with the effective role. */
function personGroups(personId: string): Map<string, { role: MemberRole; inherited: boolean }> {
  const result = new Map<string, { role: MemberRole; inherited: boolean }>()
  for (const g of state.groups) {
    const row = membersOf(g.id).find((m) => m.person.id === personId)
    if (row) result.set(g.id, { role: row.role, inherited: row.inheritedFrom !== null })
  }
  return result
}

const isAdmin = () => state.role === 'Admin' && !state.platformUnavailable && !state.notMember
const canManage = (groupId: string) => isAdmin() || personGroups(state.callerId).get(groupId)?.role === 'manager'
// Group managers maintain the app through its managing group, which moving the department never changes.
const maintains = (stored: StoredApp) =>
  stored.ownerIds.includes(state.callerId) || isAdmin() || (stored.managementGroupId !== undefined && canManage(stored.managementGroupId))
const canCreateApps = () => !state.notMember && !state.platformUnavailable && (state.role === 'Admin' || state.role === 'Editor')

function visible(stored: StoredApp, personId = state.callerId): boolean {
  if ((personId === state.callerId && isAdmin()) || stored.ownerIds.includes(personId) || stored.share.extraPersonIds.includes(personId)) return true
  if (stored.share.scope === 'company' || stored.share.scope === 'public') return true
  if (stored.share.scope === 'private') return false
  const mine = personGroups(personId)
  return stored.share.groupIds.some((groupId) => [...subtree(groupId)].some((id) => mine.has(id)))
}

/** The caller's authority on one app: the server's `domain.Capabilities` (data equals maintain for now). */
function permissionsOf(stored: StoredApp): Permissions {
  const maintain = maintains(stored)
  const use = maintain || visible(stored)
  const { scope } = stored.contribution
  const inScope = scope === 'company' || (scope === 'group' && stored.managementGroupId !== undefined && personGroups(state.callerId).has(stored.managementGroupId))
  return { use, comment: use, propose: maintain || (use && canCreateApps() && inScope), maintain, data: maintain }
}

/** `GET /inbox`: pending access requests and others' comments after the caller last read the thread, on apps they maintain. */
function inbox(): InboxItem[] {
  const seen = state.commentsSeen.get(state.callerId)
  const events = [
    ...state.accessRequests.filter((entry) => entry.status === 'pending' && !iamMarked(entry.appId)).map((entry) => ({ kind: 'accessRequest' as const, appId: entry.appId, at: entry.requestedAt })),
    ...state.comments
      .filter(({ comment, deletedAt }) => deletedAt === null && comment.author.id !== state.callerId && comment.createdAt > (seen?.get(comment.appId) ?? ''))
      .map(({ comment }) => ({ kind: 'feedback' as const, appId: comment.appId, at: comment.createdAt })),
  ]
  const items = new Map<string, InboxItem>()
  for (const event of events) {
    const stored = state.apps.find((entry) => entry.id === event.appId)
    if (!stored || !maintains(stored)) continue
    const key = `${event.kind}/${stored.id}`
    const item = items.get(key) ?? { kind: event.kind, app: { id: stored.id, path: appPathOf(stored), displayName: stored.displayName, icon: stored.icon }, count: 0, since: event.at }
    item.count++
    if (event.at > item.since) item.since = event.at
    items.set(key, item)
  }
  return [...items.values()].sort((a, b) => a.kind.localeCompare(b.kind) || b.since.localeCompare(a.since) || a.app.id.localeCompare(b.app.id))
}

function toApp(stored: StoredApp): BusinessApp {
  const owner = state.groups.find((g) => g.id === stored.groupId)
  const { groupId: _groupId, personal: _personal, ownerIds, createdById, ...rest } = stored
  return {
    ...rest,
    path: appPathOf(stored),
    // No department: the field is left out, never a stand-in group.
    ...(owner ? { group: { id: owner.id, path: pathOf(owner.id), name: owner.name } } : {}),
    owners: ownerIds.map(person),
    createdBy: person(createdById),
    permissions: permissionsOf(stored),
  }
}

function toEntry(stored: StoredApp): DirectoryEntry {
  const app = toApp(stored)
  return {
    id: app.id,
    path: app.path,
    displayName: app.displayName,
    description: app.description,
    icon: app.icon,
    tags: app.tags,
    capabilities: app.capabilities,
    screenshots: app.screenshots,
    ...(app.group ? { group: app.group } : {}),
    owners: app.owners,
    appName: app.appName,
    stackId: app.stackId,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    canOpen: visible(stored),
    contribution: app.contribution,
    permissions: app.permissions,
  }
}

/** Origin of the request being served: the mock's Directory public URL (avatars load through Vite's `/api` proxy). */
let requestOrigin = ''

function me(): Me {
  const mine = personGroups(state.callerId)
  const caller = person(state.callerId)
  if (caller.subject === null) throw new Error('Mock caller must be signed in')
  return {
    person: { ...caller, subject: caller.subject },
    effectiveGroupIds: [...mine.keys()],
    managedGroupIds: [...mine].filter(([, row]) => row.role === 'manager').map(([groupId]) => groupId),
    isConsoleAdmin: isAdmin(),
    canCreateApps: canCreateApps(),
    // Like the server: admins, group managers and owners start from the maker home.
    view: isAdmin() || [...mine.values()].some((row) => row.role === 'manager') || state.apps.some((entry) => entry.ownerIds.includes(state.callerId)) ? 'maker' : 'user',
    projectId: state.projectId,
    teamSlug: state.teamSlug,
    directoryPublicURL: requestOrigin,
    migration: state.migration,
    requireDepartment: state.requireDepartment,
    ...(state.notMember ? { notMember: true } : {}),
    ...(state.platformUnavailable ? { platformUnavailable: true } : {}),
  }
}

/** The Tools built-in app's public origin as the console server would read it from its link. */
const toolsOrigin = () => `https://tools.${state.projectId}.appthrust.test`

function mockTools(stored: StoredApp): AppTool[] {
  const tool = (slug: string, name: string, description: string, liveReleaseNumber: number): AppTool =>
    ({ slug, name, description, url: `${toolsOrigin()}/t/${slug}`, liveReleaseNumber })
  return [
    tool(`${stored.slug}-approvals`, `${stored.displayName}の承認`, '承認待ちの行を一覧して、承認・差し戻しをまとめて行います。', 3),
    tool(`${stored.slug}-search`, `${stored.displayName}の検索`, '', 1),
  ]
}

/** Mirrors the console server's mapping of the `tool-builder` link (console-tools.md §3). */
function appTools(stored: StoredApp): AppTools {
  // Unbound (a draft; the mock keeps its suggested appName until /bind): answered before the link is resolved.
  if (stored.stackId === null) return { available: true, tools: [] }
  const toolsState = state.tools.get(stored.id) ?? 'absent'
  if (toolsState === 'absent') return { available: false }
  if (toolsState === 'pending') return { available: false, pending: true }
  if (toolsState === 'unavailable') return { available: true, error: 'tools_unavailable', tools: [] }
  const tools = toolsState === 'list' ? mockTools(stored) : []
  return canCreateApps() || isAdmin() ? { available: true, tools, editUrl: `${toolsOrigin()}/edit` } : { available: true, tools }
}

// ---------- resolve ----------

/** The app whose canonical path this is (`appPathOf`): a group app by group path and slug, or a personal one by id. */
function appAt(path: string): StoredApp | undefined {
  return state.apps.find((a) => appPathOf(a) === path)
}

function findByPath(path: string): Resolved | undefined {
  const groupMatch = state.groups.find((g) => pathOf(g.id) === path)
  if (groupMatch) return { kind: 'group', id: groupMatch.id, currentPath: path }
  const appMatch = appAt(path)
  if (appMatch) return resolveApp(appMatch)
  return undefined
}

function resolveApp(stored: StoredApp): Resolved | undefined {
  const kind = visible(stored) ? 'app' : stored.stackId !== null ? 'entry' : undefined
  if (!kind) return undefined
  return { kind, id: stored.id, currentPath: appPathOf(stored) }
}

function resolve(raw: string): Resolved | undefined {
  const path = raw.replace(/^\/+|\/+$/g, '')
  const direct = findByPath(path)
  if (direct) return direct
  const movedApp = state.appRedirects.get(path)
  const appHit = movedApp ? state.apps.find((a) => a.id === movedApp) : undefined
  if (appHit) return resolveApp(appHit)
  // Longest redirected group prefix, rewritten to the group's current path.
  const parts = path.split('/')
  for (let length = parts.length; length > 0; length--) {
    const target = state.groupRedirects.get(parts.slice(0, length).join('/'))
    if (!target || !state.groups.some((g) => g.id === target)) continue
    return findByPath([pathOf(target), ...parts.slice(length)].join('/'))
  }
  return undefined
}

// ---------- HTTP ----------

const json = (body: unknown, status = 200) => Response.json(body, { status })
const fail = (status: number, error: string, message: string) => json({ error, message } satisfies ApiError, status)

const OPERATION_ID = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/**
 * Like the server's deletion guard: an app bound to its Application goes only with the caller's own finished
 * retirement of that Application and Stack (`?retirementOperationId=`, read back from Platform); an unbound lifecycle
 * creation only once its creation was cancelled; an ordinary app as before. 409 while the proof is missing or wrong
 * (the record still exists); 400 for a malformed, repeated or misplaced proof.
 */
function lifecycleDeletionRefusal(stored: StoredApp, proofs: string[]): Response | undefined {
  if (proofs.length > 1 || proofs.some((proof) => !OPERATION_ID.test(proof))) return fail(400, 'invalid_request', 'retirementOperationId must be one operation id')
  if (stored.applicationId) {
    const result = proofs[0] ? mockLifecycleReceipt(proofs[0])?.result : undefined
    const finished = result?.operation.type === 'applicationLifecycle.retire' && result.stage === 'deleted'
      && result.applicationId === stored.applicationId && result.stackId === stored.stackId
    return finished ? undefined : fail(409, 'conflict', 'Only a finished retirement of this Application removes the app')
  }
  if (proofs.length) return fail(400, 'invalid_request', 'retirementOperationId applies only to an app bound to its Application')
  if (!stored.lifecycleOperationId) return undefined
  const creation = mockLifecycleReceipt(stored.lifecycleOperationId)?.result
  return creation?.operation.type === 'applicationLifecycle.create' && creation.stage === 'cancelled'
    ? undefined
    : fail(409, 'conflict', 'Cancel the app\'s creation before removing it')
}
const notFound = () => fail(404, 'not_found', 'not found')
const forbidden = () => fail(403, 'forbidden', 'forbidden')

function slugify(displayName: string): string {
  const ascii = displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63)
  return isValidSlug(ascii) ? ascii : `app-${crypto.randomUUID().replace(/-/g, '').slice(0, 6)}`
}

async function body<T>(request: Request): Promise<T> {
  return (await request.json()) as T
}

/**
 * The Directory API slice the console uses (`/api/directory/v1/<segments>`), reached
 * through the console proxy or the public origin. Groups and memberships are
 * read-only here: the Directory's own SPA manages them.
 */
async function directoryRoutes(request: Request, url: URL, segments: string[]): Promise<Response | undefined> {
  const method = request.method
  const [head, id, sub] = segments
  const q = (url.searchParams.get('q') ?? '').toLowerCase()
  const matches = (p: { email: string; displayName: string }) =>
    !q || p.email.toLowerCase().includes(q) || p.displayName.toLowerCase().includes(q)
  if (head === 'people' && !id && method === 'GET') {
    const ids = url.searchParams.has('ids') ? (url.searchParams.get('ids') ?? '').split(',') : undefined
    if (ids && (ids.length > 100 || ids.some((entry) => !entry.trim()))) return fail(400, 'invalid_request', 'ids must list 1 to 100 person IDs')
    const subject = url.searchParams.get('subject')
    return json({ items: state.people.filter((p) => matches(p) && (!ids || ids.includes(p.id)) && (!subject || p.subject === subject)) })
  }
  if (head === 'people' && !id && method === 'POST') {
    const input = await body<{ email: string; displayName: string }>(request)
    const email = input.email?.trim().toLowerCase() ?? ''
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !input.displayName?.trim()) return fail(400, 'invalid_request', 'A valid email and displayName are required')
    if (state.people.some((p) => p.email === email)) return fail(409, 'conflict', 'A person with this email already exists')
    const created: Person = { id: `p-${crypto.randomUUID().slice(0, 8)}`, subject: null, pending: true, email, displayName: input.displayName.trim(), avatarVersion: null }
    state.people.push(created)
    return json(created, 201)
  }
  if (head === 'people' && id && !sub && method === 'GET') {
    const found = state.people.find((p) => p.id === id)
    if (!found) return notFound()
    const memberships: PersonProfile['memberships'] = state.groups
      .filter((g) => state.memberships.get(g.id)?.has(found.id))
      .map((g) => ({ group: { id: g.id, path: pathOf(g.id), name: g.name }, role: state.memberships.get(g.id)?.get(found.id) ?? 'member', inheritedFrom: null }))
    return json({ person: found, memberships } satisfies PersonProfile)
  }
  if (head === 'people' && id && sub === 'avatar' && method === 'GET') {
    const file = state.avatarFiles.get(id)
    if (!file) return notFound()
    return new Response(file.bytes, {
      headers: { 'Content-Type': file.contentType, 'Content-Length': String(file.bytes.length), 'Cache-Control': 'private, max-age=86400' },
    })
  }
  if (head === 'directory-users' && !id && method === 'GET') {
    const known = state.people.map(({ id: personId, email, displayName }) => ({ id: personId, email, displayName }))
    const extra = state.directoryOnly.filter((d) => !state.people.some((p) => p.email === d.email))
    return json({ items: [...known, ...extra].filter(matches) })
  }
  if (head === 'groups' && !id && method === 'GET') return json({ items: state.groups.map(toGroup) })
  if (head === 'groups' && id && sub === 'members' && method === 'GET') {
    return state.groups.some((g) => g.id === id) ? json({ items: membersOf(id) }) : notFound()
  }
  return undefined
}

// ---------- NEW-APP conversation setting ----------

/** `/config`'s `newAppConversation` for the current caller (the mock has no Platform capability verdict to AND). */
function newAppConversation(): boolean {
  const { mode, allowlist } = state.conversation
  return mode === 'on' || (mode === 'allowlist' && allowlist.includes(mockSubject()))
}

function conversationAnswer(): Response {
  const stored = state.conversation
  return Response.json({
    mode: stored.mode,
    allowlist: stored.allowlist.map((subject) => {
      const known = state.people.find((entry) => entry.subject === subject)
      return known ? { subject, displayName: known.displayName } : { subject }
    }),
    version: stored.version,
    ...(stored.updatedAt ? { updatedAt: stored.updatedAt } : {}),
    ...(stored.updatedById ? { updatedBy: person(stored.updatedById) } : {}),
  }, { headers: { ETag: `"cs-${stored.version}"`, 'Cache-Control': 'no-store' } })
}

async function putConversation(request: Request): Promise<Response> {
  const match = request.headers.get('If-Match')
  if (match === null) return fail(428, 'precondition_required', 'If-Match is required')
  const version = /^"cs-(0|[1-9]\d*)"$/.exec(match)?.[1]
  if (version === undefined) return fail(400, 'invalid_argument', 'malformed If-Match')
  if (Number(version) !== state.conversation.version) {
    return json({ error: 'version_conflict', message: 'The setting was changed by someone else', details: { currentVersion: state.conversation.version } } satisfies ApiError, 412)
  }
  const parsed = conversationSettingInput.safeParse(await request.json().catch(() => undefined))
  if (!parsed.success) return fail(400, 'invalid_argument', 'body must be {mode, allowlist: [{subject}]} with at most 200 distinct printable-ASCII subjects')
  const allowlist = parsed.data.allowlist.map((entry) => entry.subject)
  state.conversation = { mode: parsed.data.mode, allowlist, version: state.conversation.version + 1, updatedAt: new Date().toISOString(), updatedById: state.callerId }
  return conversationAnswer()
}

/** Handles `/api/console/*` and the public `/api/directory/v1/*`; returns undefined for anything else. */
export async function consoleRoutes(request: Request, url: URL): Promise<Response | undefined> {
  requestOrigin = url.origin
  if (url.pathname.startsWith('/api/directory/v1/')) {
    return directoryRoutes(request, url, url.pathname.slice('/api/directory/v1/'.length).split('/').filter(Boolean).map(decodeURIComponent))
  }
  if (!url.pathname.startsWith('/api/console/')) return undefined
  const segments = url.pathname.slice('/api/console/'.length).split('/').filter(Boolean).map(decodeURIComponent)
  const method = request.method
  const [head, id, sub, subId] = segments
  if (head === '__mock' && id === 'reset' && method === 'POST') {
    state = seedConsole()
    resetBuildSessions()
    return json({ reset: true })
  }
  if (head === '__mock' && id === 'application-iam' && method === 'POST') {
    const input = await body<{ appId: string; mode?: 'frozen' | 'platform' | null }>(request)
    const stored = state.apps.find((entry) => entry.id === input.appId)
    if (!stored) return notFound()
    if (input.mode === 'frozen' || input.mode === 'platform') stored.applicationIAM = input.mode
    else if (input.mode === null || input.mode === undefined) delete stored.applicationIAM
    else return fail(400, 'invalid_request', 'mode must be frozen, platform or null')
    return json(toApp(stored))
  }
  if (head === '__mock' && id === 'caller' && method === 'POST') {
    const input = await body<{ personId: string; role?: Role }>(request)
    if (!state.people.some((entry) => entry.id === input.personId && entry.subject)) return notFound()
    if (input.role && !ROLES.includes(input.role)) return fail(400, 'invalid_request', 'invalid role')
    state.callerId = input.personId
    state.role = input.role ?? 'Viewer'
    return json(me())
  }
  if (head === '__mock' && id === 'role' && method === 'POST') {
    const input = await body<{ role: Role }>(request)
    if (!ROLES.includes(input.role)) return fail(400, 'invalid_request', 'invalid role')
    state.role = input.role
    state.callerId = callerFor(input.role)
    return json(me())
  }
  if (head === '__mock' && id === 'comments' && method === 'POST') {
    const input = await body<{ state: 'empty' | 'many' | 'quota' }>(request)
    if (!['empty', 'many', 'quota'].includes(input.state)) return fail(400, 'invalid_request', 'invalid comments state')
    if (input.state !== 'empty' && !state.apps.some((app) => app.id === 'a-mitsumori' && app.stackId !== null)) return notFound()
    const count = input.state === 'quota' ? 200 : input.state === 'many' ? 120 : 0
    state.comments = Array.from({ length: count }, (_, index) => ({
      comment: {
        id: `cmt-${input.state}-${index + 1}`,
        appId: 'a-mitsumori',
        author: person(input.state === 'quota' ? state.callerId : index % 2 ? 'p-suzuki' : 'p-yamada'),
        body: `コメント ${index + 1}`,
        createdAt: new Date(T0 + 40 * 86_400_000 + index * 1000).toISOString(),
      },
      deletedAt: null,
      deletedBy: null,
    }))
    return json({ state: input.state, count })
  }
  if (head === '__mock' && id === 'tools' && method === 'POST') {
    const input = await body<{ appId: string; state: ToolsState }>(request)
    if (!TOOLS_STATES.includes(input.state)) return fail(400, 'invalid_request', 'invalid tools state')
    if (!state.apps.some((entry) => entry.id === input.appId)) return notFound()
    state.tools.set(input.appId, input.state)
    return json({ appId: input.appId, state: input.state })
  }
  if (head === '__mock' && id === 'not-member' && method === 'POST') {
    const input = await body<{ notMember?: boolean; teamSlug?: string }>(request)
    state.notMember = input.notMember ?? true
    state.teamSlug = input.teamSlug ?? state.teamSlug
    return json({ notMember: state.notMember, teamSlug: state.teamSlug })
  }
  if (head === '__mock' && id === 'require-department' && method === 'POST') {
    const input = await body<{ required?: boolean }>(request).catch(() => ({ required: undefined }))
    state.requireDepartment = input.required ?? true
    return json({ requireDepartment: state.requireDepartment })
  }
  if (head === '__mock' && id === 'leave-groups' && method === 'POST') {
    const input = await body<{ personId?: string }>(request).catch(() => ({ personId: undefined }))
    const personId = input.personId ?? state.callerId
    if (!state.people.some((entry) => entry.id === personId)) return notFound()
    for (const rows of state.memberships.values()) rows.delete(personId)
    return json({ personId, effectiveGroupIds: [...personGroups(personId).keys()] })
  }
  // Old console drafts (stackId null): the abandoned 作りかけ row.
  if (head === '__mock' && id === 'app-draft' && method === 'POST') {
    const slug = 'draft-stopped'
    let draft = state.apps.find((item) => item.slug === slug)
    if (!draft) {
      draft = {
        ...app(slug, '備品予約', 'g-team-a', 'p-yamada', share('group', ['g-team-a']), 1, '備品の予約をまとめます。', '', ['予約']),
        stackId: null, appName: null, createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
      }
      state.apps.push(draft)
    }
    const record = toApp(draft)
    return json({ app: record, progress: { draft: record } })
  }

  if (head === '__mock' && id === 'bare-500' && method === 'POST') {
    const input = await body<{ times?: number }>(request).catch(() => ({ times: undefined }))
    state.bare500Writes = input.times ?? 1
    return json({ bare500Writes: state.bare500Writes })
  }
  if (head === '__mock' && id === 'migration' && method === 'POST') {
    const input = await body<{ pending?: boolean }>(request).catch(() => ({ pending: undefined }))
    const memberships = [...state.memberships.values()].reduce((total, rows) => total + rows.size, 0)
    state.migration = { pending: input.pending ?? true, people: state.people.length, groups: state.groups.length, memberships }
    state.migrationResult = undefined
    return json(state.migration)
  }
  if (head === '__mock' && id === 'config' && method === 'GET') return json({ newAppConversation: newAppConversation() })
  if (head === '__mock' && id && !sub) {
    const controlled = await buildSessionMockControl(request, id)
    if (controlled) return controlled
  }
  if (method !== 'GET' && state.bare500Writes > 0) {
    // What the gateway answers while the console server rolls out: no contract envelope.
    state.bare500Writes--
    return new Response('upstream connect error or disconnect/reset before headers. reset reason: connection termination', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    })
  }

  if (head === 'me' && method === 'GET') return json(me())
  // The same-origin Directory proxy; the Directory does not gate reads on Project membership.
  if (head === 'directory') return directoryRoutes(request, url, segments.slice(1))
  // NEW-APP conversation sessions (`/api/console/v1/build-sessions*`, ./mock-build-sessions): the caller's own, in the caller's groups.
  if (head === 'v1' && id === 'build-sessions') return buildSessionRoutes(request, url, { owner: state.callerId, member: !state.notMember, groupIds: [...personGroups(state.callerId).keys()] })
  const needsRoles = head === 'resolve' || head === 'apps' || head === 'admin' || head === 'inbox' || (head === 'access-requests' && !id && method === 'GET')
  if (state.notMember && needsRoles) {
    return fail(403, 'not_project_member', state.teamSlug
      ? `This Project belongs to Team ${state.teamSlug}`
      : 'This Project belongs to a Team; ask its administrator to add you')
  }
  if (head === 'inbox' && !id && method === 'GET') return json({ items: inbox() })
  if (head === 'resolve' && method === 'GET') {
    const resolved = resolve(url.searchParams.get('path') ?? '')
    return resolved ? json(resolved) : notFound()
  }
  if (head === 'apps' && id && sub === 'directory-entry' && !subId && method === 'GET') {
    const stored = state.apps.find((app) => app.id === id)
    return stored && stored.stackId !== null ? json(toEntry(stored)) : notFound()
  }
  if (head === 'apps' && id && sub === 'tools' && !subId && method === 'GET') {
    const stored = state.apps.find((app) => app.id === id)
    return stored && visible(stored) ? json(appTools(stored)) : notFound()
  }
  if (head === 'admin' && id === 'directory-migrate' && method === 'POST') {
    if (!isAdmin()) return forbidden()
    const { people, groups, memberships } = state.migration
    state.migrationResult ??= { imported: { people, groups, memberships }, conflicts: [], merged: [] }
    state.migration = { ...state.migration, pending: false }
    return json(state.migrationResult)
  }

  if (head === 'access-requests') {
    if (!id && method === 'GET') {
      if (url.searchParams.get('status') !== 'pending') return fail(400, 'invalid_request', 'status must be pending')
      const editable = new Set(state.apps.filter(maintains).map((entry) => entry.id))
      return json(state.accessRequests
        .filter((entry) => entry.status === 'pending' && editable.has(entry.appId) && !iamMarked(entry.appId))
        .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)))
    }
    if (id === 'mine' && method === 'GET') {
      const appName = url.searchParams.get('appName') ?? ''
      if (!isValidSlug(appName)) return fail(400, 'invalid_request', 'invalid appName')
      const stored = state.apps.find((entry) => entry.appName === appName)
      if (!stored || stored.applicationIAM) return json({ appName, exists: false })
      if (visible(stored)) return json({ appName, exists: true, state: 'granted' })
      let latest: AccessRequest | undefined
      for (let index = state.accessRequests.length - 1; index >= 0; index--) {
        const entry = state.accessRequests[index]
        if (entry.appId === stored.id && entry.requester.id === state.callerId) {
          latest = entry
          break
        }
      }
      if (latest && latest.status !== 'approved') {
        return json({ appName, exists: true, state: latest.status, requestedAt: latest.requestedAt, ...(latest.decidedAt === null ? {} : { decidedAt: latest.decidedAt }) })
      }
      return json({ appName, exists: true, state: 'none' })
    }
    if (!id && method === 'POST') {
      const input = await body<{ appName: string; message: string }>(request)
      if (typeof input.appName !== 'string' || !isValidSlug(input.appName)) return fail(400, 'invalid_request', 'invalid appName')
      if (typeof input.message !== 'string' || [...input.message].length > 500) return fail(400, 'invalid_request', 'message must be at most 500 characters')
      const stored = state.apps.find((entry) => entry.appName === input.appName)
      if (!stored || stored.applicationIAM) return notFound()
      if (visible(stored)) return json({ state: 'granted' })
      const pending = state.accessRequests.filter((entry) => entry.requester.id === state.callerId && entry.status === 'pending')
      const existing = pending.find((entry) => entry.appId === stored.id)
      if (existing) return json({ state: 'pending', requestedAt: existing.requestedAt })
      if (pending.length >= 20) return fail(429, 'too_many_requests', 'Too many pending access requests')
      const created: AccessRequest = {
        id: `aar-${crypto.randomUUID()}`, appId: stored.id, requester: person(state.callerId),
        message: input.message, status: 'pending', requestedAt: new Date().toISOString(),
        decidedAt: null, decidedBy: null,
      }
      state.accessRequests.push(created)
      return json({ state: 'pending', requestedAt: created.requestedAt }, 201)
    }
    return undefined
  }

  if (head === 'apps') {
    if (!id) {
      if (method === 'GET') {
        const scope = url.searchParams.get('scope') ?? 'all'
        const groupId = url.searchParams.get('group')
        const q = (url.searchParams.get('q') ?? '').toLowerCase()
        const inGroup = groupId ? subtree(groupId) : undefined
        const ownerId = url.searchParams.get('ownerId')
        const rows = state.apps
          .filter((entry) => scope === 'directory' ? entry.stackId !== null : visible(entry))
          .filter((a) => scope !== 'mine' || a.ownerIds.includes(state.callerId))
          .filter((a) => scope !== 'company' || a.share.scope === 'company' || a.share.scope === 'public')
          .filter((a) => !inGroup || (a.groupId !== null && inGroup.has(a.groupId)))
          .filter((a) => !ownerId || a.ownerIds.includes(ownerId))
          .filter(
            (a) =>
              !q ||
              [a.displayName, a.description, state.groups.find((group) => group.id === a.groupId)?.name ?? '', ...a.tags, ...a.capabilities].some((text) => text.toLowerCase().includes(q)),
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
        return json({ items: scope === 'directory' ? rows.map(toEntry) : rows.map(toApp) })
      }
      if (method === 'POST') {
        if (!canCreateApps()) return forbidden()
        const input = await body<{
          displayName: string
          description?: string
          icon?: string
          tags?: string[]
          groupId?: string | null
          slug?: string
          share?: SharePolicy
        }>(request)
        // Like the server: a named target (unknown, empty, or a group the caller does not belong to; no Console
        // administrator exception) is refused as such before the required fields are checked. No target = 自分だけ,
        // unless the Project requires a group.
        if (input.groupId != null && !personGroups(state.callerId).has(input.groupId)) return fail(400, 'invalid_request', 'groupId must be one of your directory groups')
        if (input.groupId == null && state.requireDepartment) return fail(400, 'department_required', 'This Project requires a group for new apps')
        if (!input.displayName?.trim()) return fail(400, 'invalid_request', 'displayName is required')
        // Like the server: an app without a group starts private with no audience; a wider one is refused, not narrowed.
        if (input.groupId == null && input.share && (input.share.scope !== 'private' || input.share.groupIds.length > 0 || input.share.extraPersonIds.length > 0)) {
          return fail(400, 'invalid_request', 'an app without a group starts private with no audience')
        }
        const groupId = input.groupId ?? null
        const slug = input.slug ?? slugify(input.displayName)
        if (!isValidSlug(slug)) return fail(400, 'invalid_request', 'invalid slug')
        if (groupId !== null && state.apps.some((a) => !a.personal && a.groupId === groupId && a.slug === slug)) return fail(409, 'slug_taken', `slug ${slug} is taken`)
        let appName = slug
        for (let n = 2; state.apps.some((a) => a.appName === appName); n++) appName = `${slug}-${n}`
        const now = new Date().toISOString()
        const created: StoredApp = {
          id: `a-${crypto.randomUUID().slice(0, 8)}`,
          slug,
          displayName: input.displayName.trim(),
          description: input.description ?? '',
          icon: input.icon ?? '',
          tags: input.tags ?? [],
          guide: '',
          capabilities: [],
          screenshots: [],
          groupId,
          personal: groupId === null,
          // Who manages it besides its owners: the group it is made in, never one assigned later.
          ...(groupId !== null ? { managementGroupId: groupId } : {}),
          ownerIds: [state.callerId],
          stackId: null,
          // The suggested label until /bind fixes it.
          appName,
          // Without a group: private, and no proposals, until its owner says otherwise.
          share: input.share ?? (groupId !== null ? share('group', [groupId]) : share('private')),
          contribution: { scope: groupId !== null ? 'group' : 'off' },
          createdById: state.callerId,
          createdAt: now,
          updatedAt: now,
        }
        state.apps.push(created)
        return json(toApp(created), 201)
      }
      return undefined
    }
    if (id === 'by-path' && method === 'GET') {
      const hit = appAt(segments.slice(2).join('/'))
      return hit && visible(hit) ? json(toApp(hit)) : notFound()
    }
    const stored = state.apps.find((a) => a.id === id)
    if (sub === 'comments') {
      if (!stored || stored.stackId === null) return notFound()
      if (!subId && method === 'GET') {
        const comments = state.comments
          .filter((entry) => entry.comment.appId === stored.id && entry.deletedAt === null)
          .map((entry) => entry.comment)
          .reverse()
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 100)
        return json(comments)
      }
      if (!subId && method === 'POST') {
        const input = await body<{ body: string }>(request)
        if (typeof input.body !== 'string') return fail(400, 'invalid_request', 'body must be between 1 and 1000 characters')
        const text = input.body.trim()
        if (!text || [...text].length > 1000) return fail(400, 'invalid_request', 'body must be between 1 and 1000 characters')
        const count = state.comments.filter((entry) => entry.comment.author.id === state.callerId && entry.deletedAt === null).length
        if (count >= 200) return fail(429, 'too_many_requests', 'Too many comments')
        const comment: AppComment = {
          id: `cmt-${crypto.randomUUID()}`, appId: stored.id, author: person(state.callerId),
          body: text, createdAt: new Date().toISOString(),
        }
        state.comments.push({ comment, deletedAt: null, deletedBy: null })
        return json(comment, 201)
      }
      if (subId === 'seen' && !segments[4] && method === 'POST') {
        if (!maintains(stored)) return visible(stored) ? forbidden() : notFound()
        const seen = state.commentsSeen.get(state.callerId) ?? new Map<string, string>()
        seen.set(stored.id, new Date().toISOString())
        state.commentsSeen.set(state.callerId, seen)
        return new Response(null, { status: 204 })
      }
      if (subId && method === 'DELETE') {
        const entry = state.comments.find((entry) => entry.comment.id === subId && entry.comment.appId === stored.id && entry.deletedAt === null)
        if (!entry) return notFound()
        if (entry.comment.author.id !== state.callerId && !maintains(stored)) return forbidden()
        entry.deletedAt = new Date().toISOString()
        entry.deletedBy = state.callerId
        return new Response(null, { status: 204 })
      }
      return undefined
    }
    if (sub === 'screenshots') {
      if (!stored) return notFound()
      // Pictures are part of the directory face: any member may see them once the app is bound.
      if (subId && method === 'GET') {
        const file = state.screenshotFiles.get(subId)
        if (stored.stackId === null || !file || file.appId !== stored.id) return notFound()
        return new Response(file.bytes, {
          headers: { 'Content-Type': file.contentType, 'Content-Length': String(file.bytes.length), 'Cache-Control': 'private, max-age=86400' },
        })
      }
      if (!maintains(stored)) return visible(stored) ? forbidden() : notFound()
      if (!subId && method === 'POST') {
        const form = await request.formData().catch(() => undefined)
        const file = form?.get('file')
        if (!(file instanceof File)) return fail(400, 'invalid_request', 'file is required')
        if (file.size > MAX_SCREENSHOT_BYTES) return fail(400, 'invalid_request', 'file must be at most 2 MiB')
        const bytes = new Uint8Array(await file.arrayBuffer())
        const info = imageInfo(bytes)
        if (!info) return fail(400, 'invalid_request', 'file must be a PNG, JPEG or WebP image')
        const rawCaption = form?.get('caption') ?? ''
        const caption = typeof rawCaption === 'string' ? rawCaption.trim() : ''
        if ([...caption].length > 100) return fail(400, 'invalid_request', 'caption must be at most 100 characters')
        if (stored.screenshots.length >= MAX_SCREENSHOTS) return fail(409, 'conflict', 'At most 5 screenshots')
        const created: Screenshot = { id: `shot-${crypto.randomUUID()}`, caption, width: info.width, height: info.height }
        state.screenshotFiles.set(created.id, { appId: stored.id, contentType: info.contentType, bytes })
        stored.screenshots = [...stored.screenshots, created]
        return json(created, 201)
      }
      if (subId && method === 'DELETE') {
        if (!stored.screenshots.some((shot) => shot.id === subId)) return notFound()
        stored.screenshots = stored.screenshots.filter((shot) => shot.id !== subId)
        state.screenshotFiles.delete(subId)
        return new Response(null, { status: 204 })
      }
      if (!subId && method === 'PATCH') {
        const input = await body<{ order?: unknown }>(request)
        const current = new Map(stored.screenshots.map((shot) => [shot.id, shot]))
        const order: unknown[] = Array.isArray(input.order) ? input.order : []
        const picked = order.flatMap((sid) => (typeof sid === 'string' && current.has(sid) ? [current.get(sid)!] : []))
        if (!Array.isArray(input.order) || order.length !== current.size || picked.length !== order.length || new Set(picked).size !== picked.length) {
          return fail(400, 'invalid_request', 'order must be a permutation of the current screenshot ids')
        }
        stored.screenshots = picked
        return json(stored.screenshots)
      }
      return undefined
    }
    if (stored && sub === 'access-requests') {
      if (!maintains(stored)) return forbidden()
      if (stored.applicationIAM) return fail(409, 'conflict', 'Access requests of this app are managed by the Platform')
      if (!subId && method === 'GET') {
        const requests = state.accessRequests.filter((entry) => entry.appId === stored.id)
        const pending = requests.filter((entry) => entry.status === 'pending').sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
        const previous = requests.filter((entry) => entry.status !== 'pending').reverse()
          .sort((a, b) => (b.decidedAt ?? '').localeCompare(a.decidedAt ?? '')).slice(0, 20)
        return json([...pending, ...previous])
      }
      const decision = segments[4]
      if (subId && method === 'POST' && (decision === 'approve' || decision === 'decline')) {
        const entry = state.accessRequests.find((entry) => entry.id === subId && entry.appId === stored.id)
        if (!entry) return notFound()
        if (entry.status !== 'pending') return fail(409, 'conflict', 'Access request is already decided')
        const now = new Date().toISOString()
        // No await between the app write and the decision: both become visible together.
        if (decision === 'approve' && !visible(stored, entry.requester.id)) {
          stored.share.extraPersonIds.push(entry.requester.id)
          stored.updatedAt = now
        }
        entry.status = decision === 'approve' ? 'approved' : 'declined'
        entry.decidedAt = now
        entry.decidedBy = person(state.callerId)
        return json(decision === 'approve' ? { request: entry, app: toApp(stored) } : { request: entry })
      }
      return undefined
    }
    if (!stored || !visible(stored)) return notFound()
    const canEdit = maintains(stored)
    if (!sub && method === 'GET') return json(toApp(stored))
    if (!sub && method === 'PATCH') {
      if (!canEdit) return forbidden()
      const input = await body<Partial<Pick<StoredApp, 'displayName' | 'description' | 'icon' | 'tags' | 'groupId' | 'slug' | 'share' | 'guide' | 'capabilities' | 'contribution' | 'lifecycleOperationId'>> & { ownerIds?: string[] }>(request)
      if (stored.applicationIAM && (input.share !== undefined || input.ownerIds !== undefined)) return fail(409, 'conflict', 'Sharing of this app is managed by the Platform')
      if (input.contribution !== undefined) {
        const scope = CONTRIBUTION_SCOPES.find((known) => known === (input.contribution as { scope?: unknown } | null)?.scope)
        if (!scope) return fail(400, 'invalid_request', 'contribution.scope must be off, group or company')
        // Group proposals go to the managing group; an app born without a department has none.
        if (scope === 'group' && stored.managementGroupId === undefined) return fail(400, 'invalid_request', 'contribution.scope group needs a managing group')
        input.contribution = { scope }
      }
      // Like the server: an explicit group change needs a membership now; repeating the current group is not a change.
      if (input.groupId === null) return fail(400, 'invalid_request', 'groupId cannot be removed')
      if (input.groupId !== undefined && input.groupId !== stored.groupId && !personGroups(state.callerId).has(input.groupId)) {
        return fail(400, 'invalid_request', 'groupId must be one of your directory groups')
      }
      // Written once, by the creator, on a draft that is not bound yet; the same id again is a replay.
      if (input.lifecycleOperationId !== undefined) {
        if (stored.stackId !== null || stored.createdById !== state.callerId) return forbidden()
        if (stored.lifecycleOperationId !== undefined && stored.lifecycleOperationId !== input.lifecycleOperationId) return fail(409, 'conflict', 'lifecycleOperationId is already set')
      }
      if (input.guide !== undefined && (typeof input.guide !== 'string' || [...input.guide].length > 4000)) {
        return fail(400, 'invalid_request', 'guide must be at most 4000 characters')
      }
      if (input.capabilities !== undefined) {
        if (!Array.isArray(input.capabilities) || input.capabilities.length > 10 ||
          input.capabilities.some((value) => typeof value !== 'string' || !value.trim() || [...value.trim()].length > 60)) {
          return fail(400, 'invalid_request', 'capabilities must have at most 10 non-empty items of at most 60 characters')
        }
        input.capabilities = input.capabilities.map((value) => value.trim())
      }
      const oldPath = appPathOf(stored)
      const nextGroup = input.groupId ?? stored.groupId
      const nextSlug = input.slug ?? stored.slug
      if ((nextGroup !== null && !state.groups.some((g) => g.id === nextGroup)) || !isValidSlug(nextSlug)) return fail(400, 'invalid_request', 'invalid group or slug')
      if (!stored.personal && state.apps.some((a) => a.id !== stored.id && !a.personal && a.groupId === nextGroup && a.slug === nextSlug)) return fail(409, 'slug_taken', 'slug taken')
      if (input.ownerIds && (input.ownerIds.length === 0 || input.ownerIds.some((ownerId) => !state.people.some((p) => p.id === ownerId)))) {
        return fail(400, 'invalid_request', 'owners must be known people')
      }
      if (input.share?.scope === 'public' && stored.share.scope !== 'public' && !me().isConsoleAdmin) return forbidden()
      const nextShare = input.share ?? stored.share
      if (nextShare.scope === 'group' && nextShare.groupIds.length === 0) return fail(400, 'invalid_request', 'share.groupIds must include at least one group')
      if (nextShare.extraPersonIds.some((id) => (input.ownerIds ?? stored.ownerIds).includes(id))) return fail(400, 'invalid_request', 'A person cannot be both an owner and an extra viewer')
      Object.assign(stored, {
        ...Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined && key !== 'ownerIds')),
        ...(input.ownerIds ? { ownerIds: input.ownerIds } : {}),
        updatedAt: new Date().toISOString(),
      })
      const newPath = appPathOf(stored)
      if (newPath !== oldPath) state.appRedirects.set(oldPath, stored.id)
      return json(toApp(stored))
    }
    if (!sub && method === 'DELETE') {
      if (!canEdit) return forbidden()
      const refusal = lifecycleDeletionRefusal(stored, url.searchParams.getAll('retirementOperationId'))
      if (refusal) return refusal
      state.apps.splice(state.apps.indexOf(stored), 1)
      state.accessRequests = state.accessRequests.filter((entry) => entry.appId !== stored.id)
      state.comments = state.comments.filter((entry) => entry.comment.appId !== stored.id)
      for (const shot of stored.screenshots) state.screenshotFiles.delete(shot.id)
      return new Response(null, { status: 204 })
    }
    if (sub === 'bind' && method === 'POST') {
      if (!canEdit) return forbidden()
      const input = await body<{ stackId: string; appName: string; applicationId?: string }>(request)
      // Like the server: the first bind completes creation in the record's current group, so the caller must belong to
      // it now (no Console administrator exception), also after an owner moved the unbound record there. A record
      // already bound keeps the conflict, whatever the caller's memberships.
      if (stored.stackId) return fail(409, 'already_bound', 'The app is already bound to a platform stack')
      if (stored.groupId !== null && !personGroups(state.callerId).has(stored.groupId)) return fail(400, 'invalid_request', 'groupId must be one of your directory groups')
      Object.assign(stored, {
        stackId: input.stackId, appName: input.appName, ...(input.applicationId ? { applicationId: input.applicationId } : {}), updatedAt: new Date().toISOString(),
      })
      return json(toApp(stored))
    }
    return undefined
  }

  if (head === 'admin' && id === 'platform' && method === 'GET') {
    return json({
      projectId: state.projectId,
      teamSlug: 'commerce-team',
      github: { connected: true, connectionId: 'github-source-207cb7ce' },
      registry: { connected: true, connectionId: 'registry-ghcr' },
      defaultTemplateId: 'nextjs-postgres',
    } satisfies PlatformSettings)
  }
  if (head === 'admin' && id === 'conversation' && !sub && (method === 'GET' || method === 'PUT')) {
    if (!isAdmin()) return forbidden()
    return method === 'GET' ? conversationAnswer() : putConversation(request)
  }
  return undefined
}
