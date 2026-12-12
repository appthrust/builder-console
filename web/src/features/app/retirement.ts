// Retiring an app that Platform created through its lifecycle (`app.applicationId`): the confirmed plan and the
// request that carries it outlive a reload, so the same Idempotency-Key and fingerprint are sent until Platform
// says the app is deleted. Pure parts only; the dialog and its mutations live in retire-dialog.tsx and mutations.ts.
import { ORPCError } from '@orpc/client'
import { isResponseContractError } from '../../api/boundary'
import type { LifecycleResult, RetirementPlan } from '../../api/lifecycle'
import { isTransientError, platformErrorEnvelope } from '../../api/platform-error'
import { retireText } from './retire-copy'

/** How the last retirement request ended without a readable result. */
export type RetireFailureKind = 'changed' | 'blocked' | 'denied' | 'unanswered' | 'failed'

/** Platform's retirement stages; `pending`/`deleting` = accepted and still clearing, `deleted` = done. */
export type RetireStage = 'pending' | 'deleting' | 'blocked' | 'deleted'

/**
 * One confirmed retirement: the plan the user typed the app's name for, and the key that sends it. Written before
 * the first request leaves, so a reload, a lost answer or a closed dialog resends exactly this request.
 */
export interface RetirementTicket {
  applicationId: string
  stackId: string
  key: string
  fingerprint: string
  remove: string[]
  retain: string[]
  /** The lifecycle operation, once a result was read. */
  operationId?: string
  /** The last stage Platform reported. */
  stage?: RetireStage
  /** The blockers Platform reported, in its words (shown through `blockerWords`). */
  blockers?: string[]
  /** How the last request ended when no result was read; cleared by the next result. */
  outcome?: RetireFailureKind
  /** A request went unanswered: it may have been accepted, so the plan is never discarded for a new one. */
  uncertain?: boolean
}

export interface TicketScope {
  /** The signed-in person (`me.person.subject`): another account never resends this person's confirmation. */
  subject: string
  projectId: string
  appId: string
  applicationId: string
}

const PREFIX = 'builder-console:retire:'
const ticketKey = (scope: TicketScope) => PREFIX + [scope.projectId, scope.appId, scope.subject].map(encodeURIComponent).join(':')
const STAGES: Record<RetireStage, true> = { pending: true, deleting: true, blocked: true, deleted: true }
const OUTCOMES: Record<RetireFailureKind, true> = { changed: true, blocked: true, denied: true, unanswered: true, failed: true }
const nonblank = (value: unknown): value is string => typeof value === 'string' && /\S/.test(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')

// localStorage, not sessionStorage: a retirement accepted in a tab that was closed is still finished from the next one.
const defaultStorage = (): Storage | undefined => (typeof localStorage === 'undefined' ? undefined : localStorage)

/** The stored ticket for this person's retirement of this app; undefined when absent, unreadable or for another Application. */
export function readTicket(scope: TicketScope, storage = defaultStorage()): RetirementTicket | undefined {
  try {
    const raw = storage?.getItem(ticketKey(scope))
    if (!raw) return undefined
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') return undefined
    const t = value as Record<string, unknown>
    if (t.applicationId !== scope.applicationId || !nonblank(t.stackId) || !nonblank(t.key) || !nonblank(t.fingerprint)) return undefined
    if (!strings(t.remove) || !strings(t.retain)) return undefined
    if (t.operationId !== undefined && !nonblank(t.operationId)) return undefined
    if (t.stage !== undefined && !(typeof t.stage === 'string' && Object.hasOwn(STAGES, t.stage))) return undefined
    if (t.blockers !== undefined && !strings(t.blockers)) return undefined
    if (t.outcome !== undefined && !(typeof t.outcome === 'string' && Object.hasOwn(OUTCOMES, t.outcome))) return undefined
    return {
      applicationId: scope.applicationId, stackId: t.stackId, key: t.key, fingerprint: t.fingerprint, remove: t.remove, retain: t.retain,
      ...(t.operationId ? { operationId: t.operationId } : {}),
      ...(t.stage ? { stage: t.stage as RetireStage } : {}),
      ...(t.blockers ? { blockers: t.blockers } : {}),
      ...(t.outcome ? { outcome: t.outcome as RetireFailureKind } : {}),
      ...(t.uncertain === true ? { uncertain: true } : {}),
    }
  } catch {
    return undefined
  }
}

/** Stores the ticket; false when it could not be stored (no storage, quota, privacy mode). */
export function writeTicket(scope: TicketScope, ticket: RetirementTicket, storage = defaultStorage()): boolean {
  if (!storage) return false
  try {
    storage.setItem(ticketKey(scope), JSON.stringify(ticket))
    return true
  } catch {
    return false
  }
}

export function forgetTicket(scope: TicketScope, storage = defaultStorage()): void {
  try { storage?.removeItem(ticketKey(scope)) } catch { /* Nothing stored to forget. */ }
}

/**
 * A lifecycle creation started (`lifecycleOperationId`) but not yet bound to its Application: neither retirement nor the
 * stack-by-stack delete applies. The creation is resumed or cancelled instead; nothing here deletes anything.
 */
export const awaitsLifecycleBind = (app: { lifecycleOperationId?: string; applicationId?: string }): boolean => !!app.lifecycleOperationId && !app.applicationId

/** Refuses deleting or discarding an app the lifecycle creates, before any request: its creation is resumed or cancelled. */
export class LifecycleCreationPendingError extends Error {
  constructor() {
    super(retireText.creating.body)
  }
}

/** A new confirmation of `plan`: a fresh key, so a changed plan is never sent under an earlier confirmation's key. */
export function confirmPlan(applicationId: string, stackId: string, plan: RetirementPlan, key: string = crypto.randomUUID()): RetirementTicket {
  return { applicationId, stackId, key, fingerprint: plan.fingerprint, remove: [...plan.remove], retain: [...plan.retain] }
}

/** Platform may have accepted this ticket's request; its plan is then never swapped for a new one. */
export const mayBeAccepted = (ticket: RetirementTicket): boolean => !!ticket.operationId || !!ticket.stage || !!ticket.uncertain

/** A result is for something else than this ticket's retirement: never trusted as its answer. */
export class RetirementMismatchError extends Error {
  constructor() {
    super('the lifecycle result does not belong to this retirement')
  }
}

/** The ticket after Platform's `result` for it; throws when the result is another operation's. */
export function applyResult(ticket: RetirementTicket, result: LifecycleResult): RetirementTicket {
  if (result.operation.type === 'applicationLifecycle.create' || result.applicationId !== ticket.applicationId || result.stackId !== ticket.stackId) {
    throw new RetirementMismatchError()
  }
  if (ticket.operationId && ticket.operationId !== result.operation.id) throw new RetirementMismatchError()
  const stage: RetireStage = result.stage === 'deleted' || result.stage === 'blocked' || result.stage === 'pending' ? result.stage : 'deleting'
  const { outcome: _outcome, uncertain: _uncertain, ...rest } = ticket
  return {
    ...rest,
    operationId: result.operation.id,
    stage,
    ...(result.retirement ? { remove: result.retirement.remove, retain: result.retirement.retain, blockers: result.retirement.blockers } : {}),
  }
}

/**
 * How a retirement request ended without a result:
 * - `unanswered`: nothing readable came back (a gateway 5xx, a network failure, a timeout, an unreadable 2xx);
 *   the request may have been accepted, and only the same request may follow;
 * - `denied`: 403, the caller may not retire the app (the creator and Project administrators may);
 * - `changed`: 409, the app no longer matches the confirmed plan;
 * - `blocked`: 412 `retirement_blocked`, the message names the first blocker;
 * - `failed`: any other answer (shown by ActionError, sign-in included).
 */
export function retireFailure(error: unknown): RetireFailureKind {
  if (isResponseContractError(error) || isTransientError(error)) return 'unanswered'
  const envelope = platformErrorEnvelope(error)
  const status = envelope?.status ?? (error instanceof ORPCError ? error.status : undefined)
  if (status === undefined) return 'failed'
  if (status >= 500) return 'unanswered'
  if (status === 403) return 'denied'
  if (status === 409) return 'changed'
  if (status === 412 && envelope?.details?.reason === 'retirement_blocked') return 'blocked'
  return 'failed'
}

/** The blocker a 412 `retirement_blocked` names (its message), or none. */
export function refusalBlocker(error: unknown): string | undefined {
  const envelope = platformErrorEnvelope(error)
  return envelope?.status === 412 && envelope.details?.reason === 'retirement_blocked' ? envelope.message : undefined
}

// platform-api internal/handler/lifecycle_retire*.go: the blockers a retirement plan can carry.
const BLOCKERS: Record<string, keyof typeof retireText.blockers> = {
  'Application ownership or composition is unverified; ask a Project administrator to resolve it.': 'ownership',
  'Another consumer uses this resource; ask its owner to disconnect it before retirement.': 'foreign',
  'Database protection, retention period or Project custody is unverified; ask a database administrator to resolve it.': 'storage',
  'Application resources changed; review a new retirement plan.': 'changed',
  'Another creation or retirement is in progress; finish it before retiring this Application.': 'busy',
  'A source build is active; retry after it has finished.': 'build',
  'The source provider has not confirmed this registration; ask the repository administrator to resolve it.': 'source',
}
const DELIVERY = ': ask the consumer owner to disconnect active delivery.'

/** Platform's blockers in the user's words, each once; an unknown one is said generically, never verbatim. */
export function blockerWords(blockers: readonly string[]): string[] {
  const words = retireText.blockers
  const said = blockers.map((blocker) => {
    const known = BLOCKERS[blocker]
    if (known) return words[known]
    if (blocker.endsWith(DELIVERY)) return blocker.startsWith('DevWorkspace:') ? words.workAreas : words.delivery
    return words.other
  })
  return [...new Set(said)]
}

/** A Go duration (`168h0m0s`) as days or hours; undefined when it is neither. */
function period(duration: string): string | undefined {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(duration)
  if (!match || !duration) return undefined
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
  if (seconds > 0 && seconds % 86_400 === 0) return retireText.items.days(seconds / 86_400)
  if (seconds > 0 && seconds % 3600 === 0) return retireText.items.hours(seconds / 3600)
  return undefined
}

type NamedKind = 'Application' | 'ApplicationStack' | 'ApplicationSourceRepository' | 'HTTPPublish' | 'Component' | 'ComponentConnection'
  | 'ComponentBackupPolicy' | 'ApplicationBranch' | 'BranchPlacementBinding' | 'ContainerRepository'
const NAMED: Record<NamedKind, true> = {
  Application: true, ApplicationStack: true, ApplicationSourceRepository: true, HTTPPublish: true, Component: true, ComponentConnection: true,
  ComponentBackupPolicy: true, ApplicationBranch: true, BranchPlacementBinding: true, ContainerRepository: true,
}

/** One plan entry (`Kind/name`, or one of Platform's descriptions) in the user's words; an unknown entry stays as Platform names it. */
export function planItem(entry: string): string {
  const items = retireText.items
  if (entry === 'Application authority bindings') return items.authority
  if (entry === 'Project domain and certificates') return items.domain
  if (entry.startsWith('External code for ')) return items.externalCode(entry.slice('External code for '.length))
  const database = /^Database\/([^:]+): Project retains for (\S+)$/.exec(entry)
  if (database) {
    const kept = period(database[2]!)
    if (kept) return items.database(database[1]!, kept)
  }
  const slash = entry.indexOf('/')
  const kind = entry.slice(0, slash)
  if (slash > 0 && slash < entry.length - 1 && Object.hasOwn(NAMED, kind)) return items[kind as NamedKind](entry.slice(slash + 1))
  return entry
}
