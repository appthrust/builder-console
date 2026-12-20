import { z } from 'zod'
import { accountStorage } from '../../shell/tab-owner'
import { knownValue } from '../../model/contracts/build'
import type { LifecyclePlan } from '../../api/lifecycle'
import type { SourceRepositoryRequest, StackRequest } from '../../model/contracts/catalog'
import type { BusinessApp } from '../../model/contracts/console'
import { initialValues, type CreateValues } from './form'
import type { CreateProgress, SubmitPhase } from './submit'

export const createSteps = ['start', 'details', 'share', 'confirm'] as const
export type CreateStep = (typeof createSteps)[number]
export type Step = 0 | 1 | 2 | 3
export interface CreateSession {
  version: 1
  seed?: { template?: string; intent?: string }
  values: CreateValues
  step: CreateStep
  invalidDetails?: Array<'displayName' | 'repository' | 'urlName'>
  progress: CreateProgress
  phase?: SubmitPhase
  failure?: { message: string }
}

const phases = z.enum(['draft', 'source', 'checking', 'platform', 'bind', 'waiting', 'application', 'stack', 'access', 'cancelling'])
const stages = z.enum(['pending', 'application', 'source', 'stack', 'access', 'ready', 'blocked', 'cancelling', 'cancelled', 'deleting', 'deleted'])
const origin = z.object({ appName: z.string(), kind: z.enum(['template', 'existing']), repository: z.string().optional(), templateId: z.string().optional() })
const binding = z.object({ repository: z.string(), image: z.string().optional(), revision: z.string().optional(), connectionId: z.string().optional() })
const provenance = z.enum(['created', 'found'])
/** A readback hit with what is shown for it: a repository's creation time and its attempt's first send, each as read. */
const candidate = z.discriminatedUnion('step', [
  z.object({ step: z.literal('source'), id: z.string(), binding, createdAt: z.string().optional(), sentAt: z.string().optional() }),
  z.object({ step: z.literal('stack'), id: z.string(), appName: z.string() }),
])
/** A create request this tab built and sent: resent exactly as it was (Platform compares it with the first one). */
const sentRequest = <T,>() => z.custom<T>((value) => typeof value === 'object' && value !== null && !Array.isArray(value))

const sessionSchema = z.object({
  version: z.literal(1),
  seed: z.object({ template: z.string().optional(), intent: z.string().optional() }).optional(),
  values: z.object({
    entry: z.enum(['existing', 'template', 'image']).optional(), imageRef: z.string(),
    repository: z.object({ fullName: z.string(), defaultBranch: z.string() }).optional(),
    repositoryFilter: z.string().optional(),
    repositoryLimit: z.number().int().positive().optional(),
    intent: z.string(), templateId: z.string().optional(), displayName: z.string(), description: z.string(),
    templateDefaults: z.object({ displayName: z.string(), description: z.string() }).optional(),
    tags: z.array(z.string()), tagDraft: z.string().default(''), groupId: z.string(), urlName: z.string(), urlNameEdited: z.boolean(),
    urlNameFallback: z.string().regex(/^app-[0-9a-f]{6}$/).optional(),
    scope: z.enum(['private', 'group', 'company', 'public']), shareGroupIds: z.array(z.string()).nullable(),
  }),
  step: z.enum(createSteps),
  invalidDetails: z.array(z.enum(['displayName', 'repository', 'urlName'])).optional(),
  progress: z.object({
    // This tab's own record of the console app the attempt made (read through the boundary when it was made).
    draft: z.custom<BusinessApp>((value) => typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string').optional(),
    sourceRepositoryId: z.string().optional(),
    sourceRepositoryOrigin: origin.optional(),
    // Where the kept repository is: a resumed attempt shows it, not the destination resolved now.
    sourceRepositoryBinding: binding.optional(),
    // How the kept ids were learned: only a `created` one is deleted by the wizard's own cleanup; absent = never by it.
    sourceRepositoryProvenance: provenance.optional(),
    stackId: z.string().optional(), stackAppName: z.string().optional(), stackProvenance: provenance.optional(),
    // A reload keeps an unconfirmed step unconfirmed: only the readback may follow.
    unconfirmed: phases.optional(),
    // Creates that may have been applied: their key and exact request, resent before anything else so Platform
    // replays instead of creating twice. `request`/`binding`/`sentAt` are optional for progress saved before they were kept.
    attempts: z.object({
      source: z.object({ key: z.string(), origin, request: sentRequest<SourceRepositoryRequest>().optional(), binding: binding.optional(), sentAt: z.string().optional() }).optional(),
      stack: z.object({ key: z.string(), appName: z.string(), sourceRepositoryId: z.string().optional(), request: sentRequest<StackRequest>().optional() }).optional(),
    }).optional(),
    // A refused resend stays held across reloads: nothing is sent for it until the user chooses a readback's hit or,
    // after a readback that did not find it, explicitly gives it up.
    unsettled: z.enum(['source', 'stack']).optional(),
    unsettledSearched: z.boolean().optional(),
    // A readback hit awaiting the user's choice stays one across reloads (nothing is sent meanwhile).
    candidate: candidate.optional(),
    // Hits the user said are not theirs, each for its resource kind and the attempt (key) it was rejected for.
    notMine: z.array(z.object({ key: z.string().optional(), candidate })).optional(),
    // A launch's draft create without a readable answer stays held across reloads: no second create, no pick by name.
    draftUnknown: z.boolean().optional(),
    // A lifecycle launch: its exact request and key until an answer names the operation (a reload resends exactly
    // that), then the operation it goes on with, and a continuation whose answer was lost (resent under its key).
    lifecycle: z.object({
      appName: z.string(),
      plan: sentRequest<LifecyclePlan>().optional(), fingerprint: z.string().optional(), clientRequestId: z.string().optional(),
      key: z.string().optional(), sentAt: z.string().optional(),
      operationId: z.string().optional(), linked: z.boolean().optional(), stage: stages.optional(),
      applicationId: z.string().optional(), sourceRepositoryId: z.string().optional(), stackId: z.string().optional(),
      continuation: z.object({ action: z.enum(['resume', 'cancel']), key: z.string() }).optional(),
      cancelRequested: z.boolean().optional(), held: z.boolean().optional(), bindSent: z.boolean().optional(),
    }).optional(),
  }),
  phase: phases.optional(),
  failure: z.object({ message: z.string() }).optional(),
})

// A department link owns its own unfinished form. Once a draft exists, keep
// only its id here so an explicit resume or completion cannot leave a stale copy.
const draftPrefix = 'builder-console:create:'
const wizardKey = (groupId?: string) => groupId ? `builder-console:create-group:${groupId}` : `${draftPrefix}new`

// Older tabs saved every launch in the same slot. Move only an attempt whose
// department is known, writing the new slot before giving up the original.
export function readGroupSession(groupId: string, storage = accountStorage): CreateSession | undefined {
  try {
    const key = wizardKey(groupId)
    if (storage.getItem(key) === null) {
      const previous = readCreateSession(undefined, storage)
      if (!previous) return undefined
      const draft = previous.progress.draft
      if ((draft ? draft.group?.id : previous.values.groupId) !== groupId) return undefined
      if (saveCreateSession(previous, storage, groupId)) storage.removeItem(wizardKey())
      return previous
    }
    return readCreateSession(undefined, storage, groupId)
  } catch { return undefined }
}

/** Session storage can be unavailable (privacy settings); creation itself must still work. */
export function readCreateSession(draftId?: string, storage: Pick<Storage, 'getItem'> = accountStorage, groupId?: string): CreateSession | undefined {
  try {
    const value = storage.getItem(draftId ? draftPrefix + draftId : wizardKey(groupId))
    const raw = !draftId && value?.startsWith(draftPrefix) ? storage.getItem(value) : value
    const parsed = raw ? sessionSchema.safeParse(JSON.parse(raw)) : undefined
    return parsed?.success ? parsed.data as CreateSession : undefined
  } catch { return undefined }
}

/**
 * Whether the session was saved. Storage is optional for most attempts (the in-memory one still owns its progress);
 * a lifecycle launch sends a write only once what makes it safe to repeat is saved (launch.ts `save`).
 */
// null means an explicit ?resume: update only the draft, not another wizard's slot.
export function saveCreateSession(session: CreateSession, storage?: Pick<Storage, 'setItem'>, groupId?: string | null): boolean {
  try {
    const target = storage ?? accountStorage
    const raw = JSON.stringify(session)
    const id = session.progress.draft?.id
    if (id) target.setItem(draftPrefix + id, raw)
    if (groupId !== null) target.setItem(wizardKey(groupId), id ? draftPrefix + id : raw)
    return true
  } catch {
    return false
  }
}

export function clearCreateSession(draftId?: string, storage?: Pick<Storage, 'removeItem'>, groupId?: string | null): void {
  try {
    const target = storage ?? accountStorage
    if (draftId) target.removeItem(draftPrefix + draftId)
    if (groupId !== null) target.removeItem(wizardKey(groupId))
  } catch { /* Nothing to clear when browser storage is disabled. */ }
}

/**
 * Server metadata is authoritative; locally-kept resource ids prevent duplicate
 * work. A share scope this console does not know is not carried into the form:
 * the most restrictive scope is shown and the resume opens on the share step,
 * so the user chooses the audience before anything is written.
 */
export function restoreCreateDraft(draft: BusinessApp, saved?: CreateSession): CreateSession {
  // A draft without a group resumes as 自分だけ ('').
  const groupId = draft.group?.id ?? ''
  const values = saved?.values ?? initialValues(groupId)
  const progress = { ...saved?.progress, draft }
  const entry = values.entry
  const scope = knownValue(draft.share.scope)
  return {
    version: 1,
    values: { ...values, entry, displayName: draft.displayName, description: draft.description, tags: draft.tags, groupId, urlName: draft.slug, scope: scope ?? 'private', shareGroupIds: draft.share.groupIds },
    progress,
    // A draft with a known origin resumes at confirmation. Never guess how an unknown draft was made.
    step: !entry ? 'start' : scope ? 'confirm' : 'share',
  }
}
