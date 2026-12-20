import { afterEach, beforeEach, expect, test } from 'bun:test'
import { draftOf } from '../../../api/testing/build-domain'
import type { BuildDraft } from '../../../model/contracts/build'
import { readBuildGroup, rememberBuildGroup } from '../session'
import { savePrivatePlan, type SavePlanDeps } from './save'
import { pendingSave, planWriteOutcome, PrivatePlanUnconfirmed } from './storage'

const at = '2026-12-21T00:00:00Z'
const owner = { subject: 'sub-alice', groupId: 'sales' }
const descriptors = ['localStorage', 'sessionStorage'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)

function memory() {
  const items = new Map<string, string>()
  return {
    get length() { return items.size },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    removeItem: (key: string) => { items.delete(key) },
    clear: () => items.clear(),
  }
}

beforeEach(() => {
  for (const [name] of descriptors) Object.defineProperty(globalThis, name, { configurable: true, value: memory() })
})
afterEach(() => {
  for (const [name, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})

const plan = (id: string, intent: string, extra: Record<string, unknown> = {}): BuildDraft => draftOf({
  id, projectId: 'commerce', title: intent, intent, specMarkdown: '', phase: 'specifying', planningOnly: true, ownerUserId: 'alice',
  ownerIdentity: { issuer: 'https://id.test', subject: owner.subject, login: 'alice' }, createdAt: at, updatedAt: at, ...extra,
})

function deps(existing: BuildDraft[], save: SavePlanDeps['api']['save']): SavePlanDeps {
  return { api: { save }, list: async () => ({ data: existing, unreadable: [] }) }
}

test('the same words in the same department open the plan saved before instead of a second one', async () => {
  const saved = plan('plan-1', '在庫を数えたい')
  rememberBuildGroup('commerce', owner.subject, saved.id, owner.groupId)
  const calls: unknown[] = []
  const opened = await savePrivatePlan('commerce', ' 在庫を数えたい ', owner, deps([saved, plan('plan-2', '在庫を数えたい', { planningOnly: undefined })], async (...args) => {
    calls.push(args)
    return saved
  }))
  expect(opened.id).toBe('plan-1')
  expect(calls).toEqual([])
})

test('an employee without a department saves the words alone: no department is recorded or required', async () => {
  const keys: string[] = []
  const save: SavePlanDeps['api']['save'] = async (_project, request, key) => {
    keys.push(key)
    return plan('plan-solo', request.intent)
  }
  const solo = { subject: owner.subject }
  expect((await savePrivatePlan('commerce', '在庫を数えたい', solo, deps([], save))).id).toBe('plan-solo')
  expect(keys).toHaveLength(1)
  expect(readBuildGroup('commerce', owner.subject, 'plan-solo')).toBeUndefined()
  // Pressing again with the same words opens that plan; one recorded in a department is not taken for it.
  const inSales = plan('plan-sales', '在庫を数えたい')
  rememberBuildGroup('commerce', owner.subject, inSales.id, 'sales')
  const reopened = await savePrivatePlan('commerce', '在庫を数えたい', solo, deps([inSales, plan('plan-solo', '在庫を数えたい')], save))
  expect(reopened.id).toBe('plan-solo')
  expect(keys).toHaveLength(1)
})

test('an answer that is not this owner’s private plan in this Project is never opened, and its key is kept', async () => {
  for (const [name, answer] of [
    ['no planning marker (a Platform that ignored planningOnly)', { planningOnly: undefined }],
    ['another Project', { projectId: 'elsewhere' }],
    ['another owner', { ownerIdentity: { issuer: 'https://id.test', subject: 'sub-bob', login: 'bob' } }],
  ] as const) {
    const keys: string[] = []
    const save: SavePlanDeps['api']['save'] = async (_project, request, key) => {
      keys.push(key)
      return plan(`plan-${name.length}`, request.intent, answer)
    }
    const failure = await savePrivatePlan('commerce', '在庫を数えたい', owner, deps([], save)).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PrivatePlanUnconfirmed)
    expect(planWriteOutcome(failure)).toBe('unconfirmed')
    // Nothing points the build page at it, and pressing again replays the same key rather than saving anew.
    expect(readBuildGroup('commerce', owner.subject, `plan-${name.length}`)).toBeUndefined()
    expect(pendingSave.read('commerce', owner.subject)?.key).toBe(keys[0]!)
    pendingSave.settle('commerce', owner.subject)
  }
})

test('a save whose answer was lost is resent under the same key; a confirmed one lets its key go', async () => {
  const keys: string[] = []
  const requests: unknown[] = []
  const save: SavePlanDeps['api']['save'] = async (_project, request, key) => {
    keys.push(key)
    requests.push(request)
    if (keys.length === 1) throw new TypeError('Failed to fetch')
    return plan(`plan-${keys.length}`, request.intent)
  }
  await expect(savePrivatePlan('commerce', '在庫を数えたい', owner, deps([], save))).rejects.toThrow('Failed to fetch')
  expect((await savePrivatePlan('commerce', '在庫を数えたい', owner, deps([], save))).id).toBe('plan-2')
  expect(requests[0]).toEqual({ title: '在庫を数えたい', intent: '在庫を数えたい' })
  expect(keys).toHaveLength(2)
  expect(keys[1]).toBe(keys[0]!)
  // After success the next save of other words is a new write.
  await savePrivatePlan('commerce', '棚卸しもしたい', owner, deps([], save))
  expect(keys[2]).not.toBe(keys[0]!)
})
