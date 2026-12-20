import { expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import type { DraftCapabilities } from '../contracts/build'
import { approvableInputs, derivedSpec, firstPlanStalled, implementGroup, independentInputs, isPlanOwner, liveReadiness, planActor, planReadiness, sameInputs } from './private-plan'
import { draftOf } from '../../api/testing/build-domain'

const base = { canCreate: false, canImprove: false, canProposeLegacy: false }

test('a missing planning status never reads as available, whatever the other creation answers say', () => {
  // An older Platform (or a read still pending or failed) sends no `planning`: nothing is offered as allowed.
  for (const capabilities of [undefined, { ...base, canCreate: true, canProposeLegacy: true }]) {
    const readiness = planReadiness(capabilities)
    expect(readiness).toEqual({ save: { ok: false, blocker: 'unknown' }, consult: { ok: false, blocker: 'unknown' }, implement: { ok: false, blocker: 'unknown' } })
  }
})

test('each operation keeps its own reason: saving stays possible while consulting waits for a region and building for a connection', () => {
  const readiness = planReadiness({ ...base, planning: { save: 'available', consult: 'region', implement: 'connection' } })
  expect(readiness.save).toEqual({ ok: true })
  expect(readiness.consult).toEqual({ ok: false, blocker: 'region' })
  expect(readiness.implement).toEqual({ ok: false, blocker: 'connection' })
})

test('a failed re-read disables every private write even though its earlier all-available answer stays cached', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const available: DraftCapabilities = { ...base, planning: { save: 'available', consult: 'available', implement: 'available' } }
  let fail = false
  const observer = new QueryObserver<DraftCapabilities>(client, {
    queryKey: ['draft-capabilities', 'commerce', undefined],
    queryFn: async () => { if (fail) throw new Error('503'); return available },
  })
  const unsubscribe = observer.subscribe(() => {})
  try {
    await observer.refetch()
    expect(liveReadiness(observer.getCurrentResult()).implement).toEqual({ ok: true })
    fail = true
    await observer.refetch()
    const result = observer.getCurrentResult()
    // React Query keeps the last answer on a failed refresh; it must not keep any write open.
    expect(result.data).toEqual(available)
    expect(liveReadiness(result)).toEqual({ save: { ok: false, blocker: 'unknown' }, consult: { ok: false, blocker: 'unknown' }, implement: { ok: false, blocker: 'unknown' } })
  } finally {
    unsubscribe()
    client.clear()
  }
})

test('the next actor separates the caller’s own permission from operator and connection prerequisites', () => {
  expect(planActor('permission')).toBe('projectAdmin')
  expect(planActor('policy')).toBe('projectAdmin')
  expect(planActor('region')).toBe('platformAdmin')
  expect(planActor('environment')).toBe('platformAdmin')
  expect(planActor('connection')).toBe('connectionAdmin')
  expect(planActor('unknown')).toBe('you')
})

test('building needs a department the caller belongs to now, and never chooses one for a plan saved without one', () => {
  // Saved without a department: building waits for a membership, and records none for the plan (the build page
  // continues as for any draft without a record).
  expect(implementGroup(undefined, [], undefined)).toEqual({ ok: false, reason: 'noGroup' })
  expect(implementGroup(undefined, ['sales'], 'sales')).toEqual({ ok: true, groupId: '' })
  // Saved in a department: only while the caller still belongs to it, whatever other department is current.
  expect(implementGroup('sales', ['sales', 'ops'], 'ops')).toEqual({ ok: true, groupId: 'sales' })
  expect(implementGroup('sales', ['ops'], 'ops')).toEqual({ ok: false, reason: 'keptGroup' })
})

test('only the verified owner acts on a private plan; a record without a verified owner belongs to nobody here', () => {
  const owned = { ownerIdentity: { issuer: 'https://id.test', subject: 'sub-alice', login: 'alice' } }
  expect(isPlanOwner(owned, 'sub-alice')).toBe(true)
  expect(isPlanOwner(owned, 'sub-bob')).toBe(false)
  expect(isPlanOwner({}, 'sub-alice')).toBe(false)
  expect(isPlanOwner({ ownerIdentity: { issuer: 'x', subject: '', login: 'x' } }, '')).toBe(false)
})

test('every input written apart from the words is shown at consent; a specification derived from the current words is not repeated', () => {
  const intent = '在庫を数えたい'
  expect(independentInputs({ intent, specMarkdown: derivedSpec(intent), architectureMarkdown: '' })).toEqual({})
  // Platform trims a specification it is given; the same derived text is still nothing new.
  expect(independentInputs({ intent, specMarkdown: derivedSpec(intent).trim(), architectureMarkdown: '  ' })).toEqual({})
  expect(independentInputs({ intent, specMarkdown: '', architectureMarkdown: '' })).toEqual({})
  // The words were edited but the specification still holds the old ones: it is sent, so it is shown.
  const stale = derivedSpec('在庫と顧客の住所を数えたい')
  expect(independentInputs({ intent, specMarkdown: stale, architectureMarkdown: '' })).toEqual({ spec: stale })
  expect(independentInputs({ intent, specMarkdown: derivedSpec(intent), architectureMarkdown: '# 構成\nDB は 1 つ' })).toEqual({ architecture: '# 構成\nDB は 1 つ' })
})

test('the plan read back is the approved one only when every input the AI receives is unchanged', () => {
  const approved = { title: '在庫', intent: '在庫を数えたい', specMarkdown: derivedSpec('在庫を数えたい'), architectureMarkdown: '' }
  expect(sameInputs(approved, { ...approved })).toBe(true)
  for (const change of [{ title: '棚卸し' }, { intent: '在庫を数えたい。' }, { specMarkdown: '# 別の仕様' }, { architectureMarkdown: 'x' }]) {
    expect(sameInputs(approved, { ...approved, ...change })).toBe(false)
  }
})

test('a plan carrying an attached source, Excel analysis or UI design has no approvable inputs (fail closed)', () => {
  const texts = { title: '在庫', intent: '在庫を数えたい', specMarkdown: derivedSpec('在庫を数えたい'), architectureMarkdown: '' }
  expect(approvableInputs(texts)).toEqual(texts)
  for (const attached of [{ source: {} }, { excelAnalysis: {} }, { uiDesign: {} }]) {
    expect(approvableInputs({ ...texts, ...attached } as never)).toBeUndefined()
  }
})

test('only a first plan that ended without a plan and before any conversation is stalled', () => {
  const at = '2026-12-21T00:00:00Z'
  const failed = { id: 'gen-1', status: 'failed', startedAt: at, devWorkspaceId: 'ws' }
  const base = { id: 'plan-1', projectId: 'commerce', title: '在庫', intent: '在庫を数えたい', specMarkdown: '', phase: 'specifying', ownerUserId: 'alice', createdAt: at, updatedAt: at }
  expect(firstPlanStalled(draftOf({ ...base, creationPlanGenerations: [failed] }))).toBe(true)
  // Still private, still running, once succeeded, after a conversation, or never started: the session (or the private page) owns it.
  expect(firstPlanStalled(draftOf({ ...base, planningOnly: true, creationPlanGenerations: [failed] }))).toBe(false)
  expect(firstPlanStalled(draftOf({ ...base, creationPlanGenerations: [failed, { ...failed, id: 'gen-2', status: 'running' }] }))).toBe(false)
  expect(firstPlanStalled(draftOf({ ...base, creationPlanGenerations: [{ ...failed, status: 'succeeded' }, { ...failed, id: 'gen-2' }] }))).toBe(false)
  expect(firstPlanStalled(draftOf({ ...base, creationPlanGenerations: [failed], conversationTurns: [{ id: 't', kind: 'conversation', status: 'succeeded', startedAt: at, userMessage: 'q' }] }))).toBe(false)
  expect(firstPlanStalled(draftOf({ ...base, creationPlanGenerations: [] }))).toBe(false)
})
