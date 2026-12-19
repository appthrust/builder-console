// The build route's engine selection (routes/build.tsx loader + view) over a
// memory router, the real queries/gateway/contracts and the in-memory mocks:
// every open asks the resolver; a console-v1 session opens with the new engine
// whatever the new-session flag or this tab's storage says; legacy drafts open
// as before; a failed resolution never falls back to the legacy engine.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { buildSessionsApi } from '../api/build-sessions'
import { buildKeys } from '../api/queries/build'
import { aiText } from '../features/build/ai-access'
import { groupsContract } from '../api/contracts/console/groups'
import { meContract } from '../api/contracts/console/me'
import { consoleKeys } from '../api/queries/console'
import { queryClient as appQueryClient } from '../api/queries/shared'
import { sessionExpiryStore } from '../api/session-expiry'
import { createConsoleMockFetch, resetMocks, type ConsoleMockFetch } from '../api/testing/console-mock-fetch'
import { createTestGateway } from '../api/testing/gateway'
import { platformRoutes } from '../dev/mock-platform'
import { startConsoleBuild } from '../features/build/entry'
import { initialSession, saveBuildSession } from '../features/build/session'
import { buildCopy } from '../model/build/copy'
import { text as appText } from '../features/app/copy'
import { hasCreatedAppAccess } from '../features/create/access'
import { setLanguage } from '../shell/language'
import { UnsavedChangesProvider } from '../ui/use-unsaved-changes-guard'
import { preserveLanguage } from '../../test/language'
import { BuildRouteView, loadBuildRoute } from './build'

const RESOLVE = /^\/api\/console\/v1\/build-sessions\/resolve\?/
let mock: ConsoleMockFetch
let mounted: { root: Root; container: HTMLDivElement; client: QueryClient }[] = []
const originalFetch = globalThis.fetch
const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
const restore: (() => void)[] = []

beforeEach(async () => {
  restore.push(preserveLanguage())
  setLanguage('ja')
  await resetMocks()
  mock = createConsoleMockFetch()
  globalThis.fetch = mock.fetch as typeof globalThis.fetch
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: window.sessionStorage })
  window.sessionStorage.clear()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  restore.push(() => warn.mockRestore())
  // Radix RadioGroup (the console page's publish audience) checks `closest('form') instanceof HTMLFormElement`.
  const form = Object.getOwnPropertyDescriptor(globalThis, 'HTMLFormElement')
  Object.defineProperty(globalThis, 'HTMLFormElement', { configurable: true, value: window.HTMLFormElement })
  restore.push(() => form ? Object.defineProperty(globalThis, 'HTMLFormElement', form) : Reflect.deleteProperty(globalThis, 'HTMLFormElement'))
  const url = new URL('/api/v1/__mock/codex', 'http://mock.test')
  await platformRoutes(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ available: true }) }), url)
})

afterEach(async () => {
  for (const { root, container, client } of mounted) {
    await act(async () => { root.unmount() })
    container.remove()
    client.clear()
  }
  mounted = []
  globalThis.fetch = originalFetch
  await act(async () => { sessionExpiryStore.setState(() => false) })
  window.sessionStorage.clear()
  if (storageDescriptor) Object.defineProperty(globalThis, 'sessionStorage', storageDescriptor)
  else Reflect.deleteProperty(globalThis, 'sessionStorage')
  for (const undo of restore.splice(0).reverse()) undo()
})

async function settle(rounds = 12) {
  for (let tick = 0; tick < rounds; tick++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

/** Opens `/-/build/{draftId}` in a fresh page (a reload): new query cache and router, the same tab storage. */
async function open(draftId: string) {
  const client = new QueryClient({ defaultOptions: { queries: { ...appQueryClient.getDefaultOptions().queries, retryDelay: 0, refetchInterval: false } } })
  const gateway = createTestGateway({ consoleFetch: (path, init) => mock.fetch(path, init) })
  const [me, groups] = await Promise.all([gateway.console(meContract, undefined), gateway.console(groupsContract, undefined)])
  client.setQueryData(consoleKeys.me, me)
  client.setQueryData(consoleKeys.groups, groups)
  const rootRoute = createRootRoute({ component: () => <UnsavedChangesProvider><Outlet /></UnsavedChangesProvider> })
  const buildRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/-/build/$draftId',
    loader: ({ params }) => loadBuildRoute(client, params.draftId),
    component: function BuildRoute() {
      return <BuildRouteView draftId={buildRoute.useParams().draftId} loaded={buildRoute.useLoaderData()} />
    },
    notFoundComponent: () => <p data-testid="not-found" />,
    errorComponent: () => <p data-testid="route-error" />,
  })
  const router = createRouter({ routeTree: rootRoute.addChildren([buildRoute]), history: createMemoryHistory({ initialEntries: [`/-/build/${draftId}`] }) })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  mounted.push({ root, container, client })
  await act(async () => { root.render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>) })
  await settle()
  return container
}

const engineOf = (container: HTMLElement) => {
  const page = container.querySelector('[data-testid="build-session"]')
  return page ? page.getAttribute('data-engine') ?? 'platform-v1' : undefined
}

async function legacyDraft() {
  const url = new URL('/api/v1/projects/commerce/application-drafts', 'http://mock.test')
  const response = await platformRoutes(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: '見積を管理するアプリ', title: '見積を管理' }) }), url)
  return ((await response!.json()) as { resource: { id: string } }).resource.id
}

const draftReads = (draftId: string) => mock.count('GET', new RegExp(`/application-drafts/${draftId}$`))

test('a scoped private plan never acquires a publish destination from the create catalog', async () => {
  const draftId = await legacyDraft()
  const path = `/api/v1/projects/commerce/application-drafts/${draftId}`
  await mock.fetch(`${path}/creation-plan-generations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  for (let i = 0; i < 4; i++) await mock.fetch('/api/v1/__mock/advance', { method: 'POST' })
  await mock.fetch('/api/v1/__mock/stored-plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draftId, mode: 'unpublished' }) })
  mock.rewrites.push({ method: 'GET', path: new RegExp(`${path}$`), once: false, body: (value) => ({ ...value, scopedAI: true }) })
  const page = await open(draftId)
  expect(page.textContent).toContain(aiText.privatePlan)
  expect(mock.count('PATCH', new RegExp(`${path}$`))).toBe(0)
})

test('a database hold keeps a completed scoped implementation unpublished and prevents an automatic restart', async () => {
  const id = await legacyDraft()
  const path = `/api/v1/projects/commerce/application-drafts/${id}`
  mock.rewrites.push({ method: 'GET', path: new RegExp(`${path}$`), once: false, body: (draft) => ({
    ...draft, phase: 'created', scopedAI: true, holdReason: 'DatabaseMigrationPending',
    createdApplicationId: 'mitsumori', createdApplicationStackId: 'mitsumori',
    implementationRuns: [{
      id: 'initial', status: 'succeeded', taskIds: ['first'], startedAt: '2026-11-13T00:00:00Z', devWorkspaceId: '',
      tasks: [{ id: 'first', title: '見積一覧', status: 'done' }],
    }],
  }) })
  const page = await open(id)
  expect(page.textContent).toContain(aiText.hold.DatabaseMigrationPending)
  expect(page.querySelector('[data-testid="build-state"] [data-status="live"]')).toBeNull()
  expect(page.querySelector('[data-testid="build-outcome"]')).toBeNull()
  expect(page.querySelector('#build-reply')).toBeNull()
  expect(mock.requests.filter((request) => request.method !== 'GET')).toEqual([])
})

const PUBLISHES = /^\/api\/v1\/projects\/commerce\/publishes$/
const post = (path: string, body: unknown) => mock.fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const firstUrlButton = (page: HTMLElement) => [...page.querySelectorAll('button')].find((button) => button.textContent === aiText.firstUrl.action)
const firstUrlState = (page: HTMLElement) => page.querySelector('[data-testid="first-url"]')?.getAttribute('data-state') ?? undefined

/**
 * A finished scoped AI creation of `mitsumori` (its creator, a Team Viewer, made it): the draft names the created
 * application and stack, and its first implementation run is done. `developer` grants that person the app's management.
 */
async function scopedCreation({ developer, published = false }: { developer: boolean; published?: boolean }) {
  const id = await legacyDraft()
  if (!published) await post('/api/v1/__mock/unpublish', { app: 'mitsumori' })
  await post('/api/v1/__mock/role', { role: 'Viewer' })
  await post('/api/console/__mock/caller', { personId: 'p-yamada', role: 'Viewer' })
  if (developer) await post('/api/v1/__mock/adoption', { developer: { app: 'mitsumori', personId: 'p-yamada' } })
  mock.rewrites.push({ method: 'GET', path: new RegExp(`/application-drafts/${id}$`), once: false, body: (draft) => ({
    ...draft, phase: 'created', scopedAI: true, createdApplicationId: 'mitsumori', createdApplicationStackId: 'mitsumori',
    implementationRuns: [{
      id: 'initial', status: 'succeeded', taskIds: ['first'], startedAt: '2026-11-13T00:00:00Z', devWorkspaceId: '',
      tasks: [{ id: 'first', title: '見積一覧', status: 'done' }],
    }],
  }) })
  return id
}

test('the creator who manages a finished scoped app prepares one sign-in URL on the standard domain, and it is called working only once served', async () => {
  const id = await scopedCreation({ developer: true })
  const page = await open(id)
  expect(page.textContent).toContain(aiText.privateBuild)
  expect(firstUrlState(page)).toBe('offer')
  // Nothing is prepared on its own.
  expect(mock.count('POST', PUBLISHES)).toBe(0)
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  const sent = mock.requests.filter((request) => request.method === 'POST' && PUBLISHES.test(request.path))
  expect(sent).toHaveLength(1)
  expect(sent[0]!.idempotencyKey).toMatch(new RegExp(`^build-first-url-${id}-mitsumori-[a-z0-9-]+-commerce\\.appthrust\\.test$`))
  // Accepted is not serving: the sign-in policy is still being applied on the first read back.
  expect(firstUrlState(page)).toBe('preparing')
  expect(firstUrlButton(page)).toBeUndefined()
  expect(page.querySelector('a[href="https://mitsumori.commerce.appthrust.test/"]')).toBeNull()
  expect(page.querySelector('[data-testid="build-state"]')!.textContent).toBe(aiText.unpublished)
  await refetchPublishes()
  expect(firstUrlState(page)).toBe('ready')
  // The URL is the application's ID under the Project's standard domain; the page no longer calls the app unpublished.
  expect(page.querySelector('a[href="https://mitsumori.commerce.appthrust.test/"]')).not.toBeNull()
  expect(page.querySelector('[data-testid="build-state"]')!.textContent).toBe(aiText.signedInOnly)
  expect(page.textContent).toContain(aiText.privateBuildWithUrl)
  expect(page.textContent).not.toContain(aiText.privateBuild)
  expect(mock.count('POST', PUBLISHES)).toBe(1)
})

const refetchPublishes = async () => {
  await act(async () => { await mounted[0]!.client.refetchQueries({ queryKey: ['publishes', 'commerce'], exact: true }) })
  await settle()
}

/** Rewrites the created app's publish in every later inventory read. */
const rewritePublish = (change: (publish: Record<string, unknown>) => Record<string, unknown>) => mock.rewrites.push({
  method: 'GET', path: PUBLISHES, once: false,
  body: (wire) => ({ ...wire, data: (wire.data as Record<string, unknown>[]).map((publish) => publish.applicationId === 'mitsumori' ? change(publish) : publish) }),
})

for (const variant of [
  { name: 'not served (serving: false)', change: (publish: Record<string, unknown>) => ({ ...publish, serving: false, servingReason: 'NotEstablished' }) },
  { name: 'served without a passed running access check', change: (publish: Record<string, unknown>) => ({ ...publish, runningAccessCheck: { state: 'unverified', reason: 'NoReceipt', servingVersions: [] } }) },
  { name: 'served at another origin', change: (publish: Record<string, unknown>) => ({ ...publish, publicUrl: 'https://mitsumori.elsewhere.test/' }) },
  { name: 'served below another path', change: (publish: Record<string, unknown>) => ({ ...publish, publicUrl: 'https://mitsumori.commerce.appthrust.test/admin' }) },
  { name: 'served with userinfo', change: (publish: Record<string, unknown>) => ({ ...publish, publicUrl: 'https://user@mitsumori.commerce.appthrust.test/' }) },
]) {
  test(`a first URL ${variant.name} is never called working or linked, and the app stays unpublished`, async () => {
    const id = await scopedCreation({ developer: true })
    const page = await open(id)
    await act(async () => { firstUrlButton(page)!.click() })
    await settle()
    rewritePublish(variant.change)
    await refetchPublishes()
    await refetchPublishes()
    expect(firstUrlState(page)).toBe('preparing')
    expect(page.querySelector('a[href^="https://mitsumori."]')).toBeNull()
    expect(page.querySelector('[data-testid="build-state"]')!.textContent).toBe(aiText.unpublished)
    expect(page.textContent).toContain(aiText.privateBuild)
  })
}

test('a standard URL reported without its trailing slash is the same root and works', async () => {
  const id = await scopedCreation({ developer: true })
  const page = await open(id)
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  rewritePublish((publish) => ({ ...publish, publicUrl: 'https://mitsumori.commerce.appthrust.test' }))
  await refetchPublishes()
  expect(firstUrlState(page)).toBe('ready')
  expect(page.querySelector('a[href="https://mitsumori.commerce.appthrust.test/"]')).not.toBeNull()
})

test('an access marker without proof of a conventional creation never runs a write, before or after the first URL', async () => {
  // An older build stored this marker for the app; it does not prove a conventional creation queued it.
  const marker = 'builder-console:create-access:a-mitsumori'
  sessionStorage.setItem(marker, 'pending')
  const id = await scopedCreation({ developer: true })
  const page = await open(id)
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  await refetchPublishes()
  expect(firstUrlState(page)).toBe('ready')
  expect(hasCreatedAppAccess('a-mitsumori')).toBe(false)
  expect(sessionStorage.getItem(marker)).toBeNull()
  expect(mock.requests.filter((request) => request.method === 'PUT' && /\/publishes\/[^/]+\/access$/.test(request.path))).toEqual([])
})

const DOMAINS = /^\/api\/v1\/projects\/commerce\/domains$/
const domainRow = (name: string, extra: Record<string, unknown> = {}) => ({ id: name, name, source: 'seed', usableForPublish: true, publishDnsManaged: true, ...extra })
/** Builder Console's own URL: Platform issued it under the Project base domain and says so. */
const consoleHostname = (parent: string) => domainRow(`console.${parent}`, { source: 'projectHostname', parentDomainId: parent, usableForPublish: false })

for (const scenario of [
  { name: 'two publish-ready seeds without evidence of the Project base', rows: [domainRow('commerce.a.test'), domainRow('commerce.z.test')] },
  { name: 'hostnames naming different Project bases', rows: [domainRow('commerce.a.test'), domainRow('commerce.z.test'), consoleHostname('commerce.a.test'), consoleHostname('commerce.z.test')] },
  { name: 'the Project base still pending beside another ready seed', rows: [domainRow('commerce.a.test'), domainRow('commerce.z.test', { usableForPublish: false, publishUnavailableReason: 'ProjectGatewayPending' })] },
  { name: 'the named Project base still pending beside another ready seed', rows: [domainRow('commerce.a.test'), consoleHostname('commerce.z.test'), domainRow('commerce.z.test', { usableForPublish: false, publishUnavailableReason: 'ProjectGatewayPending' })] },
]) {
  test(`no first URL is offered with ${scenario.name}`, async () => {
    const id = await scopedCreation({ developer: true })
    mock.rewrites.push({ method: 'GET', path: DOMAINS, once: false, body: () => ({ data: scenario.rows, meta: { total: scenario.rows.length } }) })
    const page = await open(id)
    expect(page.textContent).toContain(aiText.privateBuild)
    expect(firstUrlButton(page)).toBeUndefined()
    expect(mock.count('POST', PUBLISHES)).toBe(0)
  })
}

test('the Project base named by its issued hostnames is used, not the first publish-ready seed', async () => {
  const id = await scopedCreation({ developer: true })
  const rows = [domainRow('commerce.a.test'), consoleHostname('commerce.z.test'), domainRow('commerce.z.test')]
  mock.rewrites.push({ method: 'GET', path: DOMAINS, once: false, body: () => ({ data: rows, meta: { total: rows.length } }) })
  const page = await open(id)
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  const sent = mock.requests.filter((request) => request.method === 'POST' && PUBLISHES.test(request.path))
  expect(sent.map((request) => request.idempotencyKey)).toEqual([expect.stringMatching(/-commerce\.z\.test$/)])
  await refetchPublishes()
  expect(firstUrlState(page)).toBe('ready')
  expect(page.querySelector('a[href="https://mitsumori.commerce.z.test/"]')).not.toBeNull()
})

test('a failed refresh of the draft itself withdraws the offer', async () => {
  const id = await scopedCreation({ developer: true })
  const page = await open(id)
  expect(firstUrlState(page)).toBe('offer')
  // Answered and not retried (a 5xx is retried for seconds; a 401/403/404 or coded 503 hides the draft instead).
  mock.rewrites.unshift({ method: 'GET', path: new RegExp(`/application-drafts/${id}$`), once: false, response: () => Response.json({ error: { code: 'conflict', message: 'draft changed' } }, { status: 409 }) })
  await act(async () => { await mounted[0]!.client.refetchQueries({ queryKey: buildKeys.draft('commerce', id), exact: true }) })
  await settle()
  expect(page.querySelector('[data-testid="build-session"]')).not.toBeNull()
  expect(firstUrlButton(page)).toBeUndefined()
  expect(firstUrlState(page)).toBeUndefined()
  expect(mock.count('POST', PUBLISHES)).toBe(0)
})

test('a working first URL is not claimed from a failed inventory refresh', async () => {
  const id = await scopedCreation({ developer: true })
  const page = await open(id)
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  await refetchPublishes()
  expect(firstUrlState(page)).toBe('ready')
  mock.rewrites.push({ method: 'GET', path: PUBLISHES, once: false, response: () => Response.json({ error: { code: 'unavailable', message: 'try again later' } }, { status: 503 }) })
  await refetchPublishes()
  expect(firstUrlState(page)).toBeUndefined()
  expect(page.querySelector('a[href^="https://mitsumori."]')).toBeNull()
  expect(page.querySelector('[data-testid="build-state"]')!.textContent).toBe(aiText.unpublished)
})

for (const scenario of [
  { name: 'without management of the created app', developer: false, published: false },
  { name: 'when the created app is already published', developer: true, published: true },
]) {
  test(`a finished scoped app stays private ${scenario.name}: no URL is offered or sent`, async () => {
    const id = await scopedCreation(scenario)
    const page = await open(id)
    expect(page.textContent).toContain(aiText.privateBuild)
    expect(firstUrlButton(page)).toBeUndefined()
    expect(firstUrlState(page)).toBeUndefined()
    expect(mock.count('POST', PUBLISHES)).toBe(0)
  })
}

test('an unknown outcome is read back before the same request, with the same key, is offered again', async () => {
  const id = await scopedCreation({ developer: true })
  const page = await open(id)
  mock.rewrites.push({ method: 'POST', path: PUBLISHES, once: true, response: () => Response.json({ error: { code: 'unavailable', message: 'try again later' } }, { status: 503 }) })
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  expect(firstUrlState(page)).toBe('unconfirmed')
  expect(firstUrlButton(page)).toBeUndefined()
  const confirm = [...page.querySelectorAll('button')].find((button) => button.textContent === appText.unconfirmed.confirm)!
  await act(async () => { confirm.click() })
  await settle()
  expect(firstUrlState(page)).toBe('offer')
  await act(async () => { firstUrlButton(page)!.click() })
  await settle()
  const keys = mock.requests.filter((request) => request.method === 'POST' && PUBLISHES.test(request.path)).map((request) => request.idempotencyKey)
  expect(keys).toHaveLength(2)
  expect(keys[1]).toBe(keys[0])
  expect(firstUrlState(page)).toBe('preparing')
})

test('a denied refresh forgets the last conversation, not just the controls, and a saved tab cannot reopen it', async () => {
  const id = await legacyDraft()
  const path = new RegExp(`/application-drafts/${id}$`)
  const page = await open(id)
  const client = mounted[0]!.client
  const key = buildKeys.draft('commerce', id)
  expect(page.querySelector('[role="log"]')).not.toBeNull()
  mock.rewrites.push({ method: 'GET', path, once: false, response: () => Response.json({ error: { code: 'not_found', message: 'hidden' } }, { status: 404 }) })
  await act(async () => { await client.refetchQueries({ queryKey: key, exact: true }) })
  await settle()
  expect(page.querySelector('[role="log"]')).toBeNull()
  expect(page.textContent).toContain(aiText.denied)
  expect(client.getQueryData(key)).toBeUndefined()
  expect(sessionStorage.getItem(`builder-console:build:${id}`)).toBeNull()
  await act(async () => { await expect(loadBuildRoute(client, id)).rejects.toMatchObject({ isNotFound: true }) })
  await settle()
})

test('a legacy draft opens with the legacy engine and its Platform conversation, as before', async () => {
  const draftId = await legacyDraft()
  const page = await open(draftId)
  expect(engineOf(page)).toBe('platform-v1')
  expect(page.querySelector('[data-testid="build-session"]')!.getAttribute('data-stage')).toBe('ask')
  expect(mock.count('GET', RESOLVE)).toBe(1)
  expect(draftReads(draftId)).toBeGreaterThan(0)
  expect(mock.requests.filter((item) => item.path.startsWith('/api/console/v1/') && !RESOLVE.test(item.path))).toEqual([])
  // The legacy flow still sends its hidden opening turn to Platform.
  expect(mock.count('POST', new RegExp(`/application-drafts/${draftId}/conversation-turns$`))).toBe(1)
})

test('a console-v1 session opens with the new engine on every open; the flag, reloads and tab storage do not change it', async () => {
  // Created while the flag was on; the route never reads the flag, so turning it off cannot change this.
  const { id: draftId } = await startConsoleBuild('点検を記録するアプリ', 'g-team-a')
  // A legacy tab record for the same draft id must not pull it into the legacy engine.
  saveBuildSession(draftId, initialSession({ baseIntent: '点検を記録するアプリ', projectId: 'commerce', ownerSubject: 'sub-yamada', groupId: 'g-team-a' }))
  const first = await open(draftId)
  expect(engineOf(first)).toBe('console-v1')
  expect(draftReads(draftId)).toBe(0)
  expect(first.querySelector('h1')!.textContent).toBe('点検を記録するアプリ')

  window.sessionStorage.clear()
  const reloaded = await open(draftId)
  expect(engineOf(reloaded)).toBe('console-v1')
  expect(mock.count('GET', RESOLVE)).toBe(2)
  expect(draftReads(draftId)).toBe(0)
  // The legacy writer never runs for it: no Platform conversation turn, no draft update.
  expect(mock.requests.filter((item) => item.method !== 'GET' && item.path.includes(`/application-drafts/${draftId}`))).toEqual([])
})

test('the console page shows the server turns and requests a plan with its typed action', async () => {
  const { id: draftId } = await startConsoleBuild('点検を記録するアプリ', 'g-team-a')
  const resolved = await buildSessionsApi.resolve(draftId)
  const sessionId = resolved.engine === 'console-v1' ? resolved.sessionId : ''
  // The server answers the opening turn before the page opens, so nothing is running.
  const opening = (await buildSessionsApi.get(sessionId)).activeTurnId!
  for (let step = 0; step < 3; step++) await buildSessionsApi.getTurn(sessionId, opening)
  const page = await open(draftId)
  const log = page.querySelector('[role="log"]')!.textContent
  expect(log).toContain('点検を記録するアプリ')
  expect(log).toContain('ご質問の点を確認しました。')
  const plan = [...page.querySelectorAll('button')].find((button) => button.textContent === buildCopy.questions.kickoffReply)!
  expect(plan.disabled).toBe(false)
  await act(async () => { plan.click() })
  await settle()
  const turns = await buildSessionsApi.allTurns(sessionId)
  expect(turns.map((turn) => turn.kind)).toEqual(['conversation', 'request_plan'])
  expect(mock.count('POST', new RegExp(`/build-sessions/${sessionId}/turns$`))).toBe(1)
})

test('a failed resolution (401, 403, 503) is an error or a retry, never the legacy engine', async () => {
  const { id: draftId } = await startConsoleBuild('点検を記録するアプリ', 'g-team-a')
  // The router reports the loader's rejection to the console; that is the expected error path here.
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  restore.push(() => logged.mockRestore())
  mock.rewrites.push({ method: 'GET', path: RESOLVE, once: true, response: () => new Response(null, { status: 401 }) })
  const expired = await open(draftId)
  expect(engineOf(expired)).toBeUndefined()
  expect(sessionExpiryStore.state).toBe(true)
  expect(draftReads(draftId)).toBe(0)
  await act(async () => { sessionExpiryStore.setState(() => false) })

  mock.rewrites.push({ method: 'GET', path: RESOLVE, once: true, response: () => Response.json({ error: 'forbidden', message: 'not allowed' }, { status: 403 }) })
  const forbidden = await open(draftId)
  expect(engineOf(forbidden)).toBeUndefined()
  expect(forbidden.querySelector('[data-testid="route-error"]')).not.toBeNull()

  // An unavailable resolver is retried (rollout, database blip); meanwhile nothing opens the draft another way.
  mock.rewrites.push({ method: 'GET', path: RESOLVE, once: true, response: () => Response.json({ error: 'service_unavailable', message: 'database unavailable' }, { status: 503 }) })
  const unavailable = await open(draftId)
  expect(engineOf(unavailable)).toBeUndefined()
  expect(draftReads(draftId)).toBe(0)

  expect(engineOf(await open(draftId))).toBe('console-v1')
})

test('an unknown draft is not found', async () => {
  const page = await open('draft-missing')
  expect(page.querySelector('[data-testid="not-found"]')).not.toBeNull()
})
