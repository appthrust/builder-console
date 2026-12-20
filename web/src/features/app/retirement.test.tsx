// Retiring a lifecycle-created app: the confirmed request survives reloads and lost answers unchanged, only a POST
// moves Platform on, and the console record goes only once Platform says the app is deleted.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ORPCError } from '@orpc/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { preserveLanguage } from '../../../test/language'
import { ResponseContractError } from '../../api/boundary'
import { lifecycleResult } from '../../api/contracts/platform/lifecycle-router'
import { lifecycleApi, type LifecycleResult, type RetirementPlan, type RetirementRequest } from '../../api/lifecycle'
import { meQuery } from '../../api/queries/console'
import type { BusinessApp } from '../../model/contracts/console'
import { setLanguage } from '../../shell/language'
import type { AppView } from '../../model/app'
import { useAppRetirement, useDiscardDraft, type AppRetirement, type AppRetirementDeps } from './mutations'
import { retireText } from './retire-copy'
import { RetireAppDialog } from './retire-dialog'
import {
  applyResult, blockerLines, blockerWords, confirmPlan, databaseProof, databaseReason, LifecycleCreationPendingError, mayBeAccepted, planItem, readTicket, retirable, retireFailure,
  snapshotsFirst, writeTicket, RetirementBlockedError, RetirementMismatchError, type RetirementDatabase, type TicketScope,
} from './retirement'

const plan: RetirementPlan = {
  fingerprint: 'a'.repeat(64),
  remove: ['Application/inventory', 'ApplicationStack/inventory', 'Application authority bindings'],
  retain: ['Database/inventory-db: Project retains for 168h0m0s', 'External code for inventory-src', 'Project domain and certificates'],
  blockers: [],
}
// Platform's verified Neon retention: kept by the Project for 7 days, never restorable into another database.
const neon: RetirementDatabase = {
  componentId: 'inventory-db', protection: 'retainedTenant', custodian: 'project', retentionSeconds: 604_800, restore: 'unavailable', costEstimate: 'unknown',
  reason: 'recoveryUnsupported',
}
const unverified: RetirementDatabase = { componentId: 'inventory-db', protection: 'unverified', custodian: 'unknown', restore: 'unavailable', costEstimate: 'unknown', reason: 'backupPolicyPresent' }
const neonPlan: RetirementPlan = { ...plan, databases: [neon] }
// Malformed on purpose: an unverified database but no blocker naming it.
const unverifiedPlan: RetirementPlan = { ...plan, fingerprint: 'c'.repeat(64), databases: [unverified] }
// The approved final snapshot: kept by the platform for 30 days, a restore procedure, and a whole-plan estimate of zero.
const snapshot: RetirementDatabase = {
  componentId: 'inventory-db', protection: 'finalSnapshot', custodian: 'platform', retentionSeconds: 2_592_000, restore: 'available', costEstimate: 'estimated',
  estimatedMonthlyCents: 0,
}
const snapshotPlan: RetirementPlan = { ...plan, fingerprint: 'd'.repeat(64), databases: [snapshot] }
const app = { id: 'a-inventory', applicationId: 'inventory', stackId: 'inventory', displayName: '在庫管理', group: { id: 'g', path: 'sales', name: '営業' } } as unknown as BusinessApp
const scope: TicketScope = { subject: 'sub-yamada', projectId: 'commerce', appId: app.id, applicationId: 'inventory' }

const stateOf = { pending: 'pending', deleting: 'running', blocked: 'failed', deleted: 'succeeded' } as const
function result(stage: keyof typeof stateOf, id = 'op-1', overrides: Partial<LifecycleResult> = {}): LifecycleResult {
  return {
    operation: {
      id, type: 'applicationLifecycle.retire', state: stateOf[stage], writeChannel: 'W', createdAt: '2026-12-13T00:00:00Z', updatedAt: '2026-12-13T00:00:00Z',
      resource: { kind: 'ApplicationLifecycleExecution', id, projectId: 'commerce', applicationId: 'inventory' },
      links: { self: `/api/v1/projects/commerce/application-lifecycle/executions/${id}` },
    },
    stage, applicationId: 'inventory', stackId: 'inventory', retirement: plan, ...overrides,
  } as unknown as LifecycleResult
}
/** Platform's answer for a retirement it called off before committing and compensated (lifecycle_retire_execution.go). */
function aborted(id = 'op-1'): LifecycleResult {
  const stopped = result('blocked', id)
  return { ...stopped, operation: { ...stopped.operation, reason: 'retirement_aborted' } }
}
const platform = (status: number, code: string, message = 'refused', details?: Record<string, unknown>) =>
  new ORPCError('UNKNOWN', { status, data: { body: { error: { code, message, ...(details ? { details } : {}) } } } })

let restoreLanguage: () => void
const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
beforeEach(() => {
  restoreLanguage = preserveLanguage()
  setLanguage('ja')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  localStorage.clear()
})
afterEach(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
  restoreLanguage()
})

describe('retirement answers', () => {
  test('a request whose answer was lost may have been accepted; refusals are told apart', () => {
    const unreadable = new ResponseContractError({ source: 'platform', operationId: 'platformApiRetireApplication', method: 'POST', routeTemplate: '/x', issues: [{ path: '/', code: 'missing' }] })
    expect(retireFailure(unreadable)).toBe('unanswered')
    expect(retireFailure(new ORPCError('UNKNOWN', { status: 502, data: { body: 'upstream connect error' } }))).toBe('unanswered')
    expect(retireFailure(platform(503, 'unavailable'))).toBe('unanswered')
    expect(retireFailure(new TypeError('Failed to fetch'))).toBe('unanswered')
    expect(retireFailure(platform(403, 'forbidden'))).toBe('denied')
    expect(retireFailure(platform(409, 'conflict'))).toBe('changed')
    expect(retireFailure(platform(412, 'failed_precondition', 'x', { reason: 'retirement_blocked' }))).toBe('blocked')
    expect(retireFailure(platform(412, 'failed_precondition', 'x', { reason: 'other' }))).toBe('failed')
    expect(retireFailure(platform(400, 'invalid_argument'))).toBe('failed')
    // Refused before sending (an invalid request): nothing left, so never "maybe accepted".
    expect(retireFailure(new TypeError('Invalid application lifecycle request'))).toBe('failed')
  })

  test.each(['ja', 'en'] as const)('blockers and plan entries are said in the user\'s words, never Platform\'s sentence, in %s', (language) => {
    setLanguage(language)
    const words = retireText.blockers
    const foreign = 'Another consumer uses this resource; ask its owner to disconnect it before retirement.'
    expect(blockerWords([foreign, foreign, 'DevWorkspace: ask the consumer owner to disconnect active delivery.', 'Something new.']))
      .toEqual([words.foreign, words.workAreas, words.other])
    for (const line of blockerWords(['Something new.', foreign])) expect(line).not.toMatch(/Something new|consumer/)
    expect(planItem('Database/inventory-db: Project retains for 168h0m0s')).toBe(retireText.items.database('inventory-db', retireText.items.days(7)))
    expect(planItem('Database/inventory-db: Project retains for 36h0m0s')).toBe(retireText.items.database('inventory-db', retireText.items.hours(36)))
    expect(planItem('Database/inventory-db: final snapshot required, retained for 30 days')).toBe(retireText.items.snapshot('inventory-db', retireText.items.days(30)))
    expect(planItem('Database/inventory-db: final snapshot required, retained for 30 days')).not.toContain('final snapshot required, retained for')
    expect(planItem('ApplicationStack/inventory')).toBe(retireText.items.ApplicationStack('inventory'))
    expect(planItem('External code for inventory-src')).toBe(retireText.items.externalCode('inventory-src'))
    expect(planItem('Application authority bindings')).toBe(retireText.items.authority)
    // An entry this console does not know stays exactly as Platform named it: never hidden from what is deleted.
    expect(planItem('Gadget/inventory')).toBe('Gadget/inventory')
    expect(planItem('Database/x: Project retains for 90m0s')).toBe('Database/x: Project retains for 90m0s')
  })

  test.each(['ja', 'en'] as const)('only the verified retention is confirmable; anything else stops the plan with the database reason, in %s', (language) => {
    setLanguage(language)
    expect(retirable(neonPlan)).toBe(true)
    expect(retirable(plan)).toBe(true)
    expect(blockerLines(neonPlan)).toEqual([])
    // The reason only explains: the verified shape without one is still kept, and still not restorable.
    const { reason: _reason, ...unexplained } = neon
    expect(retirable({ ...plan, databases: [unexplained] })).toBe(true)
    expect(databaseReason(unexplained)).toBe('recoveryUnsupported')
    expect(confirmPlan('inventory', 'inventory', { ...plan, databases: [unexplained] }, 'key-1').databases).toEqual([unexplained])
    const unproven: RetirementDatabase[] = [
      unverified, { ...neon, custodian: 'unknown' }, { ...neon, retentionSeconds: undefined }, { ...neon, restore: 'available' },
      { ...neon, protection: 'finalSnapshot' }, { ...neon, reason: 'backupPolicyPresent' }, { ...neon, reason: 'protectionUnverified' },
    ]
    for (const database of unproven) {
      const stopped = { ...plan, databases: [neon, database] }
      expect(retirable(stopped)).toBe(false)
      expect(blockerLines(stopped)).toEqual([retireText.blockers.storage])
      expect(() => confirmPlan('inventory', 'inventory', stopped)).toThrow(RetirementBlockedError)
    }
    // Platform's blockers stay authoritative: a proven database never lifts one.
    expect(retirable({ ...neonPlan, blockers: ['A source build is active; retry after it has finished.'] })).toBe(false)
    expect(() => confirmPlan('inventory', 'inventory', { ...neonPlan, blockers: ['x'] })).toThrow(RetirementBlockedError)
  })

  test.each(['ja', 'en'] as const)('a final snapshot is confirmable only with its custodian, restore procedure, finite retention and a whole estimate, in %s', (language) => {
    setLanguage(language)
    for (const approved of [snapshot, { ...snapshot, custodian: 'tenant' as const, estimatedMonthlyCents: 1234 }]) {
      expect(databaseProof(approved)).toBe('snapshot')
      expect(databaseReason(approved)).toBe('snapshotFirst')
      expect(retirable({ ...plan, databases: [neon, approved] })).toBe(true)
      expect(snapshotsFirst([neon, approved])).toBe(true)
    }
    expect(snapshotsFirst([neon])).toBe(false)
    expect(retireText.databases.cost.estimated(0)).toContain('$0.00')
    expect(retireText.databases.cost.estimated(1234)).toContain('$12.34')
    // Without a usable whole estimate the snapshot says exactly that; zero is an estimate, a missing one is not.
    for (const estimatedMonthlyCents of [undefined, -1, 1.5, 2 ** 53]) {
      const missing = { ...snapshot, estimatedMonthlyCents }
      expect(databaseProof(missing)).toBe('unproven')
      expect(databaseReason(missing)).toBe('costMissing')
    }
    const unproven: RetirementDatabase[] = [
      { ...snapshot, custodian: 'project' }, { ...snapshot, custodian: 'unknown' }, { ...snapshot, restore: 'unavailable' },
      { ...snapshot, retentionSeconds: undefined }, { ...snapshot, costEstimate: 'unknown' }, { ...snapshot, costEstimate: 'included' },
      { ...snapshot, estimatedMonthlyCents: undefined }, { ...snapshot, reason: 'recoveryUnsupported' }, { ...snapshot, reason: 'backupPolicyPresent' },
    ]
    for (const database of unproven) {
      const stopped = { ...plan, databases: [neon, database] }
      expect(retirable(stopped)).toBe(false)
      expect(snapshotsFirst(stopped.databases)).toBe(false)
      // A snapshot proven but for its estimate is said as the missing estimate, never as an unverified period.
      expect(blockerLines(stopped)).toEqual([databaseReason(database) === 'costMissing' ? retireText.blockers.estimate : retireText.blockers.storage])
      expect(() => confirmPlan('inventory', 'inventory', stopped)).toThrow(RetirementBlockedError)
    }
    expect(retirable({ ...snapshotPlan, blockers: ['x'] })).toBe(false)
  })

  test('a stored ticket keeps its key when its database details do not fit the schema; a ticket from before them still reads', () => {
    const ticket = confirmPlan('inventory', 'inventory', neonPlan, 'key-1')
    expect(ticket.databases).toEqual([neon])
    writeTicket(scope, ticket)
    expect(readTicket(scope)).toEqual(ticket)
    const stored = localStorage.key(0)!
    for (const databases of [[{ ...neon, protection: 'restorable' }], [{ ...neon, secretRef: 'neon-tenant-7f' }], 'inventory-db']) {
      localStorage.setItem(stored, JSON.stringify({ ...ticket, databases }))
      expect(readTicket(scope)).toEqual(confirmPlan('inventory', 'inventory', plan, 'key-1'))
    }
    const { databases: _databases, ...legacy } = ticket
    localStorage.setItem(stored, JSON.stringify(legacy))
    expect(readTicket(scope)).toEqual(legacy)
  })

  test('a stored ticket is read back only for the same person, app and Application', () => {
    const ticket = confirmPlan('inventory', 'inventory', plan, 'key-1')
    writeTicket(scope, ticket)
    expect(readTicket(scope)).toEqual(ticket)
    expect(readTicket({ ...scope, subject: 'sub-kobayashi' })).toBeUndefined()
    expect(readTicket({ ...scope, applicationId: 'other' })).toBeUndefined()
    localStorage.setItem(localStorage.key(0)!, JSON.stringify({ ...ticket, key: ' ' }))
    expect(readTicket(scope)).toBeUndefined()
  })

  test('only this retirement\'s result is applied; a result clears the last failure', () => {
    const ticket = { ...confirmPlan('inventory', 'inventory', plan, 'key-1'), outcome: 'unanswered' as const, uncertain: true }
    expect(applyResult(ticket, result('deleting'))).toEqual({ ...confirmPlan('inventory', 'inventory', plan, 'key-1'), operationId: 'op-1', stage: 'deleting', blockers: [] })
    expect(() => applyResult(ticket, result('deleting', 'op-1', { applicationId: 'other' }))).toThrow(RetirementMismatchError)
    expect(() => applyResult(ticket, result('deleting', 'op-1', { stackId: 'other' }))).toThrow(RetirementMismatchError)
    expect(() => applyResult({ ...ticket, operationId: 'op-1' }, result('deleted', 'op-2'))).toThrow(RetirementMismatchError)
    expect(() => applyResult(ticket, result('deleted', 'op-1', { retirement: snapshotPlan }))).toThrow(RetirementMismatchError)
    const created = result('deleting')
    expect(() => applyResult(ticket, { ...created, operation: { ...created.operation, type: 'applicationLifecycle.create' } })).toThrow(RetirementMismatchError)
  })

  test('only Platform\'s compensated stop spends the key; any other blocked answer keeps the same request', () => {
    const wire = (reason: string) => {
      const stopped = result('blocked')
      return { ...stopped, operation: { ...stopped.operation, reason } }
    }
    expect(lifecycleResult.parse(wire('retirement_aborted')).operation.reason).toBe('retirement_aborted')
    expect(lifecycleResult.parse(wire('retirement_superseded')).operation.reason).toBeUndefined()

    const ticket = { ...confirmPlan('inventory', 'inventory', plan, 'key-1'), outcome: 'unanswered' as const, uncertain: true }
    const stopped = applyResult(ticket, aborted())
    expect(stopped).toMatchObject({ key: 'key-1', operationId: 'op-1', stage: 'blocked', aborted: true })
    expect(mayBeAccepted(stopped)).toBe(false)
    const blocked = applyResult(ticket, result('blocked'))
    expect(blocked.aborted).toBeUndefined()
    expect(mayBeAccepted(blocked)).toBe(true)
    const detached = aborted()
    expect(() => applyResult(ticket, { ...detached, operation: { ...detached.operation, type: 'applicationLifecycle.detach' } })).toThrow(RetirementMismatchError)
    expect(applyResult(stopped, result('blocked')).aborted).toBeUndefined()

    // A reload keeps the stop; a flag Platform never reported is ignored and the same request stays.
    writeTicket(scope, stopped)
    expect(readTicket(scope)).toEqual(stopped)
    const contradictory = [
      { ...confirmPlan('inventory', 'inventory', plan, 'key-2'), outcome: 'unanswered' as const, uncertain: true, aborted: true as const },
      { ...stopped, key: 'key-2', uncertain: true },
      { ...stopped, key: 'key-2', outcome: 'failed' as const },
    ]
    for (const stored of contradictory) {
      writeTicket(scope, stored)
      const kept = readTicket(scope)!
      expect(kept.key).toBe('key-2')
      expect(kept.aborted).toBeUndefined()
      expect(mayBeAccepted(kept)).toBe(true)
    }
  })
})

// React Query notifies subscribers asynchronously; wait for the observable state.
async function waitForResult<T>(what: string, ready: () => T | null | undefined | false, errors?: readonly unknown[]): Promise<T> {
  const deadline = Date.now() + 2_000
  for (;;) {
    if (errors?.length) throw errors[0]
    const found = ready()
    if (found) return found
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await act(() => Bun.sleep(10))
  }
}

describe('useAppRetirement', () => {
  let root: Root | undefined
  let container: HTMLElement | undefined
  afterEach(async () => {
    await act(async () => root?.unmount())
    container?.remove()
    root = undefined
  })

  async function mount(deps: AppRetirementDeps): Promise<() => AppRetirement> {
    if (root) await act(async () => root!.unmount())
    container ??= document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ['/'] }) })
    let current: AppRetirement | undefined
    function Probe() {
      current = useAppRetirement('commerce', app, 'sub-yamada', deps)
      return null
    }
    await act(async () => root!.render(<QueryClientProvider client={client}><RouterContextProvider router={router}><Probe /></RouterContextProvider></QueryClientProvider>))
    return () => current!
  }
  const settle = async () => {
    for (let tick = 0; tick < 5; tick++) await act(async () => { await Bun.sleep(0) })
  }

  function fakes(answers: Array<LifecycleResult | Error>, reads: Array<LifecycleResult | Error> = []) {
    const sent: Array<{ app: string; request: RetirementRequest; key: string }> = []
    const removed: string[] = []
    const observed: string[] = []
    const deps: AppRetirementDeps = {
      lifecycle: {
        retire: async (_projectId, target, request, key) => {
          sent.push({ app: target, request, key })
          const answer = answers.shift()
          if (!answer || answer instanceof Error) throw answer ?? new Error('no answer')
          return answer
        },
        read: async (projectId, id) => {
          observed.push(`${projectId}/${id}`)
          const answer = reads.shift()
          if (!answer || answer instanceof Error) throw answer ?? new Error('unexpected observation')
          return answer
        },
      },
      removeRetiredApp: async ({ appId, retirementOperationId }) => { removed.push(`${appId}?retirementOperationId=${retirementOperationId}`) },
    }
    return { deps, sent, removed, observed }
  }

  test('a lost answer and a reload resend the exact request; reading back never advances; the record goes only once deleted', async () => {
    const platformSide = fakes([new ORPCError('UNKNOWN', { status: 502 }), result('deleting'), result('deleted')], [result('deleting'), result('deleted')])
    let retirement = await mount(platformSide.deps)
    await act(async () => retirement().confirm(plan, 'inventory'))
    await settle()
    expect(retirement().ticket).toMatchObject({ outcome: 'unanswered', uncertain: true })
    const first = platformSide.sent[0]!
    expect(first).toMatchObject({ app: 'inventory', request: { stackId: 'inventory', fingerprint: plan.fingerprint } })

    // Reload: the stored ticket comes back; a plan may have been accepted, so it is never swapped for a new one.
    retirement = await mount(platformSide.deps)
    expect(retirement().ticket?.key).toBe(first.key)
    await act(async () => retirement().review())
    expect(retirement().ticket?.key).toBe(first.key)

    await act(async () => retirement().advance())
    await settle()
    expect(platformSide.sent[1]).toEqual(first)
    expect(retirement().ticket).toMatchObject({ operationId: 'op-1', stage: 'deleting' })
    expect(retirement().ticket?.outcome).toBeUndefined()
    expect(platformSide.removed).toEqual([])

    // Observation only: no POST, nothing removed while Platform is still deleting.
    await act(async () => retirement().observe())
    await settle()
    expect(platformSide.observed).toEqual(['commerce/op-1'])
    expect(platformSide.sent).toHaveLength(2)
    expect(platformSide.removed).toEqual([])

    // A read that sees the app deleted confirms it: the console record goes citing that retirement, and what was kept stays shown.
    await act(async () => retirement().observe())
    await settle()
    expect(platformSide.sent).toHaveLength(2)
    expect(platformSide.removed).toEqual([`${app.id}?retirementOperationId=op-1`])
    expect(retirement().ticket).toBeUndefined()
    expect(retirement().finished?.retain).toEqual(plan.retain)
    expect(readTicket(scope)).toBeUndefined()
  })

  test.each([403, 502])('after an accepted retirement, a %i advance reads just that receipt and finishes without another POST', async (status) => {
    const platformSide = fakes([result('deleting'), platform(status, status === 403 ? 'forbidden' : 'unavailable')], [result('deleted')])
    const retirement = await mount(platformSide.deps)
    await act(async () => retirement().confirm(plan, 'inventory'))
    await waitForResult('accepted retirement', () => !retirement().busy && retirement().ticket?.operationId)
    const first = platformSide.sent[0]!
    await act(async () => retirement().advance())
    await waitForResult('confirmed deletion', () => retirement().finished)
    expect(platformSide.sent).toEqual([first, first])
    expect(platformSide.observed).toEqual(['commerce/op-1'])
    expect(platformSide.removed).toEqual([`${app.id}?retirementOperationId=op-1`])
    expect(retirement().sendError).toBeUndefined()
    expect(readTicket(scope)).toBeUndefined()
  })

  test('a failed advance reads once, keeps the original refusal while pending, and never advances a blocked receipt on its own', async () => {
    const stored = { ...confirmPlan('inventory', 'inventory', plan, 'key-1'), operationId: 'op-1', stage: 'pending' as const }
    writeTicket(scope, stored)
    const denied = platform(403, 'forbidden')
    const blocker = 'A source build is active; retry after it has finished.'
    const platformSide = fakes([denied, platform(412, 'failed_precondition', blocker, { reason: 'retirement_blocked' })], [result('deleting'), result('blocked')])
    const retirement = await mount(platformSide.deps)
    await act(async () => retirement().advance())
    await waitForResult('still deleting', () => retirement().ticket?.stage === 'deleting' && !retirement().busy)
    expect(retirement().sendError).toBe(denied)
    expect(retirement().ticket?.outcome).toBe('denied')
    expect(platformSide.observed).toEqual(['commerce/op-1'])
    expect(platformSide.sent).toHaveLength(1)
    expect(platformSide.removed).toEqual([])

    await act(async () => retirement().advance())
    await waitForResult('blocked receipt', () => retirement().ticket?.stage === 'blocked' && !retirement().busy)
    expect(readTicket(scope)).toMatchObject({ key: stored.key, operationId: stored.operationId, stage: 'blocked', blockers: [blocker] })
    expect(platformSide.observed).toEqual(['commerce/op-1', 'commerce/op-1'])
    const replay = { app: stored.applicationId, key: stored.key, request: { stackId: stored.stackId, fingerprint: stored.fingerprint } }
    expect(platformSide.sent).toEqual([replay, replay])
    expect(platformSide.removed).toEqual([])
  })

  test('an expired or mismatched readback cannot erase an advance error, replace the confirmation or remove the record', async () => {
    const stored = { ...confirmPlan('inventory', 'inventory', plan, 'key-1'), operationId: 'op-1', stage: 'deleting' as const }
    const denied = platform(403, 'forbidden')
    const missing = platform(404, 'not_found')
    for (const read of [missing, result('deleted', 'op-other'), result('deleted', 'op-1', { retirement: snapshotPlan })]) {
      writeTicket(scope, stored)
      const platformSide = fakes([denied], [read])
      const retirement = await mount(platformSide.deps)
      await act(async () => retirement().advance())
      const failure = await waitForResult('failed observation', () => retirement().observeError)
      if (read === missing) expect(failure).toBe(missing)
      else expect(failure).toBeInstanceOf(RetirementMismatchError)
      expect(retirement().sendError).toBe(denied)
      await act(async () => retirement().review())
      await act(async () => retirement().confirm(plan, 'inventory'))
      expect(readTicket(scope)).toEqual({ ...stored, outcome: 'denied' })
      expect(platformSide.observed).toEqual(['commerce/op-1'])
      expect(platformSide.sent).toHaveLength(1)
      expect(platformSide.removed).toEqual([])
    }
  })

  test('a confirmation that cannot be stored is never sent', async () => {
    const throwing = { getItem: () => null, setItem: () => { throw new DOMException('quota', 'QuotaExceededError') }, removeItem: () => undefined } as unknown as Storage
    expect(writeTicket(scope, confirmPlan('inventory', 'inventory', plan, 'key-1'), throwing)).toBe(false)
    for (const storage of [throwing, undefined]) {
      if (storage) Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
      else Reflect.deleteProperty(globalThis, 'localStorage')
      const platformSide = fakes([result('deleted')])
      const retirement = await mount(platformSide.deps)
      await act(async () => retirement().confirm(plan, 'inventory'))
      await settle()
      expect(platformSide.sent).toEqual([])
      expect(retirement().ticket).toBeUndefined()
      expect(retirement().unstorable).toBe(true)
    }
  })

  test('a stored `deleted` is read back before the record goes; a read that disagrees removes nothing', async () => {
    writeTicket(scope, { ...confirmPlan('inventory', 'inventory', plan, 'key-1'), operationId: 'op-1', stage: 'deleted' })
    const platformSide = fakes([], [result('deleting'), result('deleted')])
    const retirement = await mount(platformSide.deps)
    await act(async () => retirement().advance())
    await settle()
    expect(platformSide.observed).toEqual(['commerce/op-1'])
    expect(platformSide.sent).toHaveLength(0)
    expect(platformSide.removed).toEqual([])
    expect(retirement().ticket?.stage).toBe('deleting')

    await act(async () => retirement().observe())
    await settle()
    expect(platformSide.removed).toEqual([`${app.id}?retirementOperationId=op-1`])
    expect(retirement().finished?.operationId).toBe('op-1')
  })

  test('a draft the lifecycle creates is never discarded here: its creation is cancelled through the lifecycle', async () => {
    container ??= document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    const sent: string[] = []
    const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async (input: RequestInfo | URL) => { sent.push(String(input)); return new Response(null, { status: 204 }) } })
    try {
      const view = { draft: true, unreadableStack: false, unreadableBuild: false } as unknown as AppView
      const discards: Array<() => Promise<void>> = []
      function Probe({ draft }: { draft: BusinessApp }) {
        const discard = useDiscardDraft(draft, view)
        discards.push(() => discard.mutateAsync())
        return null
      }
      const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
      for (const draft of [{ ...app, stackId: null, applicationId: undefined, lifecycleOperationId: 'op-1' }, { ...app, stackId: null }] as BusinessApp[]) {
        await act(async () => root!.render(<QueryClientProvider client={client}><Probe draft={draft} /></QueryClientProvider>))
        await expect(discards.at(-1)!()).rejects.toBeInstanceOf(LifecycleCreationPendingError)
      }
      expect(sent).toEqual([])
    } finally {
      if (fetchDescriptor) Object.defineProperty(globalThis, 'fetch', fetchDescriptor)
    }
  })

  test('an operation whose history expired is never read as deleted, replaced or resent on its own; the same request stays', async () => {
    const expired = () => platform(404, 'not_found', 'Execution not found')
    for (const stage of ['deleting', 'deleted'] as const) {
      localStorage.clear()
      const stored = { ...confirmPlan('inventory', 'inventory', plan, `key-${stage}`), operationId: 'op-1', stage }
      writeTicket(scope, stored)
      const platformSide = fakes([], [])
      const missing = expired()
      platformSide.deps.lifecycle.read = async () => { throw missing }
      const retirement = await mount(platformSide.deps)
      // A stored `deleted` is read back first; a deleting one is observed. Neither read answers.
      await act(async () => (stage === 'deleted' ? retirement().advance() : retirement().observe()))
      expect(await waitForResult(`expired ${stage} receipt`, () => retirement().observeError)).toBe(missing)
      expect(retirement().ticket).toEqual(stored)
      expect(retirement().finished).toBeUndefined()
      expect(readTicket(scope)).toEqual(stored)
      // It may have been accepted: no new plan replaces it, and nothing was sent or removed.
      await act(async () => retirement().review())
      await act(async () => retirement().confirm(plan, 'inventory'))
      expect(retirement().ticket?.key).toBe(stored.key)
      expect(platformSide.sent).toEqual([])
      expect(platformSide.removed).toEqual([])
    }
  })

  test('a lost answer Platform called off gives way only to a new confirmation under a new key, never a resend of its own', async () => {
    const platformSide = fakes([new ORPCError('UNKNOWN', { status: 502 }), aborted(), result('deleting', 'op-2')])
    let retirement = await mount(platformSide.deps)
    await act(async () => retirement().confirm(plan, 'inventory'))
    await settle()
    expect(retirement().ticket).toMatchObject({ outcome: 'unanswered', uncertain: true })
    // It may have been accepted: no other confirmation takes its place.
    await act(async () => retirement().confirm({ ...plan, fingerprint: 'b'.repeat(64) }, 'inventory'))
    expect(platformSide.sent).toHaveLength(1)

    await act(async () => retirement().advance())
    await settle()
    expect(platformSide.sent[1]).toEqual(platformSide.sent[0])
    expect(retirement().ticket).toMatchObject({ stage: 'blocked', aborted: true })

    // A reload keeps the stop, and nothing is sent until the plan is confirmed again.
    retirement = await mount(platformSide.deps)
    expect(retirement().ticket?.aborted).toBe(true)
    expect(platformSide.sent).toHaveLength(2)
    await act(async () => retirement().confirm(plan, 'inventory'))
    await settle()
    expect(platformSide.sent).toHaveLength(3)
    expect(platformSide.sent[2]!.key).not.toBe(platformSide.sent[0]!.key)
    expect(platformSide.sent[2]!.request).toEqual({ stackId: 'inventory', fingerprint: plan.fingerprint })
    expect(retirement().ticket).toMatchObject({ key: platformSide.sent[2]!.key, operationId: 'op-2', stage: 'deleting' })
    expect(retirement().ticket?.aborted).toBeUndefined()
    expect(platformSide.removed).toEqual([])
  })

  test('a plan that changed before acceptance needs a new confirmation under a new key; a blocked retirement is never forced', async () => {
    const changed = { ...plan, fingerprint: 'b'.repeat(64) }
    const platformSide = fakes([
      platform(409, 'conflict', 'Application resources changed; review a new retirement plan.'),
      platform(412, 'failed_precondition', 'A source build is active; retry after it has finished.', { reason: 'retirement_blocked' }),
      result('blocked', 'op-1', { retirement: changed }),
    ])
    const retirement = await mount(platformSide.deps)
    await act(async () => retirement().confirm(plan, 'inventory'))
    await settle()
    expect(retirement().ticket?.outcome).toBe('changed')
    await act(async () => retirement().review())
    expect(retirement().ticket).toBeUndefined()

    // A plan with blockers, or with an unverified database that no blocker names, is never stored or sent.
    await act(async () => retirement().confirm({ ...plan, blockers: ['x'] }, 'inventory'))
    await act(async () => retirement().confirm(unverifiedPlan, 'inventory'))
    expect(platformSide.sent).toHaveLength(1)
    expect(readTicket(scope)).toBeUndefined()

    await act(async () => retirement().confirm(changed, 'inventory'))
    await settle()
    expect(platformSide.sent[1]!.key).not.toBe(platformSide.sent[0]!.key)
    expect(platformSide.sent[1]!.request.fingerprint).toBe(changed.fingerprint)
    expect(retirement().ticket).toMatchObject({ outcome: 'blocked', blockers: ['A source build is active; retry after it has finished.'] })

    await act(async () => retirement().advance())
    await settle()
    expect(platformSide.sent[2]).toEqual(platformSide.sent[1])
    expect(retirement().ticket).toMatchObject({ stage: 'blocked', operationId: 'op-1' })
    expect(platformSide.removed).toEqual([])
  })
})

describe('the retire dialog', () => {
  let root: Root | undefined
  let container: HTMLElement | undefined
  const planRetirement = lifecycleApi.planRetirement
  const retire = lifecycleApi.retire
  const read = lifecycleApi.read
  let previews: RetirementPlan[]
  let previewCount: number
  let answers: Array<LifecycleResult | Error>
  let sent: Array<{ request: RetirementRequest; key: string }>
  let renderErrors: unknown[]
  beforeEach(() => {
    previews = []
    previewCount = 0
    answers = []
    sent = []
    renderErrors = []
    lifecycleApi.planRetirement = async () => {
      previewCount++
      return previews.shift()!
    }
    lifecycleApi.retire = async (_projectId, _app, request, key) => {
      sent.push({ request, key })
      const answer = answers.shift()
      if (!answer || answer instanceof Error) throw answer ?? new Error('no answer')
      return answer
    }
  })
  afterEach(async () => {
    await act(async () => root?.unmount())
    container?.remove()
    root = undefined
    container = undefined
    lifecycleApi.planRetirement = planRetirement
    lifecycleApi.retire = retire
    lifecycleApi.read = read
  })

  function until<T>(what: string, ready: () => T | null | undefined | false): Promise<T> {
    return waitForResult(what, ready, renderErrors)
  }
  /** Opens the dialog the way the settings page does: each opening is a fresh mount, as after a reload. */
  async function open(): Promise<HTMLElement> {
    if (root) await act(async () => root!.unmount())
    container ??= document.body.appendChild(document.createElement('div'))
    root = createRoot(container, { onUncaughtError: (error) => { renderErrors.push(error) } })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    client.setQueryData(meQuery.queryKey, { person: { subject: scope.subject } } as never)
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ['/'] }) })
    await act(async () => root!.render(
      <QueryClientProvider client={client}>
        <RouterContextProvider router={router}>
          <RetireAppDialog projectId="commerce" app={app} view={{} as AppView} onClose={() => undefined} />
        </RouterContextProvider>
      </QueryClientProvider>,
    ))
    // Opened: the plan has been read (no "checking" left), or a stored confirmation is shown without one.
    return until('the dialog with its plan', () => {
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
      return dialog && !dialog.textContent?.includes(retireText.checking) && dialog
    })
  }
  const button = (dialog: HTMLElement, name: string) => [...dialog.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)
  const nameField = (dialog: HTMLElement) => dialog.querySelector('input')
  const databases = (dialog: HTMLElement) => dialog.querySelector<HTMLElement>('[data-testid="retire-databases"]')
  /** Types into the React-controlled name field the way a user does. */
  async function type(field: HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
      field.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event)
    })
  }
  async function press(target: HTMLElement) {
    await act(async () => { target.click() })
  }
  const shows = (dialog: HTMLElement, words: string) => () => dialog.textContent?.includes(words)
  const rows = (section: Element) => [...section.querySelectorAll('dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent])
  const keptRows = () => {
    const words = retireText.databases
    return [
      [words.labels.protection, words.protection.retainedTenant], [words.labels.custodian, words.custodian.project],
      [words.labels.retention, retireText.items.days(7)], [words.labels.restore, words.restore.unavailable],
      [words.labels.cost, words.cost.unknown], [words.labels.reason, words.reason.recoveryUnsupported],
    ]
  }
  const unverifiedRows = () => {
    const words = retireText.databases
    return [
      [words.labels.protection, words.protection.unverified], [words.labels.custodian, words.custodian.unknown],
      [words.labels.retention, words.unknownRetention], [words.labels.restore, words.restore.unavailable],
      [words.labels.cost, words.cost.unknown], [words.labels.reason, words.reason.backupPolicyPresent],
    ]
  }
  const snapshotRows = (cost: string, reason: keyof typeof retireText.databases.reason) => {
    const words = retireText.databases
    return [
      [words.labels.protection, words.protection.finalSnapshot], [words.labels.custodian, words.custodian.platform],
      [words.labels.retention, retireText.items.days(30)], [words.labels.restore, reason === 'snapshotFirst' ? words.restore.planned : words.restore.unconfirmed],
      [words.labels.cost, cost], [words.labels.reason, words.reason[reason]],
    ]
  }

  test('a verified retention reads as kept, not restorable and not free, stays confirmable, sends only the stack and fingerprint, and shows again after a reload', async () => {
    previews.push(neonPlan)
    answers.push(result('deleting', 'op-1', { retirement: neonPlan }))
    let dialog = await open()
    const section = databases(dialog)!
    expect(document.getElementById(section.getAttribute('aria-labelledby')!)?.textContent).toBe(retireText.databases.title)
    expect(section.textContent).toContain(retireText.databases.name('inventory-db'))
    expect(section.textContent).toContain(retireText.databases.kept)
    expect(rows(section)).toEqual(keptRows())
    expect(dialog.textContent).not.toMatch(/復元できます|無料です|無期限|永久/)
    expect(dialog.querySelector('[role="alert"]')).toBeNull()

    const confirm = button(dialog, retireText.confirm)!
    expect(confirm.disabled).toBe(true)
    await type(nameField(dialog)!, app.displayName)
    expect(confirm.disabled).toBe(false)
    await press(confirm)
    await until('the accepted notice', shows(dialog, retireText.accepted.title))
    expect(sent.map(({ request }) => request)).toEqual([{ stackId: 'inventory', fingerprint: neonPlan.fingerprint }])

    // A reload previews nothing: the stored confirmation shows the same database, and no name is asked again.
    dialog = await open()
    expect(previewCount).toBe(1)
    expect(dialog.textContent).toContain(retireText.accepted.title)
    expect(rows(databases(dialog)!)).toEqual(keptRows())
    expect(nameField(dialog)).toBeNull()
  })

  test('an unverified database stops the plan even when Platform names no blocker: no name, no confirmation, nothing stored or sent, after a reload too', async () => {
    previews.push(unverifiedPlan, unverifiedPlan)
    for (let opening = 0; opening < 2; opening++) {
      const dialog = await open()
      const alert = dialog.querySelector('[role="alert"]')!
      expect(alert.textContent).toContain(retireText.blockedTitle)
      expect(alert.textContent).toContain(retireText.blockers.storage)
      expect(databases(dialog)!.textContent).toContain(retireText.databases.blocked)
      expect(rows(databases(dialog)!)).toEqual(unverifiedRows())
      expect(nameField(dialog)).toBeNull()
      expect(button(dialog, retireText.confirm)).toBeUndefined()
    }
    expect(previewCount).toBe(2)
    expect(sent).toEqual([])
    expect(localStorage.length).toBe(0)
  })

  test('a plan that changed after the preview is checked again: a retention that became unverified takes no name and nothing more is sent', async () => {
    previews.push(neonPlan, unverifiedPlan)
    answers.push(platform(409, 'conflict', 'Application resources changed; review a new retirement plan.'))
    const dialog = await open()
    await type(nameField(dialog)!, app.displayName)
    await press(button(dialog, retireText.confirm)!)
    await until('the changed notice', shows(dialog, retireText.changed.title))
    const first = sent[0]!

    await press(button(dialog, retireText.actions.review)!)
    await until('the new plan', () => previewCount === 2 && !dialog.textContent?.includes(retireText.checking) && !dialog.textContent?.includes(retireText.changed.title))
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(retireText.blockers.storage)
    expect(nameField(dialog)).toBeNull()
    expect(button(dialog, retireText.confirm)).toBeUndefined()
    expect(sent).toEqual([first])
    expect(readTicket(scope)).toBeUndefined()
  })

  test('a denied advance waits for the receipt before explaining how to check the pending deletion', async () => {
    writeTicket(scope, { ...confirmPlan('inventory', 'inventory', plan, 'key-1'), operationId: 'op-1', stage: 'deleting' })
    answers.push(platform(403, 'forbidden'))
    const { promise, resolve: answer } = Promise.withResolvers<LifecycleResult>()
    lifecycleApi.read = () => promise
    const dialog = await open()
    await press(button(dialog, retireText.actions.advance)!)
    await until('checking the receipt', shows(dialog, retireText.checkingStatus))
    expect(dialog.textContent).not.toContain(retireText.denied.title)
    expect(dialog.textContent).not.toContain(retireText.advanceDenied.title)
    expect(button(dialog, retireText.actions.advance)?.disabled).toBe(true)

    await act(async () => answer(result('pending')))
    await until('the pending deletion', shows(dialog, retireText.advanceDenied.body))
    expect(dialog.textContent).not.toContain(retireText.denied.title)
    expect(button(dialog, retireText.actions.observe)?.disabled).toBe(false)
    expect(button(dialog, retireText.actions.review)).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(previewCount).toBe(0)
  })

  test('a plan from before Platform described databases still shows what stays and is confirmed as before', async () => {
    previews.push(plan)
    answers.push(result('deleting'))
    const dialog = await open()
    expect(databases(dialog)).toBeNull()
    expect(dialog.querySelector('[data-testid="retire-retain"]')?.textContent).toContain(planItem(plan.retain[0]!))
    await type(nameField(dialog)!, app.displayName)
    await press(button(dialog, retireText.confirm)!)
    await until('the accepted notice', shows(dialog, retireText.accepted.title))
    expect(sent.map(({ request }) => request)).toEqual([{ stackId: 'inventory', fingerprint: plan.fingerprint }])
    expect(readTicket(scope)?.databases).toBeUndefined()
  })

  test('an approved final snapshot says every database is protected first and the app is down, shows its estimate even at zero, and never claims a restore that worked', async () => {
    previews.push(snapshotPlan)
    answers.push(result('deleting', 'op-1', { retirement: snapshotPlan }))
    const dialog = await open()
    const words = retireText.databases
    const section = databases(dialog)!
    expect(section.textContent).toContain(words.snapshot)
    expect(rows(section)).toEqual(snapshotRows(words.cost.estimated(0), 'snapshotFirst'))
    const notice = [...dialog.querySelectorAll('[role="status"]')].find((item) => item.textContent?.includes(words.snapshotsFirst.title))
    expect(notice?.textContent).toContain(words.snapshotsFirst.body)
    expect(dialog.textContent).not.toMatch(/復元しました|復元できます|無料です/)
    expect(dialog.querySelector('[role="alert"]')).toBeNull()

    await type(nameField(dialog)!, app.displayName)
    await press(button(dialog, retireText.confirm)!)
    await until('the accepted notice', shows(dialog, retireText.accepted.title))
    expect(sent.map(({ request }) => request)).toEqual([{ stackId: 'inventory', fingerprint: snapshotPlan.fingerprint }])
    // While Platform protects and deletes, the downtime is still said.
    expect(dialog.textContent).toContain(words.snapshotsFirst.title)
  })

  test('a retirement Platform called off explains itself with a fresh plan, survives a reload, and retires again only once the name is typed under a new key', async () => {
    previews.push(neonPlan, neonPlan, neonPlan)
    answers.push(new ORPCError('UNKNOWN', { status: 502 }), aborted(), result('deleting', 'op-2', { retirement: neonPlan }))
    let dialog = await open()
    await type(nameField(dialog)!, app.displayName)
    await press(button(dialog, retireText.confirm)!)
    await until('the unanswered notice', shows(dialog, retireText.unanswered.title))
    // The same request reads the answer: Platform called it off.
    await press(button(dialog, retireText.actions.resend)!)
    await until('the fresh plan after the stop', () => previewCount === 2 && !dialog.textContent?.includes(retireText.checking) && nameField(dialog))
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    const notice = [...dialog.querySelectorAll('[role="status"]')].find((item) => item.textContent?.includes(retireText.aborted.title))
    expect(notice?.textContent).toContain(retireText.aborted.body)
    expect(rows(databases(dialog)!)).toEqual(keptRows())
    expect(nameField(dialog)!.value).toBe('')
    expect(button(dialog, retireText.confirm)!.disabled).toBe(true)
    expect(button(dialog, retireText.actions.resend)).toBeUndefined()

    // A reload shows the same explanation and reads the plan again; nothing is sent on its own.
    dialog = await open()
    expect(previewCount).toBe(3)
    expect(dialog.textContent).toContain(retireText.aborted.title)
    expect(sent).toHaveLength(2)

    await type(nameField(dialog)!, app.displayName)
    await press(button(dialog, retireText.confirm)!)
    await until('the accepted notice', shows(dialog, retireText.accepted.title))
    expect(sent).toHaveLength(3)
    expect(sent[2]!.key).not.toBe(sent[0]!.key)
    expect(sent[2]!.request).toEqual({ stackId: 'inventory', fingerprint: neonPlan.fingerprint })
    expect(dialog.textContent).not.toContain(retireText.aborted.title)
  })

  test('a final snapshot without its cost estimate stops the plan: the reason is the missing estimate, and nothing is stored or sent', async () => {
    previews.push({ ...snapshotPlan, databases: [{ ...snapshot, estimatedMonthlyCents: undefined }] })
    const dialog = await open()
    const words = retireText.databases
    const alert = dialog.querySelector('[role="alert"]')!
    expect(alert.textContent).toContain(retireText.blockers.estimate)
    expect(alert.textContent).not.toContain(retireText.blockers.storage)
    expect(databases(dialog)!.textContent).toContain(words.blocked)
    expect(rows(databases(dialog)!)).toEqual(snapshotRows(words.cost.missing, 'costMissing'))
    expect(dialog.textContent).not.toContain(words.snapshotsFirst.title)
    expect(nameField(dialog)).toBeNull()
    expect(button(dialog, retireText.confirm)).toBeUndefined()
    expect(sent).toEqual([])
    expect(localStorage.length).toBe(0)
  })
})
