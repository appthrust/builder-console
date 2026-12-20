// A private plan (a new application's draft saved with `planningOnly`): which of its three operations the caller may
// try now, why not, and who acts next. Platform's `planning` status is advisory and opt-in; its absence (an older
// Platform, a failed or pending read) is never read as permission, and every write is rechecked by Platform.
import { isOneOf, jobState, type BuildDraft, type BuildTurn, type DraftCapabilities } from '../contracts/build'

export type PlanAction = 'save' | 'consult' | 'implement'
type Planning = NonNullable<DraftCapabilities['planning']>
/** Platform's reasons, plus `unknown`: the status could not be read (it never stands for "allowed"). */
export type PlanBlocker = Exclude<Planning[PlanAction], 'available'> | 'unknown'
export type PlanReadiness = Record<PlanAction, { ok: true } | { ok: false; blocker: PlanBlocker }>
/** Who can clear a blocker: the caller retrying, a Project administrator, the platform's operator, or the GitHub connection's administrator. */
export type PlanActor = 'you' | 'projectAdmin' | 'platformAdmin' | 'connectionAdmin'

const ACTIONS: readonly PlanAction[] = ['save', 'consult', 'implement']

export function planReadiness(capabilities: DraftCapabilities | undefined): PlanReadiness {
  const planning = capabilities?.planning
  const readiness = {} as PlanReadiness
  for (const action of ACTIONS) {
    const value = planning?.[action]
    readiness[action] = value === 'available' ? { ok: true } : { ok: false, blocker: value ?? 'unknown' }
  }
  return readiness
}

/**
 * The readiness of the capabilities read as it stands now. A failed re-read keeps its earlier answer in the cache;
 * that answer no longer counts, so every operation reads `unknown` until a read succeeds again.
 */
export function liveReadiness(read: { isSuccess: boolean; data?: DraftCapabilities }): PlanReadiness {
  return planReadiness(read.isSuccess ? read.data : undefined)
}

export function planActor(blocker: PlanBlocker): PlanActor {
  switch (blocker) {
    case 'permission':
    case 'policy': return 'projectAdmin'
    case 'environment':
    case 'region': return 'platformAdmin'
    case 'connection': return 'connectionAdmin'
    case 'unknown': return 'you'
  }
}

export function isPrivatePlan(draft: Pick<BuildDraft, 'planningOnly'> | undefined): boolean {
  return draft?.planningOnly === true
}

/** Only the verified owner acts on a private plan; a record without a verified owner is read-only for everyone. */
export function isPlanOwner(draft: Pick<BuildDraft, 'ownerIdentity'>, subject: string): boolean {
  return !!subject && draft.ownerIdentity?.subject === subject
}

/**
 * Where the build continues once the plan leaves private planning. Saving and consulting need no department; building
 * does. A department recorded with the plan stands only while the caller still belongs to it (`keptGroup` otherwise).
 * Without one recorded, the caller must belong to a department now (`noGroup` otherwise); none is recorded for the plan
 * here (`groupId: ''`): the build page continues as for any draft without a record.
 */
export type ImplementGroup = { ok: true; groupId: string } | { ok: false; reason: 'noGroup' | 'keptGroup' }

export function implementGroup(recorded: string | undefined, effectiveGroupIds: readonly string[], current: string | undefined): ImplementGroup {
  if (recorded) return effectiveGroupIds.includes(recorded) ? { ok: true, groupId: recorded } : { ok: false, reason: 'keptGroup' }
  return current ? { ok: true, groupId: '' } : { ok: false, reason: 'noGroup' }
}

/** The plan's consultation: only conversation turns (a private plan has no other kind). */
export function consultationTurns(draft: Pick<BuildDraft, 'conversationTurns'>): BuildTurn[] {
  return draft.conversationTurns.filter((turn) => isOneOf(turn.kind, 'conversation'))
}

/** A consultation answer is being written, or its state is unknown: no other write starts meanwhile. */
export function consultationBusy(draft: Pick<BuildDraft, 'conversationTurns'>): boolean {
  return draft.conversationTurns.some((turn) => jobState(turn) !== 'settled')
}

/**
 * The specification Platform derives from the words when a plan is saved, and keeps in step with every edit of the
 * words while nobody wrote a specification of their own (platform-api application_draft.go `applicationDraftInitialSpec`).
 */
export function derivedSpec(intent: string): string {
  return `# Application Draft\n\n## Initial Intent\n\n${intent.trim()}\n`
}

/** Everything of a plan the AI may receive besides its question: the name, the words, the specification and the architecture. */
export type PlanInputs = Pick<BuildDraft, 'title' | 'intent' | 'specMarkdown' | 'architectureMarkdown'>

export function planInputs(draft: PlanInputs): PlanInputs {
  return { title: draft.title, intent: draft.intent, specMarkdown: draft.specMarkdown, architectureMarkdown: draft.architectureMarkdown }
}

/**
 * The inputs written independently of the words (an API or another client may set them): shown at every consent,
 * since the AI receives them too. A specification Platform derived from the current words adds nothing and is
 * not repeated; an empty one is nothing at all.
 */
export function independentInputs(draft: Pick<BuildDraft, 'intent' | 'specMarkdown' | 'architectureMarkdown'>): { spec?: string; architecture?: string } {
  const spec = draft.specMarkdown.trim()
  const architecture = draft.architectureMarkdown.trim()
  return {
    ...(spec && spec !== derivedSpec(draft.intent).trim() ? { spec: draft.specMarkdown } : {}),
    ...(architecture ? { architecture: draft.architectureMarkdown } : {}),
  }
}

/** The very inputs the owner approved, nothing added, removed or reworded. */
export function sameInputs(a: PlanInputs, b: PlanInputs): boolean {
  return a.title === b.title && a.intent === b.intent && a.specMarkdown === b.specMarkdown && a.architectureMarkdown === b.architectureMarkdown
}

/**
 * The inputs a plan's consent can cover: its words and texts only. A plan carrying anything else a generation sends
 * (an attached source or workbook, an Excel analysis, a UI design; platform-api application_draft_generation.go
 * `applicationDraftPlanInputDraft`) is not approvable here (fail closed: none of it is shown at consent).
 */
export function approvableInputs(draft: PlanInputs & Pick<BuildDraft, 'source' | 'excelAnalysis' | 'uiDesign'>): PlanInputs | undefined {
  if (draft.source !== undefined || draft.excelAnalysis !== undefined || draft.uiDesign !== undefined) return undefined
  return planInputs(draft)
}

/**
 * A plan that left private planning and whose first plan ended without a plan, before any conversation: the build
 * session has nothing to continue from (its own retries follow a conversation turn), so its owner retries the plan
 * explicitly. Read from the draft alone, so it holds after a reload or in another tab.
 */
export function firstPlanStalled(draft: BuildDraft, fromPrivatePlan = false): boolean {
  const last = draft.creationPlanGenerations.at(-1)
  return !draft.planningOnly && draft.kind !== 'improvement' && draft.conversationTurns.length === 0
    && !draft.creationPlan && !draft.creationPlanUnreadable && draft.creationExecutions.length === 0 && !draft.createdApplicationStackId
    && (last === undefined ? fromPrivatePlan : isOneOf(last.status, 'failed'))
    && draft.creationPlanGenerations.every((generation) => jobState(generation) === 'settled' && !isOneOf(generation.status, 'succeeded'))
}
