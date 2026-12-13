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
import type { LifecycleResult, RetirementPlan, RetirementRequest } from '../../api/lifecycle'
import type { BusinessApp } from '../../model/contracts/console'
import { setLanguage } from '../../shell/language'
import type { AppView } from '../../model/app'
import { useAppRetirement, useDiscardDraft, type AppRetirement, type AppRetirementDeps } from './mutations'
import { retireText } from './retire-copy'
import { applyResult, blockerWords, confirmPlan, LifecycleCreationPendingError, planItem, readTicket, retireFailure, writeTicket, RetirementMismatchError, type TicketScope } from './retirement'

const plan: RetirementPlan = {
  fingerprint: 'a'.repeat(64),
  remove: ['Application/inventory', 'ApplicationStack/inventory', 'Application authority bindings'],
  retain: ['Database/inventory-db: Project retains for 168h0m0s', 'External code for inventory-src', 'Project domain and certificates'],
  blockers: [],
}
const app = { id: 'a-inventory', applicationId: 'inventory', stackId: 'inventory', group: { id: 'g', path: 'sales', name: '営業' } } as unknown as BusinessApp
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
    expect(planItem('ApplicationStack/inventory')).toBe(retireText.items.ApplicationStack('inventory'))
    expect(planItem('External code for inventory-src')).toBe(retireText.items.externalCode('inventory-src'))
    expect(planItem('Application authority bindings')).toBe(retireText.items.authority)
    // An entry this console does not know stays exactly as Platform named it: never hidden from what is deleted.
    expect(planItem('Gadget/inventory')).toBe('Gadget/inventory')
    expect(planItem('Database/x: Project retains for 90m0s')).toBe('Database/x: Project retains for 90m0s')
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
    const created = result('deleting')
    expect(() => applyResult(ticket, { ...created, operation: { ...created.operation, type: 'applicationLifecycle.create' } })).toThrow(RetirementMismatchError)
  })
})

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

  function fakes(answers: Array<LifecycleResult | Error>, reads: LifecycleResult[] = []) {
    const sent: Array<{ app: string; request: RetirementRequest; key: string }> = []
    const removed: string[] = []
    let readCount = 0
    const deps: AppRetirementDeps = {
      lifecycle: {
        retire: async (_projectId, target, request, key) => {
          sent.push({ app: target, request, key })
          const answer = answers.shift()
          if (!answer || answer instanceof Error) throw answer ?? new Error('no answer')
          return answer
        },
        read: async () => {
          readCount++
          return reads.shift()!
        },
      },
      removeRetiredApp: async ({ appId, retirementOperationId }) => { removed.push(`${appId}?retirementOperationId=${retirementOperationId}`) },
    }
    return { deps, sent, removed, reads: () => readCount }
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
    expect(platformSide.reads()).toBe(1)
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
    expect(platformSide.reads()).toBe(1)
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

  test('a plan that changed before acceptance needs a new confirmation under a new key; a blocked retirement is never forced', async () => {
    const platformSide = fakes([
      platform(409, 'conflict', 'Application resources changed; review a new retirement plan.'),
      platform(412, 'failed_precondition', 'A source build is active; retry after it has finished.', { reason: 'retirement_blocked' }),
      result('blocked'),
    ])
    const retirement = await mount(platformSide.deps)
    await act(async () => retirement().confirm(plan, 'inventory'))
    await settle()
    expect(retirement().ticket?.outcome).toBe('changed')
    await act(async () => retirement().review())
    expect(retirement().ticket).toBeUndefined()

    // A plan with blockers is never sent.
    await act(async () => retirement().confirm({ ...plan, blockers: ['x'] }, 'inventory'))
    expect(platformSide.sent).toHaveLength(1)

    const changed = { ...plan, fingerprint: 'b'.repeat(64) }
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
