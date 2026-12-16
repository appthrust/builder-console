// アプリの管理者 over the real page, queries, gateway, transport and the published
// Platform contract against the in-memory mocks (src/dev/mock-application-adoption.ts;
// a fixture, not integration evidence). One block per design decision of
// application-adoption 05 §1 "U4 の受け入れ条件": D5 (only a protected candidate is
// chosen or batched), D9 (a group is only a manual choice), D11 (409 is "割り当て済み"
// only when read back), D12 (no assign controls while coverage is unavailable),
// D13 (counts of subjects, the re-read state after 201), H4 (use-plane roles the
// assignee gains) and person resolution without identity.search.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { groupsQuery, meQuery } from '../../api/queries/console'
import { queryClient as appQueryClient } from '../../api/queries/shared'
import { createConsoleMockFetch, resetMocks, type ConsoleMockFetch } from '../../api/testing/console-mock-fetch'
import { setLanguage } from '../../shell/language'
import { preserveLanguage } from '../../../test/language'
import { AppManagersPage } from './app-managers-page'

const ISSUER = 'https://id.appthrust.test/realms/commerce'
const BINDINGS = /^\/api\/v1\/projects\/commerce\/applications\/([^/]+)\/authority-bindings$/

let mock: ConsoleMockFetch
let client: QueryClient
let root: Root | undefined
let container: HTMLDivElement
const restore: (() => void)[] = []
const originalFetch = globalThis.fetch

beforeEach(async () => {
  restore.push(preserveLanguage())
  setLanguage('ja')
  await resetMocks()
  mock = createConsoleMockFetch()
  globalThis.fetch = mock.fetch as typeof globalThis.fetch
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

async function settle(rounds = 16) {
  for (let tick = 0; tick < rounds; tick++) await act(async () => { await Bun.sleep(5) })
}

async function control(name: string, body: unknown) {
  const response = await mock.fetch(`/api/v1/__mock/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  expect(response.status).toBe(200)
}

async function renderPage() {
  client = new QueryClient({ defaultOptions: { queries: { ...appQueryClient.getDefaultOptions().queries, retry: false, refetchInterval: false, refetchOnWindowFocus: false } } })
  await Promise.all([client.fetchQuery(meQuery), client.fetchQuery(groupsQuery)])
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<QueryClientProvider client={client}><AppManagersPage /></QueryClientProvider>) })
  await settle()
}

const row = (app: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="adoption-row-${app}"]`)
  if (!found) throw new Error(`no row ${app}`)
  return found
}
const buttons = (scope: ParentNode = document.body) => [...scope.querySelectorAll('button')]
function button(name: string | RegExp, scope: ParentNode = document.body): HTMLButtonElement {
  const found = buttons(scope).find((item) => (typeof name === 'string' ? item.textContent?.trim() === name : name.test(item.textContent ?? '')))
  if (!found) throw new Error(`no button ${String(name)}`)
  return found
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const radios = () => [...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')]
const radio = (title: RegExp) => {
  const found = radios().find((item) => title.test(item.textContent ?? ''))
  if (!found) throw new Error(`no radio ${String(title)}`)
  return found
}
const checked = () => radios().filter((item) => item.getAttribute('aria-checked') === 'true').map((item) => item.textContent)

async function click(target: HTMLElement) {
  await act(async () => { target.click() })
  await settle()
}
const openAssign = (app: string) => click(button('管理者を割り当てる', row(app)))
const submitAssign = () => click(button('割り当てる', dialog()!))
const posts = () => mock.requests.filter((item) => item.method === 'POST' && BINDINGS.test(item.path)).map((item) => item.path.match(BINDINGS)![1])

/** Chooses a Platform group in the dialog's group picker, as a user does with the keyboard. */
async function chooseGroup(label: string) {
  await click(radio(/基盤のグループを選ぶ/))
  const trigger = dialog()!.querySelector<HTMLElement>('#adoption-group')!
  await act(async () => { trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event) })
  await settle()
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(label))
  if (!option) throw new Error(`no group option ${label}`)
  await act(async () => {
    option.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }) as unknown as Event)
    option.click()
  })
  await settle()
}

describe('D5: only a protected Platform candidate is chosen for the administrator', () => {
  test('the dialog pre-selects a protected candidate, and nothing for a recorded candidate or Console hints', async () => {
    await renderPage()
    await openAssign('kintai')
    expect(checked()).toEqual([expect.stringContaining('田中 美咲')])
    await click(button('キャンセル', dialog()!))
    await openAssign('nippo')
    expect(radio(/鈴木 一郎/).textContent).toContain('記録')
    expect(checked()).toEqual([])
    await click(button('キャンセル', dialog()!))
    await openAssign('kaigishitsu')
    expect(radio(/田中 美咲/)).toBeDefined()
    expect(checked()).toEqual([])
  })

  test('assign all offers and confirms only rows with a protected candidate', async () => {
    await renderPage()
    await click(button(/おすすめの相手で割り当てる/))
    // Each reviewed item is one app → subject pair (its H4 line is asserted in the H4 block).
    const items = [...dialog()!.querySelectorAll('[data-testid="adoption-bulk-list"] > li')]
    expect(items.map((item) => item.querySelector('[data-testid="adoption-bulk-pair"]')?.textContent))
      .toEqual(['勤怠申請 → 田中 美咲（保護された記録）', '経費精算 → 山田 太郎（保護された記録）'])
  })

  test('Console records are labelled as hints joined by name, not Platform facts', async () => {
    await renderPage()
    expect(row('kaigishitsu').textContent).toContain('Console の目安（アプリの名前で結んだ記録）')
  })
})

describe('D9: a Platform group is only a manual choice', () => {
  test('a group named like the department is never pre-selected; choosing it warns that every member becomes a manager', async () => {
    await renderPage()
    await openAssign('hikkoshi')
    expect(checked()).toEqual([])
    await chooseGroup('営業企画部')
    expect(dialog()!.querySelector('[data-testid="adoption-confirm-line"]')!.textContent)
      .toBe('基盤のグループ「営業企画部」に入っている全員が、このアプリの管理者になります。')
  })
})

describe('D11: 409 is "割り当て済み" only when the binding asked for is read back on the current UID and coverage is managed', () => {
  test('the same binding, subject and role, and coverage managed: 割り当て済み', async () => {
    await renderPage()
    await control('adoption', { conflict: { app: 'kintai', subject: { kind: 'User', issuer: ISSUER, subject: 'sub-tanaka' } } })
    await openAssign('kintai')
    await submitAssign()
    expect(row('kintai').querySelector('[data-testid="adoption-outcome"]')!.textContent).toBe('割り当て済みです')
  })

  test('another subject under the adoption name: the outcome is unknown', async () => {
    await renderPage()
    await control('adoption', { conflict: { app: 'kintai', subject: { kind: 'User', issuer: ISSUER, subject: 'sub-sato' } } })
    await openAssign('kintai')
    await submitAssign()
    expect(row('kintai').querySelector('[data-testid="adoption-outcome"]')!.textContent).toContain('結果が分かりません。読み込み直してください')
  })

  test('the read-back fails: the outcome is unknown', async () => {
    await renderPage()
    await control('adoption', { conflict: { app: 'kintai', subject: { kind: 'User', issuer: ISSUER, subject: 'sub-tanaka' } } })
    mock.rewrites.push({ method: 'GET', path: BINDINGS, once: true, response: () => Response.json({ error: { code: 'unavailable', message: 'down' } }, { status: 503 }) })
    await openAssign('kintai')
    await submitAssign()
    expect(row('kintai').querySelector('[data-testid="adoption-outcome"]')!.textContent).toContain('結果が分かりません。読み込み直してください')
  })

  test('the binding matches but coverage still says unmanaged (an empty group): the outcome is unknown', async () => {
    await renderPage()
    await control('adoption', { conflict: { app: 'hikkoshi', subject: { kind: 'Group', name: 'kanri-empty' } } })
    await openAssign('hikkoshi')
    await chooseGroup('営業企画部')
    await submitAssign()
    expect(row('hikkoshi').querySelector('[data-testid="adoption-outcome"]')!.textContent).toContain('結果が分かりません。読み込み直してください')
  })

  test('an unknown outcome stops assign all: later apps are not sent', async () => {
    await renderPage()
    await control('adoption', { conflict: { app: 'kintai', subject: { kind: 'User', issuer: ISSUER, subject: 'sub-sato' } } })
    await click(button(/おすすめの相手で割り当てる/))
    await click(button(/件を割り当てる/, dialog()!))
    expect(posts()).toEqual(['kintai'])
    expect(row('keihi').querySelector('[data-testid="adoption-outcome"]')).toBeNull()
  })
})

describe('D12: no assign controls while coverage is unavailable', () => {
  test('a 503 list shows no assign or assign-all control', async () => {
    await control('adoption', { coverage: 'unavailable' })
    await renderPage()
    expect(document.body.textContent).toContain('アプリの一覧をまだ全部読めていません')
    expect(buttons().filter((item) => /割り当て/.test(item.textContent ?? ''))).toEqual([])
  })

  test('coverage turning unavailable on the re-read after an assignment removes every assign control', async () => {
    await renderPage()
    await openAssign('keihi')
    await control('adoption', { coverage: 'unavailable' })
    await submitAssign()
    expect(document.body.textContent).toContain('アプリの一覧をまだ全部読めていません')
    expect(buttons().filter((item) => /割り当て/.test(item.textContent ?? ''))).toEqual([])
  })
})

describe('D13: counts of subjects that can manage, and the re-read state after 201', () => {
  test('a managed app shows the number of subjects that can manage it, not a head count', async () => {
    await renderPage()
    await click(button(/^すべて/))
    expect(row('mitsumori').textContent).toContain('管理できる相手の数: 1')
    expect(row('mitsumori').textContent).not.toContain('管理者 1 人')
  })

  test('an empty group assigned with 201 leaves the app without a manager; the page offers no second write that could only meet 409', async () => {
    await renderPage()
    await openAssign('hikkoshi')
    await chooseGroup('営業企画部')
    await submitAssign()
    expect(posts()).toEqual(['hikkoshi'])
    expect(row('hikkoshi').textContent).toContain('管理者なし')
    expect(row('hikkoshi').querySelector('[data-testid="adoption-outcome"]')!.textContent).toContain('割り当てを作りましたが、管理できる相手は増えていません')
    expect(button('管理者を割り当てる', row('hikkoshi')).disabled).toBe(true)
  })
})

describe('H4: use-plane roles the assignee gains', () => {
  test('bindings naming whoever can manage the Project are listed with their roles before assigning', async () => {
    await renderPage()
    await openAssign('kaigishitsu')
    const notice = dialog()!.querySelector('[data-testid="adoption-use-roles"]')
    expect(notice?.textContent).toContain('割り当てた相手は、このアプリの利用の設定で次の役割も得ます')
    expect(notice?.textContent).toContain('アプリを開く（app-user）')
    expect(notice?.textContent).toContain('利用の管理（access-manager）')
    await click(button('キャンセル', dialog()!))
    await openAssign('nippo')
    expect(dialog()!.querySelector('[data-testid="adoption-use-roles"]')).toBeNull()
  })

  test('assign all lists, for each reviewed app, the use-plane roles its assignee gains', async () => {
    await renderPage()
    await click(button(/おすすめの相手で割り当てる/))
    const items = [...dialog()!.querySelectorAll('[data-testid="adoption-bulk-list"] li')]
    const keihi = items.find((item) => item.textContent?.startsWith('経費精算'))
    const kintai = items.find((item) => item.textContent?.startsWith('勤怠申請'))
    expect(keihi?.querySelector('[data-testid="adoption-use-roles"]')?.textContent).toContain('アプリを開く（app-user）')
    expect(kintai?.querySelector('[data-testid="adoption-use-roles"]')).toBeNull()
    expect(button(/件を割り当てる/, dialog()!).disabled).toBe(false)
  })

  test('assign all says when an app’s use plane cannot be read', async () => {
    await control('adoption', { roleBindings: 'unavailable' })
    await renderPage()
    await click(button(/おすすめの相手で割り当てる/))
    const items = [...dialog()!.querySelectorAll('[data-testid="adoption-bulk-list"] li')]
    expect(items.map((item) => item.querySelector('[data-testid="adoption-use-roles"]')?.textContent)).toEqual([
      expect.stringContaining('利用の設定を確かめられません'),
      expect.stringContaining('利用の設定を確かめられません'),
    ])
  })

  test('an unreadable use plane is said, not taken as none', async () => {
    await control('adoption', { roleBindings: 'unavailable' })
    await renderPage()
    await openAssign('kaigishitsu')
    expect(dialog()!.querySelector('[data-testid="adoption-use-roles"]')?.textContent).toContain('利用の設定を確かめられません')
  })
})

describe('person resolution without identity.search', () => {
  test('Console people read "確かめられません" and cannot be chosen; protected candidates and manual groups still work', async () => {
    await control('adoption', { identitySearch: 'forbidden' })
    await renderPage()
    await openAssign('kaigishitsu')
    const tanaka = radio(/田中 美咲/)
    expect(tanaka.textContent).toContain('確かめられません')
    expect(tanaka.hasAttribute('disabled')).toBe(true)
    expect(radio(/基盤のグループを選ぶ/).hasAttribute('disabled')).toBe(false)
    await click(button('キャンセル', dialog()!))
    await openAssign('kintai')
    expect(checked()).toEqual([expect.stringContaining('sub-tanaka')])
    await submitAssign()
    expect(posts()).toEqual(['kintai'])
  })
})
