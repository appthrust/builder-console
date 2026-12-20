import { expect, test } from 'bun:test'
import { ORPCError } from '@orpc/client'
import { forgetOtherSubjects, pendingConsult, pendingSave, planRefusal, planWriteOutcome, unsavedPlan } from './storage'

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    items,
    get length() { return items.size },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    removeItem: (key: string) => { items.delete(key) },
  }
}

test('unsaved words survive a fresh sign-in only for the same person; another person in the tab never sees them', () => {
  const store = memoryStorage()
  const words = { title: '在庫', intent: '在庫を数えたい（下書き）', baseTitle: '在庫', baseIntent: '在庫を数えたい' }
  unsavedPlan.write('commerce', 'sub-alice', 'plan-1', words, store)
  store.setItem('builder-console:build:unrelated', 'kept')
  expect(unsavedPlan.read('commerce', 'sub-bob', 'plan-1', store)).toBeUndefined()

  forgetOtherSubjects('commerce', 'sub-bob', store)
  expect(unsavedPlan.read('commerce', 'sub-alice', 'plan-1', store)).toBeUndefined()
  expect(store.getItem('builder-console:build:unrelated')).toBe('kept')

  unsavedPlan.write('commerce', 'sub-alice', 'plan-1', words, store)
  forgetOtherSubjects('commerce', 'sub-alice', store)
  expect(unsavedPlan.read('commerce', 'sub-alice', 'plan-1', store)).toEqual(words)
})

test('a lost answer is resent under the same key for the same words, and new words get a new key', () => {
  const store = memoryStorage()
  const first = pendingSave.begin('commerce', 'sub-alice', '在庫を数えたい', { groupId: 'sales' }, store)
  expect(pendingSave.begin('commerce', 'sub-alice', '在庫を数えたい', { groupId: 'sales' }, store).key).toBe(first.key)
  // Another department or other words is another save.
  expect(pendingSave.begin('commerce', 'sub-alice', '在庫を数えたい', { groupId: 'ops' }, store).key).not.toBe(first.key)
  const question = pendingConsult.begin('commerce', 'sub-alice', '誰が使う？', { draftId: 'plan-1' }, store)
  expect(pendingConsult.read('commerce', 'sub-alice', 'plan-1', store)?.key).toBe(question.key)
  expect(pendingConsult.read('commerce', 'sub-alice', 'plan-2', store)).toBeUndefined()
  pendingConsult.settle('commerce', 'sub-alice', 'plan-1', store)
  expect(pendingConsult.read('commerce', 'sub-alice', 'plan-1', store)).toBeUndefined()
})

test('when tab storage refuses or is unavailable, a lost answer is still resent under its kept key on this page', () => {
  const refusing = { ...memoryStorage(), setItem: () => { throw new DOMException('full', 'QuotaExceededError') } }
  const first = pendingConsult.begin('commerce', 'sub-alice', '誰が使う？', { draftId: 'plan-1' }, refusing)
  // The same words after an ambiguous answer: the same key, so Platform replays instead of asking the provider again.
  expect(pendingConsult.begin('commerce', 'sub-alice', '誰が使う？', { draftId: 'plan-1' }, refusing).key).toBe(first.key)
  expect(pendingConsult.read('commerce', 'sub-alice', 'plan-1', refusing)?.key).toBe(first.key)
  pendingConsult.settle('commerce', 'sub-alice', 'plan-1', refusing)
  expect(pendingConsult.read('commerce', 'sub-alice', 'plan-1', refusing)).toBeUndefined()

  // A refused write never leaves an older entry behind for a reload to resend under a stale key.
  const stale = memoryStorage()
  const old = pendingSave.begin('commerce', 'sub-alice', '在庫を数えたい', {}, stale)
  stale.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  const next = pendingSave.begin('commerce', 'sub-alice', '棚卸しもしたい', {}, stale)
  expect(next.key).not.toBe(old.key)
  expect(stale.items.size).toBe(0)
  expect(pendingSave.read('commerce', 'sub-alice', undefined, stale)?.key).toBe(next.key)

  // Another person in the tab never inherits the in-memory keys either.
  forgetOtherSubjects('commerce', 'sub-bob', refusing)
  pendingConsult.begin('commerce', 'sub-alice', '残る？', { draftId: 'plan-1' }, refusing)
  forgetOtherSubjects('commerce', 'sub-bob', refusing)
  expect(pendingConsult.read('commerce', 'sub-alice', 'plan-1', refusing)).toBeUndefined()
})

const refusal = (status: number, code: string, reason?: string) =>
  new ORPCError(code, { status, data: { body: { error: { code, message: code, ...(reason ? { details: { reason } } : {}) } } } })

test('only a version reason reads as a changed plan; a region, policy or limit refusal is a refusal that names its prerequisite', () => {
  expect(planWriteOutcome(refusal(412, 'failed_precondition', 'DraftVersionChanged'))).toBe('changed')
  expect(planWriteOutcome(refusal(412, 'failed_precondition', 'DraftSpecChanged'))).toBe('changed')
  for (const reason of ['region', 'policy'] as const) {
    expect(planWriteOutcome(refusal(412, 'failed_precondition', reason))).toBe('refused')
    expect(planRefusal(refusal(412, 'failed_precondition', reason))).toBe(reason)
  }
  // A precondition without a version reason never asks the owner to agree to a "changed" plan again.
  expect(planWriteOutcome(refusal(412, 'failed_precondition'))).toBe('refused')
  expect(planRefusal(refusal(412, 'failed_precondition'))).toBeUndefined()
  expect(planRefusal(refusal(403, 'forbidden', 'region'))).toBeUndefined()
})
