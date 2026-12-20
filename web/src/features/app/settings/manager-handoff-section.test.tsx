// 開発・運用の管理者の引き継ぎ (application-adoption 15) over the real section, queries, gateway and contracts. The
// Platform routes it uses are answered by a small in-test Platform scoped to this Application (explanation,
// transfer-options, transfer-candidates, the transfer PUT); the Project-wide identity search and profile routes refuse
// every caller, as they do for a Project creator, and are never asked. Everything else goes to the in-memory Console
// mock. One block per rule: the scoped admin list is the authority (the Project-wide explanation is only a hint, and an
// unreadable one leads to an explicit check); admins are shown by issuer and subject, never as the caller; the
// successor is found by one exact email; the list is read again before sending; the read-back says what changed; a
// listing whose stack names another Application offers no handover.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { meQuery } from '../../../api/queries/console'
import { queryClient as appQueryClient } from '../../../api/queries/shared'
import { createConsoleMockFetch, resetMocks, type ConsoleMockFetch } from '../../../api/testing/console-mock-fetch'
import { setLanguage } from '../../../shell/language'
import { preserveLanguage } from '../../../../test/language'
import { text } from '../copy'
import { handoffText } from './manager-handoff-copy'
import { handoffTarget, ManagerHandoffSection } from './manager-handoff-section'

const ISSUER = 'https://id.appthrust.test/realms/commerce'
const OTHER_ISSUER = 'https://id.partner.test/realms/partner'
const APP = 'orders'
const BASE = `/api/v1/projects/([^/]+)/applications/${APP}`
const EXPLANATION = new RegExp(`^${BASE}/authority/explanation$`)
const OPTIONS = new RegExp(`^${BASE}/authority-bindings/transfer-options$`)
const CANDIDATES = new RegExp(`^${BASE}/authority-bindings/transfer-candidates$`)
const TRANSFER = new RegExp(`^${BASE}/authority-bindings/([^/]+)/transfer$`)
/** Project-wide identity reads: refused to a scoped-only caller. */
const GLOBAL_IDENTITY = /^\/api\/v1\/identity\//

interface Binding { name: string; uid: string; resourceVersion: number; issuer: string; subject: string }

let mock: ConsoleMockFetch
let client: QueryClient
let root: Root | undefined
let container: HTMLDivElement
const restore: (() => void)[] = []
const originalFetch = globalThis.fetch
/** The signed-in person (the Console mock's caller). */
let me = { subject: '', email: '', displayName: '' }
/** The caller's project.manage on this Application: the scoped routes answer by it. */
let manages = true
/** Whether the Project-wide explanation is readable (it needs project.read) or refused. */
let explanation: 'readable' | 'forbidden' = 'readable'
let bindings: Binding[] = []
let puts: Array<{ name: string; body: unknown }> = []
let optionReads = 0
let candidateQueries: string[] = []
let globalIdentityReads = 0
/** The next transfer answers with this status instead of applying it. */
let refuse: number | undefined
/** The next transfer is applied, but the first list read after it still shows the assignments from before. */
let lagAfterTransfer = false
let lagged: unknown[] | undefined
/** The next transfer is applied, but its answer cannot be read (the version did not change in it). */
let garbleTransfer = false
/** The next list read fails with 503. */
let failNextRead = false

const people = () => [
  { issuer: ISSUER, subject: me.subject, email: me.email, displayName: me.displayName },
  { issuer: ISSUER, subject: 'sub-tanaka', email: 'tanaka@example.com', displayName: '田中 美咲' },
  { issuer: ISSUER, subject: 'sub-sato', email: 'sato@example.com', displayName: '佐藤 花子' },
]
const row = (project: string, binding: Binding) => ({
  name: binding.name, projectId: project, application: APP, projectUid: 'project-uid', applicationUid: 'app-uid',
  uid: binding.uid, resourceVersion: String(binding.resourceVersion), role: 'Admin',
  subjects: [{ kind: 'User', issuer: binding.issuer, subject: binding.subject }],
})
const refusal = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status })

async function platform(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url)
  const path = url.pathname
  if (GLOBAL_IDENTITY.test(path)) {
    globalIdentityReads++
    return refusal(403, 'forbidden')
  }
  let match = EXPLANATION.exec(path)
  if (request.method === 'GET' && match) {
    return explanation === 'forbidden' ? refusal(403, 'forbidden')
      : Response.json({ projectId: match[1], application: APP, canManage: manages, actions: [] })
  }
  match = OPTIONS.exec(path)
  if (request.method === 'GET' && match) {
    optionReads++
    if (failNextRead) {
      failNextRead = false
      return refusal(503, 'unavailable')
    }
    if (lagged) {
      const stale = lagged
      lagged = undefined
      return Response.json(stale)
    }
    return manages ? Response.json(bindings.map((binding) => row(match![1]!, binding))) : refusal(403, 'forbidden')
  }
  if (request.method === 'GET' && CANDIDATES.test(path)) {
    const email = url.searchParams.get('email') ?? ''
    candidateQueries.push(email)
    return manages ? Response.json(people().filter((person) => person.email === email)) : refusal(403, 'forbidden')
  }
  match = TRANSFER.exec(path)
  if (request.method === 'PUT' && match) {
    const body = await request.json() as { successor: { issuer: string; subject: string }; previous: { issuer: string; subject: string } }
    puts.push({ name: match[2]!, body })
    if (refuse) return refusal(refuse, 'conflict')
    const binding = bindings.find((entry) => entry.name === match![2])!
    if (lagAfterTransfer) lagged = bindings.map((entry) => row(match![1]!, entry))
    lagAfterTransfer = false
    if (body.previous.issuer === ISSUER && body.previous.subject === me.subject) manages = false
    const answered = row(match[1]!, binding)
    binding.issuer = body.successor.issuer
    binding.subject = body.successor.subject
    binding.resourceVersion++
    if (garbleTransfer) {
      garbleTransfer = false
      return Response.json(answered)
    }
    return Response.json(row(match[1]!, binding))
  }
  return undefined
}

beforeEach(async () => {
  restore.push(preserveLanguage())
  setLanguage('ja')
  await resetMocks()
  mock = createConsoleMockFetch()
  manages = true
  explanation = 'readable'
  puts = []
  optionReads = 0
  candidateQueries = []
  globalIdentityReads = 0
  refuse = undefined
  lagAfterTransfer = false
  lagged = undefined
  garbleTransfer = false
  failNextRead = false
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), window.location.href), init)
    return await platform(request.clone()) ?? mock.fetch(request)
  }) as typeof globalThis.fetch
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  restore.push(() => warn.mockRestore())
  const form = Object.getOwnPropertyDescriptor(globalThis, 'HTMLFormElement')
  Object.defineProperty(globalThis, 'HTMLFormElement', { configurable: true, value: window.HTMLFormElement })
  restore.push(() => form ? Object.defineProperty(globalThis, 'HTMLFormElement', form) : Reflect.deleteProperty(globalThis, 'HTMLFormElement'))
})

afterEach(async () => {
  await act(async () => { root?.unmount() })
  root = undefined
  container?.remove()
  for (const node of [...document.body.childNodes]) node.remove()
  client?.clear()
  globalThis.fetch = originalFetch
  for (const undo of restore.splice(0).reverse()) undo()
})

async function settle(rounds = 20) {
  for (let tick = 0; tick < rounds; tick++) await act(async () => { await Bun.sleep(5) })
}

/** The caller's own direct assignment and Tanaka's; `extra` adds more before the first render. */
async function render(extra: Binding[] = []) {
  client = new QueryClient({ defaultOptions: { queries: { ...appQueryClient.getDefaultOptions().queries, retry: false, refetchInterval: false, refetchOnWindowFocus: false } } })
  const signedIn = await client.fetchQuery(meQuery)
  me = { subject: signedIn.person.subject, email: signedIn.person.email, displayName: signedIn.person.displayName }
  bindings = [
    { name: 'adopted-app-uid', uid: 'binding-own', resourceVersion: 7, issuer: ISSUER, subject: me.subject },
    { name: 'creator-app-uid', uid: 'binding-tanaka', resourceVersion: 3, issuer: ISSUER, subject: 'sub-tanaka' },
    ...extra,
  ]
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(<QueryClientProvider client={client}><ManagerHandoffSection projectId={signedIn.projectId} application={APP} /></QueryClientProvider>)
  })
  await settle()
}

const section = () => document.querySelector<HTMLElement>('[data-testid="manager-handoff"]')!
const testId = (id: string, scope: ParentNode = document.body) => scope.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const submit = () => testId('manager-handoff-submit', dialog()!) as HTMLButtonElement
const searchButton = () => testId('manager-handoff-search-submit', dialog()!) as HTMLButtonElement
const radios = () => [...dialog()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
const radio = (email: string) => radios().find((item) => item.textContent?.includes(email))!
/** The caller's own assignment, as the section names it: by issuer and subject. */
const own = () => handoffText.identity(me.subject, ISSUER)

async function click(target: HTMLElement) {
  await act(async () => { target.click() })
  await settle()
}
async function type(value: string) {
  const field = dialog()!.querySelector<HTMLInputElement>('#manager-handoff-search')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
    field.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event)
  })
}
async function find(email: string) {
  await type(email)
  await click(searchButton())
}
/** Opens the handover of one binding, finds `email` exactly, chooses it and confirms. */
async function choose(binding: string, email: string) {
  await click(testId(`manager-handoff-start-${binding}`)!)
  await find(email)
  await click(radio(email))
  await click(dialog()!.querySelector<HTMLElement>('#manager-handoff-confirm')!)
}

describe('the scoped admin list is the authority; the Project-wide explanation is only a hint', () => {
  test('an explanation without management is a known non-admin: the admin list is never read', async () => {
    manages = false
    await render()
    expect(testId('manager-handoff-not-manager')!.textContent).toBe('引き継ぎができるのは、基盤でこのアプリの管理権限を持つ人だけです。一覧の担当者かどうかでは決まりません。')
    expect(testId('manager-handoff-check')).toBeNull()
    expect(optionReads).toBe(0)
  })

  test('in English the section and its refusal read in English', async () => {
    setLanguage('en')
    manages = false
    await render()
    expect(section().closest('section')!.getAttribute('aria-label')).toBe('Development and operations admin')
    expect(testId('manager-handoff-not-manager')!.textContent)
      .toBe('Only people with admin access to this app on the platform can hand it over. Owning the listing does not decide this.')
  })

  test('an Application-only admin without Project-wide reads checks explicitly and hands over through the scoped routes', async () => {
    explanation = 'forbidden'
    await render()
    expect(optionReads).toBe(0)
    expect(testId('manager-handoff-grants')).toBeNull()
    await click(testId('manager-handoff-check')!)
    expect(optionReads).toBe(1)
    await choose('creator-app-uid', 'sato@example.com')
    await click(submit())
    expect(puts).toHaveLength(1)
    expect(testId('manager-handoff-result')!.textContent).toContain(handoffText.confirmed('sato@example.com'))
    expect(testId('manager-handoff-kept')).not.toBeNull()
    expect(candidateQueries).toEqual(['sato@example.com'])
    expect(globalIdentityReads).toBe(0)
  })

  test('without Project-wide reads and without management, the explicit check finds no admin access', async () => {
    explanation = 'forbidden'
    manages = false
    await render()
    await click(testId('manager-handoff-check')!)
    expect(testId('manager-handoff-not-manager')).not.toBeNull()
    expect(testId('manager-handoff-grants')).toBeNull()
  })
})

describe('admins are shown by issuer and subject, never as the caller', () => {
  test('a subject shared across issuers is never taken for the caller', async () => {
    await render([{ name: 'partner-app-uid', uid: 'binding-partner', resourceVersion: 1, issuer: OTHER_ISSUER, subject: me.subject }])
    for (const name of ['adopted-app-uid', 'creator-app-uid', 'partner-app-uid']) {
      const text = testId(`manager-handoff-grant-${name}`)!.textContent
      expect(text).not.toContain(me.displayName)
      expect(text).not.toContain(me.email)
    }
    expect(testId('manager-handoff-grant-partner-app-uid')!.textContent).toContain(handoffText.issuer(OTHER_ISSUER))
    expect(testId('manager-handoff-grant-adopted-app-uid')!.textContent).toContain(handoffText.issuer(ISSUER))
    await choose('partner-app-uid', 'sato@example.com')
    expect(testId('manager-handoff-confirm-line', dialog()!)!.textContent)
      .toBe(handoffText.confirmLine(handoffText.identity(me.subject, OTHER_ISSUER), 'sato@example.com', handoffText.identity('sub-sato', ISSUER)))
    await click(submit())
    expect(puts[0]!.body).toMatchObject({ bindingUid: 'binding-partner', previous: { issuer: OTHER_ISSUER, subject: me.subject } })
    // Another issuer's grant moved: the caller's own assignment stays and so does their access.
    expect(testId('manager-handoff-kept')).not.toBeNull()
    expect(testId('manager-handoff-grant-adopted-app-uid')).not.toBeNull()
  })
})

describe('the successor is found by one exact email and confirmed before anything is sent', () => {
  test('a name or a part of an address cannot be searched', async () => {
    await render()
    await click(testId('manager-handoff-start-adopted-app-uid')!)
    for (const partial of ['佐藤 花子', 'sato', 'sato@example']) {
      await type(partial)
      expect(searchButton().disabled).toBe(true)
    }
    await type('sato@example.com')
    expect(searchButton().disabled).toBe(false)
    expect(candidateQueries).toEqual([])
  })

  test('the current admin and other admins cannot be chosen; sending needs the confirmation naming both identities', async () => {
    await render()
    await click(testId('manager-handoff-start-adopted-app-uid')!)
    await find(me.email)
    expect(radio(me.email).disabled).toBe(true)
    await find('tanaka@example.com')
    expect(radio('tanaka@example.com').disabled).toBe(true)
    await find('sato@example.com')
    expect(radios()).toHaveLength(1)
    await click(radio('sato@example.com'))
    expect(testId('manager-handoff-confirm-line', dialog()!)!.textContent)
      .toBe(handoffText.confirmLine(own(), 'sato@example.com', handoffText.identity('sub-sato', ISSUER)))
    expect(submit().disabled).toBe(true)
    await click(dialog()!.querySelector<HTMLElement>('#manager-handoff-confirm')!)
    expect(submit().disabled).toBe(false)
    expect(submit().textContent).toBe('sato@example.com に引き継ぐ')
    expect(puts).toEqual([])
  })
})

describe('the scoped list is read again before sending', () => {
  test('losing project.manage while the dialog is open closes it and sends nothing', async () => {
    await render()
    await choose('adopted-app-uid', 'sato@example.com')
    manages = false
    await act(async () => { await client.refetchQueries({ queryKey: ['manager-transfer'] }) })
    await settle()
    expect(dialog()).toBeNull()
    expect(testId('manager-handoff-stopped')!.textContent).toBe(handoffText.stoppedAuthority)
    expect(testId('manager-handoff-not-manager')).not.toBeNull()
    expect(puts).toEqual([])
  })

  test('losing project.manage between choosing and confirming sends nothing', async () => {
    await render()
    await choose('adopted-app-uid', 'sato@example.com')
    manages = false
    await click(submit())
    expect(puts).toEqual([])
    expect(dialog()).toBeNull()
    expect(testId('manager-handoff-stopped')!.textContent).toBe(handoffText.stoppedAuthority)
  })

  test('an assignment changed since it was chosen sends nothing', async () => {
    await render()
    await choose('adopted-app-uid', 'sato@example.com')
    bindings[0]!.resourceVersion++
    await click(submit())
    expect(puts).toEqual([])
    expect(dialog()).toBeNull()
    expect(testId('manager-handoff-stopped')!.textContent).toBe(handoffText.stoppedChanged)
  })
})

describe('the read-back says what happened', () => {
  test('handing over your own assignment: the binding moves, and you can no longer manage the app', async () => {
    await render()
    await choose('adopted-app-uid', 'sato@example.com')
    await click(submit())
    expect(puts).toEqual([{
      name: 'adopted-app-uid',
      body: {
        projectUid: 'project-uid', applicationUid: 'app-uid', bindingUid: 'binding-own', resourceVersion: '7',
        previous: { issuer: ISSUER, subject: me.subject }, successor: { issuer: ISSUER, subject: 'sub-sato' },
      },
    }])
    expect(dialog()).toBeNull()
    const result = testId('manager-handoff-result')!
    expect(section().textContent).toContain(handoffText.done('sato@example.com'))
    // The admin list is refused once the caller's authority is gone: the new admin is not claimed as read.
    expect(result.textContent).toContain(handoffText.unreadable)
    expect(testId('manager-handoff-lost')!.textContent).toBe(handoffText.lost)
    expect(result.textContent).toContain(handoffText.previousInherited(own()))
    expect(testId('manager-handoff-grants')).toBeNull()
    expect(testId('manager-handoff-not-manager')).toBeNull()
  })

  test("handing over someone else's assignment: the new admin is read back and you keep managing", async () => {
    await render()
    await choose('creator-app-uid', 'sato@example.com')
    await click(submit())
    expect(testId('manager-handoff-result')!.textContent).toContain(handoffText.confirmed('sato@example.com'))
    expect(testId('manager-handoff-lost')).toBeNull()
    expect(testId('manager-handoff-grant-creator-app-uid')!.textContent).toContain('sub-sato')
  })

  test('a read lagging behind the transfer stays unresolved until Reload shows the successor; nothing is sent again', async () => {
    await render()
    lagAfterTransfer = true
    await choose('creator-app-uid', 'sato@example.com')
    await click(submit())
    expect(testId('manager-handoff-result')!.textContent).toContain(handoffText.notReflected('sato@example.com'))
    // A Reload that cannot read keeps the earlier, unresolved answer.
    failNextRead = true
    await click(testId('manager-handoff-reread')!)
    expect(testId('manager-handoff-result')!.textContent).toContain(handoffText.notReflected('sato@example.com'))
    expect(testId('manager-handoff-reread-failed')).not.toBeNull()
    await click(testId('manager-handoff-reread')!)
    expect(testId('manager-handoff-result')!.textContent).toContain(handoffText.confirmed('sato@example.com'))
    expect(testId('manager-handoff-reread-failed')).toBeNull()
    expect(testId('manager-handoff-reread')).toBeNull()
    expect(puts).toHaveLength(1)
  })

  test('an unreadable transfer answer stays unconfirmed until a read settles it; nothing is sent again', async () => {
    await render()
    garbleTransfer = true
    await choose('creator-app-uid', 'sato@example.com')
    await click(submit())
    const check = () => [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === text.unconfirmed.confirm)!
    expect(check()).toBeDefined()
    expect(testId('manager-handoff-result')).toBeNull()
    failNextRead = true
    await click(check())
    expect(check()).toBeDefined()
    expect(testId('manager-handoff-check-failed')).not.toBeNull()
    expect(testId('manager-handoff-result')).toBeNull()
    await click(check())
    expect(check()).toBeUndefined()
    expect(testId('manager-handoff-result')!.textContent).toContain(handoffText.confirmed('sato@example.com'))
    expect(section().textContent).toContain(handoffText.done('sato@example.com'))
    expect(puts).toHaveLength(1)
  })

  test('a stale binding hands over nothing and the admins are read again', async () => {
    await render()
    refuse = 412
    await choose('adopted-app-uid', 'sato@example.com')
    const before = optionReads
    await click(submit())
    expect(puts).toHaveLength(1)
    expect(dialog()).toBeNull()
    expect(testId('manager-handoff-stale')!.textContent).toBe(handoffText.stale)
    expect(testId('manager-handoff-result')).toBeNull()
    expect(optionReads).toBeGreaterThan(before + 1)
    expect(testId('manager-handoff-grant-adopted-app-uid')).not.toBeNull()
  })
})

describe("a listing hands over only its own bound Application's admin", () => {
  test('a stack naming another Application than the listing is bound to offers no handover', () => {
    expect(handoffTarget('orders', 'invoices')).toEqual({ kind: 'mismatch' })
    expect(handoffTarget('orders', 'orders')).toEqual({ kind: 'application', application: 'orders' })
    // A listing without a bound Application follows its stack; without a stack there is nothing to hand over.
    expect(handoffTarget(undefined, 'orders')).toEqual({ kind: 'application', application: 'orders' })
    expect(handoffTarget('orders', undefined)).toBeUndefined()
  })
})
