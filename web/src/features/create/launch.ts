// The 自分だけ ひな形 launch (application-lifecycle lifecycle.md §2–3). The Console draft comes first; Platform then makes
// the Application, with its creator as the first administrator, before any repository, stack or publish exists, all
// under one lifecycle operation that Platform keeps:
// - The validated plan, its fingerprint, the request id and the Idempotency-Key are kept before the first send. Until an
//   answer names the operation, every later attempt resends exactly that request under that key, and Platform answers
//   the same operation. Nothing is ever looked up or adopted by name, and no other key is tried.
// - The operation id is written once on the draft (`lifecycleOperationId`), so a reload or another device finds the
//   operation by id. A read never advances it.
// - Stages advance only under this person's request: `resume` re-enters. A continuation whose answer was lost is resent
//   under its own key; an answered one never is (the next gets a new key). Waiting and blocked operations stop there
//   and say so; going on is the user's choice.
// - Ready: the Console binds exactly the stack and Application the operation names. Only once its answer (or, after a
//   lost answer, its readback) shows this draft bound to this operation's Application and stack is the chosen access
//   queued; it is written once the bound app's publish exists. The app is published behind sign-in (`Authenticated`)
//   from the start, so it is never open before that access applies. Build and URL readiness follow on the app page.
// - Cancel: `/cancel` until Platform answers `cancelled`; only then is anything cleared here.
import { ORPCError } from '@orpc/client'
import { isConsoleError } from '../../api/console'
import { platformErrorEnvelope } from '../../api/platform-error'
import type { CreateApi } from '../../api/create'
import type { LifecycleApi, LifecyclePlan, LifecycleResult } from '../../api/lifecycle'
import type { ResolvedRepositoryDestination } from '../../model/contracts/catalog'
import type { BusinessApp } from '../../model/contracts/console'
import { buildCreateStackRequest, buildSourceRepositoryRequest, type CreateCatalog } from '../../model/create'
import { queueCreatedAppAccess } from './access'
import { text } from './copy'
import {
  CreateFailed,
  ensureDraft,
  failed,
  LifecycleHold,
  refused,
  refusedResend,
  type CreateProgress,
  type CreateRequest,
  type LifecycleAttempt,
  type LifecycleStage,
  type SubmitPhase,
} from './submit'

export type LifecycleCalls = Pick<LifecycleApi, 'consoleRequiresDepartment' | 'validate' | 'execute' | 'read' | 'resume' | 'cancel'>

export interface LaunchDeps {
  api: Pick<CreateApi, 'createApp' | 'updateApp' | 'bindApp' | 'removeApp' | 'app'>
  lifecycle: LifecycleCalls
  catalog: CreateCatalog
  /** Publish-ready domain base for the app URL. */
  domain: string
  /** The destination the user saw; a new plan binds its revision. */
  destination?: ResolvedRepositoryDestination
  onPhase: (phase: SubmitPhase) => void
  onProgress?: (progress: CreateProgress) => void
  /**
   * Saves `progress` where a reload finds it; false when it could not be saved (storage full or disabled). Every
   * lifecycle write (draft create, execute, resume, cancel, bind) is sent only after what makes it safe to repeat is
   * saved; otherwise nothing is sent and the attempt stops with `LifecycleHold('storage')`.
   */
  save: (progress: CreateProgress) => boolean
  /** The pause before resuming an operation that is still waiting (none: go on at once). */
  pause?: () => Promise<void>
  /** Continuations one attempt sends before it stops and says Platform is still preparing. */
  rounds?: number
}

/** Continuations one attempt sends before it hands the choice to go on back to the user. */
export const LAUNCH_ROUNDS = 30
/** The wizard's pause between continuations while Platform waits. */
export const LAUNCH_PAUSE_MS = 2_000

/** The launch kept for this attempt, or the one the Console draft records (another tab or device started it). */
export function launchOf(progress: CreateProgress): LifecycleAttempt | undefined {
  if (progress.lifecycle) return progress.lifecycle
  const draft = progress.draft
  return draft?.lifecycleOperationId ? { appName: draft.appName ?? draft.slug, operationId: draft.lifecycleOperationId, linked: true } : undefined
}

/**
 * The plan of a new launch: the same private repository from the template and the same stack as the ひな形 path makes,
 * except that the stack takes the source the operation creates (no id yet) and publishes behind sign-in.
 */
export function buildLaunchPlan(appName: string, catalog: CreateCatalog, destination: ResolvedRepositoryDestination, domain: string): LifecyclePlan {
  const stack = buildCreateStackRequest(appName, { kind: 'application-source-repository', sourceRepositoryId: appName }, catalog, domain)
  const publish = stack.publish
  if (!publish) throw new Error('A launch publishes its app')
  return {
    source: buildSourceRepositoryRequest(appName, catalog, destination),
    stack: { ...stack, source: { kind: 'application-source-repository' }, publish: { ...publish, access: { mode: 'Authenticated' } } },
    authorizer: 'builder-console',
  }
}

/** Create and bind enforce the rule server-side. It can change after either a new or a reused draft was saved. */
async function checkedDepartmentRequirement(projectId: string, draft: BusinessApp, lifecycle: LifecycleCalls): Promise<boolean> {
  const requireDepartment = await lifecycle.consoleRequiresDepartment(projectId)
  if (requireDepartment && !draft.group) throw new Error(text.personal.groupRequired)
  return requireDepartment
}

/** Only this attempt sees both policies. Neither the combined conditions nor the Console rule travel with an execute. */
async function validateLaunch(projectId: string, draft: BusinessApp, plan: LifecyclePlan, lifecycle: LifecycleCalls) {
  const requireDepartment = await checkedDepartmentRequirement(projectId, draft, lifecycle)
  const { fingerprint, conditions } = await lifecycle.validate(projectId, plan)
  return Object.freeze({ fingerprint, conditions: Object.freeze({ ...conditions, requireDepartment }) })
}

const STAGE_PHASE: Partial<Record<LifecycleStage, SubmitPhase>> = {
  pending: 'waiting', application: 'application', source: 'source', stack: 'stack', access: 'access', ready: 'bind', cancelling: 'cancelling',
}

/** What an answer says about the launch. An answer for another operation (or another kind) is not this launch's. */
function record(launch: LifecycleAttempt, result: LifecycleResult): LifecycleAttempt {
  if (result.operation.type !== 'applicationLifecycle.create' || (launch.operationId && result.operation.id !== launch.operationId)) {
    throw new Error('The lifecycle answer names another operation')
  }
  return {
    ...launch, operationId: result.operation.id, stage: result.stage,
    ...(result.applicationId ? { applicationId: result.applicationId } : {}),
    ...(result.sourceRepositoryId ? { sourceRepositoryId: result.sourceRepositoryId } : {}),
    ...(result.stackId ? { stackId: result.stackId } : {}),
  }
}

/** One attempt's view of the launch: what it kept, what it reports, and the continuation it sends. */
function session(projectId: string, resume: CreateProgress, deps: Pick<LaunchDeps, 'lifecycle' | 'onPhase' | 'onProgress' | 'save'>) {
  const progress: CreateProgress = { ...resume }
  const state = { phase: 'draft' as SubmitPhase }
  const enter = (next: SubmitPhase) => {
    state.phase = next
    deps.onPhase(next)
  }
  const keep = (launch: LifecycleAttempt | undefined) => {
    progress.lifecycle = launch
    deps.onProgress?.({ ...progress })
  }
  /** Whether the progress as it is now is saved for a reload (checked before each write). */
  const durable = () => deps.save({ ...progress })
  /**
   * `resume` or `cancel`. Its key is kept before it is sent; a lost answer keeps it for the resend, a refusal (a 4xx:
   * not applied) drops it, and an answer ends it.
   */
  const step = async (launch: LifecycleAttempt, action: 'resume' | 'cancel'): Promise<LifecycleAttempt> => {
    const id = launch.operationId
    if (!id) throw new Error('A continuation needs its operation')
    const key = launch.continuation?.action === action ? launch.continuation.key : crypto.randomUUID()
    const sent: LifecycleAttempt = { ...launch, continuation: { action, key } }
    keep(sent)
    if (!durable()) {
      keep(launch)
      throw new LifecycleHold('storage')
    }
    let result: LifecycleResult
    try {
      result = await deps.lifecycle[action](projectId, id, key)
    } catch (error) {
      if (refused(error)) {
        keep({ ...sent, continuation: undefined })
        throw error
      }
      throw new LifecycleHold('unknown', error)
    }
    const answered: LifecycleAttempt = { ...record(sent, result), continuation: undefined }
    keep(answered)
    const phase = answered.stage ? STAGE_PHASE[answered.stage] : undefined
    if (phase) enter(phase)
    return answered
  }
  return { progress, state, enter, keep, durable, step }
}

/**
 * Runs (or continues) the launch until the Console app is bound to what it made. A stop that is not a failure (a lost
 * answer, a refused resend, Platform waiting or blocked, a cancel under way) rejects with a `CreateFailed` whose
 * `lifecycle` says which; `progress.lifecycle` is what to go on from.
 */
export async function submitLaunch(request: CreateRequest, resume: CreateProgress, deps: LaunchDeps): Promise<BusinessApp> {
  const appName = request.urlName
  const { progress, state, enter, keep, durable, step } = session(request.projectId, resume, deps)
  try {
    // An unread answer from the Console may have made something: only the readback may follow.
    if (progress.unconfirmed) throw new Error(text.unconfirmed.title)
    // Nothing is sent (not even a validation) where this attempt's progress cannot be kept for a reload.
    if (!durable()) throw new LifecycleHold('storage')
    let launch = launchOf(progress)
    if (launch?.cancelRequested || launch?.continuation?.action === 'cancel' || launch?.stage === 'cancelling') throw new LifecycleHold('cancelling')
    if (launch?.stage === 'cancelled') throw new LifecycleHold('cancelled')
    // A launch makes the app under the name it was planned with; another URL name would split it.
    if (launch && launch.appName !== appName) throw new Error(text.alreadyCreated(launch.appName))
    // A draft create that may have happened is never sent again, nor is a draft taken by its name: the user chooses.
    if (progress.draftUnknown) throw new LifecycleHold('draft')

    enter('draft')
    const creating = !progress.draft
    // Held before a new draft create is sent: a page that unloads mid-request comes back held, never sending another.
    // Only the draft answered, or the Console refusing it (a 4xx: none made), clears it.
    if (creating) {
      progress.draftUnknown = true
      keep(launch)
      if (!durable()) {
        progress.draftUnknown = undefined
        keep(launch)
        throw new LifecycleHold('storage')
      }
    }
    try {
      progress.draft = await ensureDraft(request, progress, deps.api)
    } catch (error) {
      const refusal = isConsoleError(error) && error.status >= 400 && error.status < 500
      if (!creating) throw error
      if (refusal) {
        progress.draftUnknown = undefined
        keep(launch)
        throw error
      }
      throw new LifecycleHold('draft', error)
    }
    progress.draftUnknown = undefined
    keep(launch)
    const draft = progress.draft

    let resend = true
    // Whether the stage in hand was answered during this attempt (not kept from an earlier one, or read after a reload).
    let answered = false
    if (!launch) {
      const destination = deps.destination
      if (!destination) throw new Error(text.destinationUnavailable)
      const plan = buildLaunchPlan(appName, deps.catalog, destination, deps.domain)
      enter('checking')
      const { fingerprint, conditions } = await validateLaunch(request.projectId, draft, plan, deps.lifecycle)
      // The plan binds the revision, but only the wizard knows which repository owner the user saw.
      if (conditions.repositoryNamespace !== destination.repositoryNamespace || conditions.destinationRevision !== destination.revision) {
        throw new Error(text.destination.mismatchTitle)
      }
      // Kept before the first send: a reload or a lost answer resends exactly this under this key.
      launch = { appName, plan, fingerprint, clientRequestId: crypto.randomUUID(), key: crypto.randomUUID(), sentAt: new Date().toISOString() }
      keep(launch)
      if (!durable()) {
        keep(undefined)
        throw new LifecycleHold('storage')
      }
      resend = false
    } else if (launch.stage !== 'ready') {
      // Re-entry checks today's rule without replacing the original plan, key or operation.
      await checkedDepartmentRequirement(request.projectId, draft, deps.lifecycle)
    }
    if (!launch.operationId) {
      const { plan, fingerprint, clientRequestId, key } = launch
      // Progress kept without its request cannot be resent exactly; nothing else is sent in its place, ever.
      if (!plan || !fingerprint || !clientRequestId || !key) throw new LifecycleHold('held')
      enter('application')
      let result: LifecycleResult
      try {
        result = await deps.lifecycle.execute(request.projectId, { plan, fingerprint, clientRequestId }, key)
      } catch (error) {
        // A refused first send was not applied: the next 作る validates and sends a new request. A refused resend
        // proves nothing about the first send (it may still succeed), so its request and key stay: the next 作る (once
        // the refusal's cause, such as a permission, is restored) resends exactly them, and nothing else is ever sent
        // in their place. Anything else (no answer, a 5xx, an unreadable answer) is resent the same way.
        // A 401 is no proof either way, and a 403 naming an operation says the submission may already have been taken
        // before a permission was revoked: neither proves it was not applied, so even a first send keeps its exact
        // request and key for re-entry. The named operation is never trusted to bind or resume anything.
        const mayHaveApplied = error instanceof ORPCError && (error.status === 401 || (error.status === 403 && platformErrorEnvelope(error)?.details?.operationId !== undefined))
        if (!resend && refused(error) && !mayHaveApplied) {
          keep(undefined)
          throw error
        }
        if (mayHaveApplied || (resend && refusedResend(error))) {
          keep({ ...launch, held: true })
          throw new LifecycleHold('held', error)
        }
        throw new LifecycleHold('unknown', error)
      }
      launch = { ...record(launch, result), held: undefined }
      keep(launch)
      answered = true
    }
    const operationId = launch.operationId!

    // The draft records its operation once; the same value again is accepted, another is refused by the Console.
    if (!launch.linked) {
      if (draft.lifecycleOperationId && draft.lifecycleOperationId !== operationId) throw new Error(text.launch.otherOperation)
      if (!draft.lifecycleOperationId) {
        try {
          progress.draft = await deps.api.updateApp(draft.id, { lifecycleOperationId: operationId })
        } catch (error) {
          if (refused(error)) throw error
          throw new LifecycleHold('unknown', error)
        }
      }
      launch = { ...launch, linked: true }
      keep(launch)
    }

    // Going on: each continuation re-enters the operation under this request. Platform still preparing (`pending`, or
    // no stage moved) pauses before the next; after `rounds` it stops and the user chooses to go on. A blocked
    // operation is re-entered only as this attempt's first step, i.e. by the user's own 「続きから作る」 on a stop shown
    // before; a blocked answer within this attempt stops it at once (never retried on its own). A stage creation
    // cannot go on from (cancelled, cancelling, or a retirement's) never resumes and never binds.
    const rounds = deps.rounds ?? LAUNCH_ROUNDS
    let previous: LifecycleStage | undefined
    for (let round = 0; launch.stage !== 'ready'; round++) {
      const stage = launch.stage
      if (stage === 'blocked' && answered) throw new LifecycleHold('blocked')
      if (stage === 'cancelled') throw new LifecycleHold('cancelled')
      if (stage === 'cancelling') throw new LifecycleHold('cancelling')
      if (stage === 'deleting' || stage === 'deleted') throw new Error('The lifecycle operation is not a creation')
      if (round >= rounds) throw new LifecycleHold('waiting')
      if (stage === 'pending' || stage === previous) await deps.pause?.()
      previous = stage
      launch = await step(launch, 'resume')
      answered = true
    }
    const { stackId, applicationId } = launch
    if (!stackId || !applicationId) throw new Error('A ready launch names its Application and stack')

    enter('bind')
    let bound = progress.draft ?? draft
    // A bind whose answer was lost may have happened: the draft is read back, never bound again blindly.
    if (bound.stackId === null && launch.bindSent) {
      bound = await deps.api.app(bound.id)
      progress.draft = bound
    }
    if (bound.stackId === null) {
      const unsent = launch
      launch = { ...launch, bindSent: true }
      keep(launch)
      if (!durable()) {
        keep(unsent)
        throw new LifecycleHold('storage')
      }
      try {
        bound = await deps.api.bindApp(bound.id, { stackId, appName, applicationId })
      } catch (error) {
        // The Console refused it (not applied); anything else may have been applied and is read back next time.
        if (isConsoleError(error) && !error.transient) throw error
        throw new LifecycleHold('unknown', error)
      }
      progress.draft = bound
      keep(launch)
    }
    // Only this draft, recording this operation, bound to exactly what it made is this launch's app; only then is the
    // chosen access queued (again on a recovered bind: the queue is idempotent).
    if (bound.id !== draft.id || bound.lifecycleOperationId !== operationId || bound.stackId !== stackId || bound.appName !== appName
      || bound.applicationId !== applicationId) {
      throw new Error(text.launch.boundElsewhere)
    }
    queueCreatedAppAccess(bound.id)
    return bound
  } catch (error) {
    return failed(error, progress, state.phase, deps.api)
  }
}

/**
 * 「作成を取り消す」: `/cancel` until Platform answers `cancelled` (each answered call re-enters with a new key; a lost answer
 * is resent under its own). Only then is the launch cleared here and the draft removed (it records this operation once,
 * so it cannot carry another; best effort). A cancel Platform cannot finish (`blocked`), one still under way after
 * `rounds`, or one whose answer was lost rejects with a `CreateFailed` and the progress to go on from.
 */
export async function cancelLaunch(projectId: string, resume: CreateProgress, deps: Pick<LaunchDeps, 'api' | 'lifecycle' | 'onPhase' | 'onProgress' | 'save' | 'pause' | 'rounds'>): Promise<CreateProgress> {
  const { progress, enter, keep, durable, step } = session(projectId, resume, deps)
  let launch = launchOf(progress)
  if (!launch?.operationId) return progress
  try {
    if (!durable()) throw new LifecycleHold('storage')
    launch = { ...launch, cancelRequested: true }
    keep(launch)
    enter('cancelling')
    const rounds = deps.rounds ?? LAUNCH_ROUNDS
    for (let round = 0; launch.stage !== 'cancelled'; round++) {
      if (round > 0 && launch.stage === 'blocked') throw new LifecycleHold('blocked')
      if (round >= rounds) throw new LifecycleHold('cancelling')
      if (round > 0) await deps.pause?.()
      launch = await step(launch, 'cancel')
    }
  } catch (error) {
    throw new CreateFailed(error, progress, false)
  }
  return finishCancelled(progress, deps.api)
}

/** Platform said the launch is cancelled: the draft that records it goes (best effort) and nothing of it is kept. */
export async function finishCancelled(progress: CreateProgress, api: Pick<CreateApi, 'removeApp'>): Promise<CreateProgress> {
  if (launchOf(progress)?.stage !== 'cancelled') return progress
  if (progress.draft) await api.removeApp(progress.draft.id).catch(() => undefined)
  return {}
}

/**
 * 「この下書きで続ける」 after a draft create without a readable answer: the user's own choice of one of their drafts (not
 * bound, not linked to another operation) is the draft the launch goes on with. Nothing is sent.
 */
export function chooseDraft(progress: CreateProgress, draft: BusinessApp): CreateProgress {
  if (!progress.draftUnknown || draft.stackId !== null || draft.lifecycleOperationId) return progress
  return { ...progress, draft, draftUnknown: undefined }
}

/** The caller's drafts a held launch can go on with: not bound, not linked to an operation; the newest first. */
export function choosableDrafts(apps: readonly BusinessApp[]): BusinessApp[] {
  return apps.filter((app) => app.stackId === null && !app.lifecycleOperationId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/**
 * The launch's latest state, read without advancing it (a reload, another device). Rejects when it cannot be read;
 * the kept state stays as it was.
 */
export async function readLaunch(projectId: string, progress: CreateProgress, lifecycle: Pick<LifecycleCalls, 'read'>): Promise<CreateProgress> {
  const launch = launchOf(progress)
  if (!launch?.operationId) return progress
  return { ...progress, lifecycle: record(launch, await lifecycle.read(projectId, launch.operationId)) }
}
