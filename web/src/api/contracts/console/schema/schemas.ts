import { z } from 'zod'
import { buildSchemas } from './build-sessions'

// The writer owns total collections. Readers may not turn missing grants into
// empty grants. Directory proxy shapes are pinned to appserver-go v0.5.0;
// unrelated upstream fields (e.g. profile talent) are not Console vocabulary.
const id = z.string().min(1)
const text = z.string()
const count = z.number().int().nonnegative()
const total = <T extends z.ZodType>(item: T) => z.array(item).meta({ presence: 'total' })
const observed = <T extends z.ZodType>(value: T) => value.optional().meta({ presence: 'optionalObservation' })

export const shareScopes = ['private', 'group', 'company', 'public'] as const
export const memberRoles = ['member', 'manager'] as const
export const requestStatuses = ['pending', 'approved', 'declined'] as const
export const requestStates = ['none', 'granted', 'pending', 'declined'] as const
export const contributionScopes = ['off', 'group', 'company'] as const
export const views = ['user', 'maker'] as const
export const applicationIamModes = ['frozen', 'platform'] as const
export const inboxKinds = ['accessRequest', 'feedback'] as const

export const person = z.object({ id, subject: text.nullable(), pending: z.boolean(), email: text, displayName: text, avatarVersion: text.nullable() })
export const unknownPerson = z.strictObject({ id, displayName: z.literal(''), unknown: z.literal(true) })
export const personRef = z.union([person.strict(), unknownPerson])
export const appGroup = z.object({ id, path: text, name: text })
export const screenshot = z.strictObject({ id, caption: text, width: count, height: count })
export const share = z.strictObject({ scope: z.enum(shareScopes), groupIds: total(id), extraPersonIds: total(id) })
export const contribution = z.strictObject({ scope: z.enum(contributionScopes) })
/** Derived per caller by the server (domain.Capabilities); absent grants nothing. */
export const permissions = z.strictObject({ use: z.boolean(), comment: z.boolean(), propose: z.boolean(), maintain: z.boolean(), data: z.boolean() })
export const app = z.strictObject({
  id, slug: text, displayName: text, description: text, icon: text, tags: total(text), guide: text,
  capabilities: total(text), screenshots: total(screenshot), owners: total(personRef),
  // Canonical relative path ("sales/team-a/mitsumori", or "-/personal/<id>" for an app born without a
  // department, kept after a department is assigned). No group = no department; never a synthetic group.
  path: text, group: observed(appGroup.strict()),
  // The Directory group whose managers keep managing the app: set where it was born, never moved with the
  // department. Absent for an app born personal (and from older servers); rights are never inferred from `group`.
  managementGroupId: observed(id),
  // The Platform lifecycle operation that creates this app, and the Application it settled on; absent until known.
  lifecycleOperationId: observed(id), applicationId: observed(id),
  // Who governs the app's users; absent = the console's legacy sharing and requests.
  applicationIAM: observed(z.enum(applicationIamModes)),
  stackId: text.nullable(), appName: text.nullable(), share, createdBy: personRef, createdAt: text, updatedAt: text,
  contribution, permissions: observed(permissions),
})
export const directoryEntry = app.omit({
  slug: true, guide: true, share: true, createdBy: true, managementGroupId: true, lifecycleOperationId: true, applicationId: true, applicationIAM: true,
}).extend({ canOpen: z.boolean() })
export const group = z.object({
  id, parentId: id.nullable(), name: text, slug: text, path: text, description: text, about: text,
  aboutUpdatedBy: person.nullable(), aboutUpdatedAt: text.nullable(), subgroupCount: count, memberCount: count, createdAt: text, updatedAt: text,
})
export const membership = z.object({ groupId: id, person, role: z.enum(memberRoles), inheritedFrom: id.nullable() })
export const personProfile = z.object({ person, memberships: total(z.object({ group: appGroup, role: membership.shape.role, inheritedFrom: id.nullable() })) })
export const directoryUser = z.object({ id, email: text, displayName: text })
export const migrationCounts = z.strictObject({ people: count, groups: count, memberships: count })
export const migrationResult = z.object({
  imported: migrationCounts,
  conflicts: total(z.object({ entity: text, id, reason: text })),
  merged: total(z.object({ id, replaced: id })),
})
export const me = z.strictObject({
  person: person.strict().extend({ subject: id }), effectiveGroupIds: total(id), managedGroupIds: total(id),
  isConsoleAdmin: z.boolean(), canCreateApps: z.boolean(), projectId: id,
  platformUnavailable: observed(z.boolean()), notMember: observed(z.boolean()), teamSlug: observed(text),
  directoryPublicURL: text, migration: migrationCounts.extend({ pending: z.boolean() }), view: z.enum(views),
  /** Whether a new app needs a department; an older server that does not say keeps requiring one. */
  requireDepartment: observed(z.boolean()),
})
export const config = z.strictObject({ projectId: text.max(63).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/), dashboardUrl: observed(text), newAppConversation: z.boolean() })
export const comment = z.strictObject({ id, appId: id, author: personRef, body: text, createdAt: text })
export const accessRequest = z.strictObject({
  id, appId: id, requester: personRef, message: text, status: z.enum(requestStatuses),
  requestedAt: text, decidedAt: text.nullable(), decidedBy: personRef.nullable(),
})
export const myAccessRequest = z.union([
  z.strictObject({ appName: text, exists: z.literal(false) }),
  z.strictObject({ appName: text, exists: z.literal(true), state: z.enum(requestStates), requestedAt: observed(text), decidedAt: observed(text) }),
])
export const createAccessRequest = z.union([
  z.strictObject({ state: z.literal('granted') }),
  z.strictObject({ state: z.literal('pending'), requestedAt: text }),
])
export const tool = z.object({ slug: text, name: text, description: text, url: text, liveReleaseNumber: count })
export const tools = z.union([
  z.strictObject({ available: z.literal(false), pending: observed(z.boolean()) }),
  z.strictObject({ available: z.literal(true), tools: total(tool), editUrl: observed(text), error: observed(z.literal('tools_unavailable')) }),
])
export const resolved = z.strictObject({ kind: z.enum(['group', 'app', 'entry']), id, currentPath: text })
export const settings = z.strictObject({
  projectId: id, teamSlug: observed(text.nullable()), github: z.strictObject({ connected: z.boolean(), connectionId: text.nullable() }),
  registry: z.strictObject({ connected: z.boolean(), connectionId: text.nullable() }), defaultTemplateId: text,
})
/** Console-held work for the caller on apps they maintain; zero counts are omitted by the writer. */
export const inbox = z.object({
  items: total(z.strictObject({ kind: z.enum(inboxKinds), app: z.strictObject({ id, path: text, displayName: text, icon: text }), count, since: text })),
})

export const conversationModes = ['off', 'allowlist', 'on'] as const
export const conversationSubject = z.string().min(1).max(255).regex(/^[!-~]+$/)
/** Each subject at most once, so the 200 bound counts people (`x-uniqueBy` carries the rule into the OpenAPI document). */
const conversationAllowlist = <T extends z.ZodType<{ subject: string }>>(entry: T) => z.array(entry).max(200)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>()
    entries.forEach(({ subject }, index) => {
      if (seen.has(subject)) ctx.addIssue({ code: 'custom', path: [index, 'subject'], message: 'Duplicate subject' })
      seen.add(subject)
    })
  })
  .meta({ 'x-uniqueBy': ['subject'] })
export const conversationSettingInput = z.strictObject({
  mode: z.enum(conversationModes), allowlist: conversationAllowlist(z.strictObject({ subject: conversationSubject })),
})
export const conversationSetting = z.strictObject({
  mode: z.enum(conversationModes),
  allowlist: conversationAllowlist(z.strictObject({ subject: conversationSubject, displayName: observed(text) })),
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  updatedAt: observed(z.iso.datetime({ offset: true })), updatedBy: observed(personRef),
})
export const conversationSettingRead = conversationSetting.extend({ mode: text })
export const conversationSettingETag = z.string().regex(/^"cs-(0|[1-9][0-9]*)"$/)
  .refine((value) => Number.isSafeInteger(Number(value.slice(4, -1))))
  .meta({ 'x-maxVersion': Number.MAX_SAFE_INTEGER })
export const conversationSettingHeaders = z.strictObject({ 'If-Match': conversationSettingETag })
// Details are JSON, not authority or diagnostics. Transport deliberately drops
// them from client errors; their keys must never become schema paths.
export const error = z.object({ error: text, message: text, details: observed(z.json()) })
const list = <T extends z.ZodType>(item: T) => z.object({ items: total(item) })
export const schemas = {
  ...buildSchemas,
  ConversationSetting: conversationSetting, ConversationSettingRead: conversationSettingRead,
  ConversationSettingInput: conversationSettingInput, ConversationSettingHeaders: conversationSettingHeaders,
  ConversationSettingETag: conversationSettingETag,
  Person: person, UnknownPerson: unknownPerson, PersonRef: personRef, AppGroup: appGroup, SharePolicy: share, Screenshot: screenshot,
  App: app, AppList: list(app), DirectoryEntry: directoryEntry, DirectoryEntryList: list(directoryEntry),
  GroupList: list(group), PersonList: list(person), PersonProfile: personProfile,
  MembershipList: list(membership), DirectoryUserList: list(directoryUser), MigrationResult: migrationResult,
  Me: me, Config: config, Comment: comment, CommentList: total(comment), ScreenshotList: total(screenshot),
  AccessRequestList: total(accessRequest), MyAccessRequest: myAccessRequest, CreateAccessRequest: createAccessRequest,
  ApproveAccessRequest: z.strictObject({ request: accessRequest, app }), DeclineAccessRequest: z.strictObject({ request: accessRequest }),
  Tools: tools, Resolved: resolved, Settings: settings, Inbox: inbox, Error: error,
}
export type SchemaName = keyof typeof schemas
