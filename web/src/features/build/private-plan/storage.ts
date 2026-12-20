// What this tab keeps for a private plan across a reload or a fresh sign-in: the owner's unsaved words, and the keys
// of writes whose answer was lost. Every entry names the project and the signed-in subject; a different person in
// this tab never sees another's entry, and entries of any other subject are removed on first use.
//
// An entry tab storage is unavailable for, or refuses, is held in memory for the life of this page instead: a lost
// answer is still resent under its kept key (never a second provider call from a retry of the same words), only a
// reload cannot recover it then.
import { ORPCError } from '@orpc/client'
import { isResponseContractError } from '../../../api/boundary'
import { isTransientError, platformErrorEnvelope } from '../../../api/platform-error'
import type { PlanBlocker } from '../../../model/build/private-plan'

const PREFIX = 'builder-console:private-plan:'

/** The tab storage this module needs (tests pass an in-memory one). */
export type PlanStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

function storage(): PlanStorage | undefined {
  try { return sessionStorage } catch { return undefined }
}

/** The entries each storage could not hold, for the life of this page (one more for no storage at all). */
const NO_STORAGE = {}
const memories = new WeakMap<object, Map<string, string>>()
function memory(store: PlanStorage | undefined): Map<string, string> {
  const scope = store ?? NO_STORAGE
  let entries = memories.get(scope)
  if (!entries) memories.set(scope, entries = new Map())
  return entries
}

function entryKey(kind: 'edit' | 'save' | 'consult', projectId: string, subject: string, draftId = '') {
  return `${PREFIX}${kind}:${JSON.stringify([projectId, subject, draftId])}`
}

function read<T>(key: string, valid: (value: unknown) => value is T, store = storage()): T | undefined {
  let raw: string | undefined
  try { raw = store?.getItem(key) ?? undefined } catch { raw = undefined }
  raw ??= memory(store).get(key)
  if (!raw) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (valid(value)) return value
  } catch { /* An unreadable entry is no entry. */ }
  write(key, undefined, store)
  return undefined
}

function write(key: string, value: unknown | undefined, store = storage()) {
  const kept = memory(store)
  kept.delete(key)
  try {
    if (value === undefined) store?.removeItem(key)
    else if (store) store.setItem(key, JSON.stringify(value))
    else kept.set(key, JSON.stringify(value))
  } catch {
    if (value === undefined) return
    kept.set(key, JSON.stringify(value))
    // A refused write must not leave an older entry behind for storage reads to prefer.
    try { store?.removeItem(key) } catch { /* Storage unavailable: memory only. */ }
  }
}

function otherOwner(key: string, projectId: string, subject: string): boolean {
  if (!key.startsWith(PREFIX)) return false
  const scope = key.slice(key.indexOf(':', PREFIX.length) + 1)
  let owner: unknown
  try { owner = JSON.parse(scope) } catch { owner = undefined }
  return !Array.isArray(owner) || owner[0] !== projectId || owner[1] !== subject
}

/** Removes every private-plan entry of any other project or subject (another person signed in to this tab). */
export function forgetOtherSubjects(projectId: string, subject: string, store = storage()) {
  const kept = memory(store)
  for (const key of [...kept.keys()]) if (otherOwner(key, projectId, subject)) kept.delete(key)
  if (!store) return
  try {
    const stale: string[] = []
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index)
      if (key && otherOwner(key, projectId, subject)) stale.push(key)
    }
    for (const key of stale) store.removeItem(key)
  } catch { /* Nothing to clean when storage is unavailable. */ }
}

/**
 * The owner's words not saved yet, with the stored words they were typed over: a save goes out only while the plan
 * still holds those words (and is then conditional on the version shown), so another tab's save is never overwritten
 * unseen.
 */
export interface UnsavedPlan { title: string; intent: string; baseTitle: string; baseIntent: string }
const isUnsaved = (value: unknown): value is UnsavedPlan => {
  const plan = value as UnsavedPlan | null
  return !!plan && [plan.title, plan.intent, plan.baseTitle, plan.baseIntent].every((field) => typeof field === 'string')
}
export const unsavedPlan = {
  read: (projectId: string, subject: string, draftId: string, store?: PlanStorage) => read(entryKey('edit', projectId, subject, draftId), isUnsaved, store),
  write: (projectId: string, subject: string, draftId: string, plan: UnsavedPlan | undefined, store?: PlanStorage) => write(entryKey('edit', projectId, subject, draftId), plan, store),
}

/** A write whose answer may have been lost: resending these exact words reuses the key, so Platform replays it. */
export interface PendingWrite { words: string; key: string; groupId?: string }
const isPending = (value: unknown): value is PendingWrite => {
  const pending = value as PendingWrite | null
  return !!pending && typeof pending.words === 'string' && typeof pending.key === 'string' && !!pending.key && (pending.groupId === undefined || typeof pending.groupId === 'string')
}

function pendingWrites(kind: 'save' | 'consult') {
  return {
    read: (projectId: string, subject: string, draftId?: string, store?: PlanStorage) => read(entryKey(kind, projectId, subject, draftId), isPending, store),
    /** The kept key for the same words (and group), else a new one kept before the write is sent. */
    begin(projectId: string, subject: string, words: string, scope: { draftId?: string; groupId?: string } = {}, store?: PlanStorage): PendingWrite {
      const kept = read(entryKey(kind, projectId, subject, scope.draftId), isPending, store)
      if (kept && kept.words === words && kept.groupId === scope.groupId) return kept
      const next: PendingWrite = { words, key: crypto.randomUUID(), ...(scope.groupId !== undefined ? { groupId: scope.groupId } : {}) }
      write(entryKey(kind, projectId, subject, scope.draftId), next, store)
      return next
    },
    settle: (projectId: string, subject: string, draftId?: string, store?: PlanStorage) => write(entryKey(kind, projectId, subject, draftId), undefined, store),
  }
}
export const pendingSave = pendingWrites('save')
export const pendingConsult = pendingWrites('consult')

/**
 * How Platform answered a plan write.
 * - `changed`: 412 for a version (or approved specification) that is no longer current; nothing was written.
 * - `refused`: 403/409, or a 412 for a prerequisite (a processing region, a policy or limit); nothing was written.
 * - `gone`: 404, the plan is deleted or not the caller's.
 * - `unconfirmed`: no answer, or one that could not be read; the write may have happened (read back, never resend
 *   under a new key).
 * - `failed`: another answer; nothing is known to be written.
 */
export type PlanWriteOutcome = 'changed' | 'refused' | 'gone' | 'unconfirmed' | 'failed'

/**
 * A save answered with a draft that is not this owner's private plan in this Project (for example a Platform that
 * ignored `planningOnly`): it is never opened, since the build page would send its words to AI. Its key is kept.
 */
export class PrivatePlanUnconfirmed extends Error {
  constructor() {
    super('The saved draft is not a private plan of this owner')
    this.name = 'PrivatePlanUnconfirmed'
  }
}

export function planWriteOutcome(error: unknown): PlanWriteOutcome {
  if (error instanceof PrivatePlanUnconfirmed || isResponseContractError(error) || isTransientError(error)) return 'unconfirmed'
  const envelope = platformErrorEnvelope(error)
  const status = envelope?.status ?? (error instanceof ORPCError ? error.status : undefined)
  // Platform also answers 412 for a prerequisite: only a version reason (platform-api `applicationDraftPrecondition`)
  // says the plan changed.
  if (status === 412) {
    const reason = envelope?.details?.reason
    return reason === 'DraftVersionChanged' || reason === 'DraftSpecChanged' ? 'changed' : 'refused'
  }
  if (status === 403 || status === 409) return 'refused'
  if (status === 404) return 'gone'
  return 'failed'
}

/** The prerequisite a refusal names (412 `region` or `policy`, the consultation limit included), when it names one. */
export function planRefusal(error: unknown): Extract<PlanBlocker, 'region' | 'policy'> | undefined {
  const envelope = platformErrorEnvelope(error)
  if (envelope?.status !== 412) return undefined
  const reason = envelope.details?.reason
  return reason === 'region' || reason === 'policy' ? reason : undefined
}
