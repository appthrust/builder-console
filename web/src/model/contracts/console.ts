// Console domain values that arrive through the response boundary
// (api/contracts/console/*), and the pure operations on them. Feature code
// reads these types, never the wire.

// Inferred at the canonical boundary; no parallel handwritten conversation
// domain declarations. Features import these types, never the raw schemas.
export type {
  BuildSession, BuildSessionList, BuildTurn, BuildTurnList, BuildReply, BuildSpecification, BuildSpecRevision, BuildError,
  BuildCreateSessionInput, BuildTurnInput, BuildResolutionInput, BuildPublishInput,
  BuildPublishResult, BuildResolveResult, BuildListQuery, BuildMutationHeaders, BuildCreateHeaders, BuildETag,
} from '../../api/contracts/console/build-sessions'
export type { ConversationSetting, ConversationSettingInput } from '../../api/contracts/console/conversation-setting'

/** A Directory person. `avatarVersion`: null without a profile picture, else when it last changed (the image URL's cache-buster). */
export type Person = { id: string; subject: string | null; pending: boolean; email: string; displayName: string; avatarVersion: string | null }

/**
 * A person the console server can no longer resolve (removed from the
 * Directory). Only the id is known: no name, email or contact is invented.
 */
export type UnknownPerson = { unknown: true; id: string }

/** A person reference from the console server: resolved, or explicitly unknown. */
export type PersonRef = Person | UnknownPerson

export function isUnknownPerson(person: PersonRef): person is UnknownPerson {
  return 'unknown' in person
}

/** A Directory group (`GET groups`). */
export type Group = {
  id: string
  parentId: string | null
  name: string
  slug: string
  /** Ancestor slugs joined by "/". */
  path: string
  description: string
  about: string
  aboutUpdatedBy: Person | null
  aboutUpdatedAt: string | null
  subgroupCount: number
  memberCount: number
  createdAt: string
  updatedAt: string
}
export interface AppComment {
  id: string
  appId: string
  author: PersonRef
  body: string
  createdAt: string
}
/** Counts of console-held people, groups and memberships still to push into the Directory (release N only). */
export type DirectoryMigration = { pending: boolean; people: number; groups: number; memberships: number }
/**
 * The home the caller starts from: `maker` when they are a console admin,
 * manage a group or own an app; otherwise `user`. The UI may widen `user` to
 * `maker` (unfinished drafts are a Platform fact), never narrow it.
 */
export type ConsoleView = 'user' | 'maker'
export type Me = {
  person: Person & { subject: string }
  /** Groups the caller belongs to: direct memberships plus their descendants (Directory `/me`). */
  effectiveGroupIds: string[]
  /** Groups the caller manages, direct and inherited; their managers edit the group's apps. */
  managedGroupIds: string[]
  isConsoleAdmin: boolean
  canCreateApps: boolean
  projectId: string
  /** True when the Platform API role lookup failed; canCreateApps and isConsoleAdmin are then false. */
  platformUnavailable?: boolean
  /** The Project rejected this account; this is not a Platform outage. */
  notMember?: boolean
  /** Owning Team of the Project; absent since access is resolved from Project IAM. */
  teamSlug?: string
  /** Public origin of the Directory built-in app (profiles, group management, avatars); empty when not linked. */
  directoryPublicURL: string
  migration: DirectoryMigration
  /** Unknown wire values read as `user`: an unrecognized view never widens the UI. */
  view: ConsoleView
  /**
   * A new app needs a department (管理部署). False only when the server says so: a server
   * too old to say keeps the requirement, so the UI never offers a choice it would refuse.
   */
  requireDepartment: boolean
}

/** `GET /config` from cmd/server; `dashboardUrl` is the Dashboard's Team settings page (only an absolute http(s) URL is kept). */
export interface ConsoleConfig {
  projectId: string
  dashboardUrl?: string
  newAppConversation: boolean
}

/** Unknown states carry no wire string and never grant permission. */
export type ConsoleValue<K extends string> = { kind: 'known'; value: K } | { kind: 'unknown' }
export interface Screenshot { id: string; caption: string; width: number; height: number }
export interface AppGroup { id: string; path: string; name: string }
export interface SharePolicy {
  scope: ConsoleValue<'private' | 'group' | 'company' | 'public'>
  groupIds: string[]
  extraPersonIds: string[]
}
export type ContributionScope = 'off' | 'group' | 'company'
/** Who may propose improvements to an app: nobody, members of its group, or the whole company. */
export interface Contribution { scope: ConsoleValue<ContributionScope> }
/**
 * The caller's authority on one app, derived by the server. `data` is separate
 * from `maintain` so the UI never conflates them. Missing permissions grant nothing.
 */
export interface AppPermissions { use: boolean; comment: boolean; propose: boolean; maintain: boolean; data: boolean }
export const NO_APP_PERMISSIONS: AppPermissions = Object.freeze({ use: false, comment: false, propose: false, maintain: false, data: false })
export interface BusinessApp {
  id: string
  slug: string
  displayName: string
  description: string
  icon: string
  tags: string[]
  guide: string
  capabilities: string[]
  screenshots: Screenshot[]
  /** The app's canonical relative path (`paths.app`); one born without a department keeps `-/personal/<id>`. */
  path: string
  /** The department; absent when none is assigned (never a stand-in group). It grants nothing by itself. */
  group?: AppGroup
  /**
   * The Directory group whose managers manage this app: where it was born, unchanged when the department
   * changes. Absent for an app born without a department, and from servers that do not say.
   */
  managementGroupId?: string
  /** The Platform lifecycle operation creating this app; absent when none was recorded. */
  lifecycleOperationId?: string
  /** The Platform Application this app is bound to, once known. */
  applicationId?: string
  /**
   * Who governs the app's users: absent = the console (legacy); `frozen` = moving
   * to the Platform, nothing writes them; `platform` = only the Platform API does.
   */
  applicationIAM?: ConsoleValue<'frozen' | 'platform'>
  owners: PersonRef[]
  stackId: string | null
  appName: string | null
  share: SharePolicy
  createdBy: PersonRef
  createdAt: string
  updatedAt: string
  contribution: Contribution
  permissions: AppPermissions
}
export interface DirectoryEntry {
  id: string
  path: string
  displayName: string
  description: string
  icon: string
  tags: string[]
  capabilities: string[]
  screenshots: Screenshot[]
  /** The department; absent when none is assigned. */
  group?: AppGroup
  owners: PersonRef[]
  stackId: string | null
  appName: string | null
  createdAt: string
  updatedAt: string
  canOpen: boolean
  contribution: Contribution
  permissions: AppPermissions
}
/** `GET /api/console/inbox`: console-held work waiting for the caller on apps they maintain (zero counts omitted). */
export interface InboxServerItem {
  kind: 'accessRequest' | 'feedback'
  app: { id: string; path: string; displayName: string; icon: string }
  count: number
  since: string
}
export interface PersonProfile {
  person: Person
  memberships: { group: AppGroup; role: ConsoleValue<'member' | 'manager'>; inheritedFrom: string | null }[]
}
export interface Membership {
  groupId: string
  person: Person
  role: ConsoleValue<'member' | 'manager'>
  inheritedFrom: string | null
}
export interface DirectoryUser { id: string; email: string; displayName: string }
export interface DirectoryMigrationResult {
  imported: { people: number; groups: number; memberships: number }
  conflicts: { entity: string; id: string; reason: string }[]
  merged: { id: string; replaced: string }[]
}
export interface AccessRequest {
  id: string
  appId: string
  requester: PersonRef
  message: string
  status: ConsoleValue<'pending' | 'approved' | 'declined'>
  requestedAt: string
  decidedAt: string | null
  decidedBy: PersonRef | null
}
export type MyAccessRequest =
  | { appName: string; exists: false }
  | { appName: string; exists: true; state: ConsoleValue<'none' | 'granted' | 'pending' | 'declined'>; requestedAt?: string; decidedAt?: string }
export type CreatedAccessRequest =
  | { kind: 'supported'; value: { state: 'granted' } | { state: 'pending'; requestedAt: string } }
  | { kind: 'unsupported'; identity: Record<string, never> }
export type Resolved =
  | { kind: 'supported'; value: { kind: 'group' | 'app' | 'entry'; id: string; currentPath: string } }
  | { kind: 'unsupported'; identity: { id: string; currentPath: string } }
export interface AppTool { slug: string; name: string; description: string; url: string; liveReleaseNumber: number }
export type AppTools =
  | { available: false; pending?: boolean }
  | { available: true; tools: AppTool[]; editUrl?: string; error?: ConsoleValue<'tools_unavailable'> }
export interface PlatformSettings {
  projectId: string
  teamSlug?: string | null
  github: { connected: boolean; connectionId: string | null }
  registry: { connected: boolean; connectionId: string | null }
  defaultTemplateId: string
}

/** Group tree built from the flat `GET /groups` list, siblings sorted by name. */
export type GroupNode = Group & { children: GroupNode[]; depth: number }

export function buildGroupTree(groups: Group[]): GroupNode[] {
  const nodes = new Map<string, GroupNode>()
  for (const group of groups) nodes.set(group.id, { ...group, children: [], depth: 0 })
  const roots: GroupNode[] = []
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  const sort = (list: GroupNode[], depth: number) => {
    list.sort((a, b) => a.name.localeCompare(b.name, 'ja'))
    for (const node of list) {
      node.depth = depth
      sort(node.children, depth + 1)
    }
  }
  sort(roots, 0)
  return roots
}

/** Depth-first order of a group tree (select options, admin tree). */
export function flattenGroupTree(nodes: GroupNode[]): GroupNode[] {
  return nodes.flatMap((node) => [node, ...flattenGroupTree(node.children)])
}

/** Ids of `groupId` and every descendant. */
export function subtreeIds(groups: Group[], groupId: string): Set<string> {
  const ids = new Set([groupId])
  let grew = true
  while (grew) {
    grew = false
    for (const group of groups) {
      if (group.parentId && ids.has(group.parentId) && !ids.has(group.id)) {
        ids.add(group.id)
        grew = true
      }
    }
  }
  return ids
}

/** Ancestors of a group path, root first: "a/b/c" → ["a", "a/b", "a/b/c"]. */
export function pathPrefixes(path: string): string[] {
  const parts = path.split('/').filter(Boolean)
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
}

/**
 * Born without a department: its reserved `-/personal/<id>` path says so for good, also once a department is
 * assigned. Such an app has no managing group, so it never takes group proposals.
 */
export function isPersonalBorn(app: Pick<BusinessApp, 'path'>): boolean {
  return app.path.startsWith('-/personal/')
}

/**
 * The managing group (`managementGroupId`) by its Directory name, else its exact id; undefined when the server
 * names none. Never the app's department: moving the app does not move who manages it.
 */
export function managementGroupName(app: Pick<BusinessApp, 'managementGroupId'>, groups: readonly Pick<Group, 'id' | 'name'>[]): string | undefined {
  if (!app.managementGroupId) return undefined
  return groups.find((group) => group.id === app.managementGroupId)?.name ?? app.managementGroupId
}

/** Console admins and managers of the group (direct or inherited; `Me.managedGroupIds` already carries both). */
export function canManageGroup(me: Pick<Me, 'isConsoleAdmin' | 'managedGroupIds'>, groupId: string): boolean {
  return me.isConsoleAdmin || me.managedGroupIds.includes(groupId)
}

/**
 * The caller's membership roots: effective groups whose parent is not effective.
 * `effectiveGroupIds` is direct memberships plus descendants, so these are the
 * direct memberships (a direct membership below another one folds into it).
 */
export function membershipRoots(me: Pick<Me, 'effectiveGroupIds'>, groups: readonly Group[]): Group[] {
  const effective = new Set(me.effectiveGroupIds)
  return groups.filter((group) => effective.has(group.id) && !(group.parentId && effective.has(group.parentId)))
}

export const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/
export const RESERVED_SLUGS: Record<string, true> = { mine: true, company: true, new: true, help: true, logout: true, api: true, oauth2: true, '-': true }

export function isValidSlug(slug: string): boolean {
  return slug.length <= 63 && SLUG_PATTERN.test(slug) && !Object.hasOwn(RESERVED_SLUGS, slug)
}
