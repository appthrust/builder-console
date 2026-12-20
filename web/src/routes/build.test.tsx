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
import { buildKeys, capabilitiesOptions } from '../api/queries/build'
import { specSha256 } from '../api/private-plan'
import { derivedSpec } from '../model/build/private-plan'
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
import { planText } from '../features/build/private-plan/copy'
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

async function privatePlan(intent = '在庫を数えたい') {
  const url = new URL('/api/v1/projects/commerce/application-drafts', 'http://mock.test')
  const response = await platformRoutes(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent, title: '在庫', planningOnly: true }) }), url)
  return ((await response!.json()) as { resource: { id: string } }).resource.id
}
function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
  field.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event)
}
async function press(target: Element | null | undefined) {
  if (!(target instanceof window.HTMLElement)) throw new Error('missing control')
  await act(async () => { target.click() })
  await settle()
}
const buttonOf = (page: HTMLElement, label: string) => [...page.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)
function control<T extends HTMLElement>(page: HTMLElement, selector: string, kind: { new (): T; prototype: T }): T {
  const element = page.querySelector(selector)
  if (!(element instanceof kind)) throw new Error(`missing ${selector}`)
  return element
}
const writesTo = (draftId: string) => mock.requests.filter((request) => request.method !== 'GET' && request.path.includes(draftId))

test('opening a private plan reads it and starts nothing: no turn, plan, workspace or other write', async () => {
  const id = await privatePlan()
  const page = await open(id)
  expect(page.querySelector('[data-testid="private-plan"]')).not.toBeNull()
  expect(engineOf(page)).toBeUndefined()
  await settle(30)
  expect(writesTo(id)).toEqual([])
})

test('a private plan answered for someone else shows none of its words and offers no action', async () => {
  const id = await privatePlan('秘密の在庫計画')
  mock.rewrites.push({ method: 'GET', path: new RegExp(`/application-drafts/${id}$`), once: false, body: (draft) => ({ ...draft, ownerIdentity: { issuer: 'https://id.test', subject: 'someone-else', login: 'other' } }) })
  const page = await open(id)
  expect(page.textContent).toContain(planText.page.notOwner)
  expect(page.textContent).not.toContain('秘密の在庫計画')
  expect(page.querySelector('#private-plan-consult-consent')).toBeNull()
  expect(writesTo(id)).toEqual([])
})

test('each operation shows its own blocker and who acts next; a missing region or connection never reads as the caller’s permission', async () => {
  await post('/api/v1/__mock/planning', { consult: 'region', implement: 'connection' })
  const id = await privatePlan()
  const page = await open(id)
  expect(page.querySelector('[data-testid="plan-readiness-save"]')?.getAttribute('data-ready')).toBe('true')
  const consult = page.querySelector('[data-testid="plan-readiness-consult"]')?.textContent ?? ''
  const implement = page.querySelector('[data-testid="plan-readiness-implement"]')?.textContent ?? ''
  expect(consult).toContain(planText.blockers.consult.region)
  expect(consult).toContain(planText.actors.platformAdmin)
  expect(implement).toContain(planText.blockers.implement.connection)
  expect(implement).toContain(planText.actors.connectionAdmin)
  expect(`${consult}${implement}`).not.toContain(planText.blockers.implement.permission)
  expect(control(page, '#private-plan-consult-consent', window.HTMLButtonElement).disabled).toBe(true)
  expect(control(page, '#private-plan-implement-consent', window.HTMLButtonElement).disabled).toBe(true)
})

test('asking AI needs its own consent and sends exactly one turn under a kept key; nothing is planned or written', async () => {
  const id = await privatePlan()
  const page = await open(id)
  await act(async () => { typeInto(control(page, '#private-plan-question', window.HTMLTextAreaElement), '誰が使う？') })
  await settle()
  expect(buttonOf(page, planText.consult.send)?.disabled).toBe(true)
  await press(page.querySelector('#private-plan-consult-consent'))
  await press(buttonOf(page, planText.consult.send))
  const turns = mock.requests.filter((request) => request.method === 'POST' && request.path.endsWith(`${id}/conversation-turns`))
  expect(turns).toHaveLength(1)
  expect(turns[0]?.idempotencyKey).toBeTruthy()
  expect(mock.count('POST', new RegExp(`${id}/creation-plan-generations$`))).toBe(0)
  expect(mock.count('PATCH', new RegExp(`${id}$`))).toBe(0)
})

test('starting the implementation sends the approved version’s ETag, then one first plan, and the build page starts no turn of its own', async () => {
  const id = await privatePlan()
  const page = await open(id)
  await press(page.querySelector('#private-plan-implement-consent'))
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  const patches = mock.requests.filter((request) => request.method === 'PATCH' && request.path.endsWith(id))
  expect(patches).toHaveLength(1)
  expect(patches[0]?.ifMatch).toMatch(/^"[0-9a-f]{32}"$/)
  expect(patches[0]?.status).toBe(200)
  const generations = mock.requests.filter((request) => request.method === 'POST' && request.path.endsWith(`${id}/creation-plan-generations`))
  expect(generations.map((request) => request.idempotencyKey)).toEqual([`build-plan-${id}-initial-initial`])
  // Bound to the version the transition answered (the mock admits only the current one) and to the approved specification.
  expect(generations[0]?.status).toBe(202)
  expect(generations[0]?.ifMatch).toMatch(/^"[0-9a-f]{32}"$/)
  expect(generations[0]?.ifMatch).not.toBe(patches[0]?.ifMatch)
  expect(generations[0]?.body).toEqual({ expectedSpecSha256: await specSha256(derivedSpec('在庫を数えたい')) })
  expect(engineOf(page)).toBe('platform-v1')
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a plan changed after the consent is never started: Platform refuses the stale version and the owner is asked again', async () => {
  const id = await privatePlan()
  const page = await open(id)
  await press(page.querySelector('#private-plan-implement-consent'))
  // Another tab saves new words meanwhile; this page has not read them yet.
  await platformRoutes(new Request(new URL(`/api/v1/projects/commerce/application-drafts/${id}`, 'http://mock.test'), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: '在庫と棚卸し' }),
  }), new URL(`/api/v1/projects/commerce/application-drafts/${id}`, 'http://mock.test'))
  await press(buttonOf(page, planText.implement.start))
  await settle(20)
  expect(mock.requests.filter((request) => request.method === 'PATCH' && request.path.endsWith(id)).map((request) => request.status)).toEqual([412])
  expect(mock.count('POST', new RegExp(`${id}/creation-plan-generations$`))).toBe(0)
  expect(page.querySelector('[data-testid="private-plan"]')).not.toBeNull()
  expect(page.textContent).toContain(planText.implement.changed)
  expect(control(page, '#private-plan-implement-consent', window.HTMLButtonElement).getAttribute('data-state')).toBe('unchecked')
})

const draftPath = (id: string) => new URL(`/api/v1/projects/commerce/application-drafts/${id}`, 'http://mock.test')
/** Another client (an API caller, another tab) writes the plan unconditionally. */
const writeElsewhere = (id: string, change: Record<string, unknown>) =>
  platformRoutes(new Request(draftPath(id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) }), draftPath(id))
const generationsOf = (id: string) => mock.requests.filter((request) => request.method === 'POST' && request.path.endsWith(`${id}/creation-plan-generations`))

test('the private plan page scrolls inside the workspace shell, so its consents and actions stay reachable', async () => {
  const page = await open(await privatePlan())
  const scroller = page.querySelector('[data-testid="private-plan-scroll"]')
  expect(scroller?.className).toContain('overflow-y-auto')
  expect(scroller?.className).toContain('min-h-0')
  expect(scroller?.querySelector('#private-plan-implement-consent')).not.toBeNull()
})

test('a specification and an architecture written apart from the words are shown with each consent that sends them', async () => {
  const id = await privatePlan()
  await writeElsewhere(id, { specMarkdown: '# 仕様\n顧客の住所も扱う', architectureMarkdown: '# 構成\n外部 CRM と連携' })
  const page = await open(id)
  const consult = page.querySelector('[data-testid="private-plan-consult-inputs"]')
  const implement = page.querySelector('[data-testid="private-plan-implement-inputs"]')
  expect(consult?.querySelector('[data-testid="plan-input-spec"]')?.textContent).toContain('顧客の住所も扱う')
  // A consultation sends the words and the specification, never the architecture.
  expect(consult?.querySelector('[data-testid="plan-input-architecture"]')).toBeNull()
  expect(implement?.querySelector('[data-testid="plan-input-spec"]')?.textContent).toContain('顧客の住所も扱う')
  expect(implement?.querySelector('[data-testid="plan-input-architecture"]')?.textContent).toContain('外部 CRM と連携')
})

test('words saved on the page carry their derived specification along, and the first plan is pinned to that specification', async () => {
  const id = await privatePlan()
  const page = await open(id)
  // Nothing beyond the words is listed while the specification is only derived from them.
  expect(page.querySelector('[data-testid="plan-input-spec"]')).toBeNull()
  await act(async () => { typeInto(control(page, '#private-plan-intent', window.HTMLTextAreaElement), '在庫と棚卸しを数えたい') })
  await settle()
  await press(buttonOf(page, planText.edit.save))
  expect(page.querySelector('[data-testid="plan-input-spec"]')).toBeNull()
  await press(page.querySelector('#private-plan-implement-consent'))
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  const [generation] = generationsOf(id)
  expect(generation?.status).toBe(202)
  expect(generation?.body).toEqual({ expectedSpecSha256: await specSha256(derivedSpec('在庫と棚卸しを数えたい')) })
})

test('a lost transition answer continues to one first plan only for the approved plan read back, bound to that version', async () => {
  const id = await privatePlan()
  const page = await open(id)
  mock.rewrites.push({ method: 'PATCH', path: new RegExp(`/application-drafts/${id}$`), once: true, lost: true })
  await press(page.querySelector('#private-plan-implement-consent'))
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  // The transition happened once and was never resent.
  expect(mock.requests.filter((request) => request.method === 'PATCH' && request.path.endsWith(id)).map((request) => request.status)).toEqual([200])
  const generations = generationsOf(id)
  expect(generations).toHaveLength(1)
  expect(generations[0]?.status).toBe(202)
  expect(generations[0]?.ifMatch).toMatch(/^"[0-9a-f]{32}"$/)
  expect(generations[0]?.body).toEqual({ expectedSpecSha256: await specSha256(derivedSpec('在庫を数えたい')) })
  expect(engineOf(page)).toBe('platform-v1')
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a lost transition answer whose plan reads back other than approved starts nothing, here or on the build page', async () => {
  const id = await privatePlan()
  const page = await open(id)
  await press(page.querySelector('#private-plan-implement-consent'))
  mock.rewrites.push({ method: 'PATCH', path: new RegExp(`/application-drafts/${id}$`), once: true, lost: true })
  // The read back shows words the owner never approved (changed meanwhile by another client).
  mock.rewrites.push({ method: 'GET', path: new RegExp(`/application-drafts/${id}$`), once: true, body: (draft) => ({ ...draft, intent: '在庫と顧客の住所を数えたい' }) })
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  expect(page.querySelector('[data-testid="private-plan-halted"]')?.getAttribute('data-reason')).toBe('changed')
  expect(page.textContent).toContain(planText.implement.startedChanged)
  expect(generationsOf(id)).toEqual([])
  // The build page must ask for consent again, even though no generation was admitted.
  await press(buttonOf(page, planText.implement.open))
  await settle(30)
  expect(page.querySelector('[data-testid="first-plan-retry"]')).not.toBeNull()
  expect(buttonOf(page, planText.retry.start)?.disabled).toBe(true)
  expect(generationsOf(id)).toEqual([])
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a consultation consent is for exactly the question typed: editing it clears the consent and nothing is sent', async () => {
  const id = await privatePlan()
  const page = await open(id)
  const consent = () => control(page, '#private-plan-consult-consent', window.HTMLButtonElement)
  // No question yet: nothing to agree to.
  expect(consent().disabled).toBe(true)
  await act(async () => { typeInto(control(page, '#private-plan-question', window.HTMLTextAreaElement), '誰が使う？') })
  await settle()
  await press(consent())
  expect(consent().getAttribute('data-state')).toBe('checked')
  await act(async () => { typeInto(control(page, '#private-plan-question', window.HTMLTextAreaElement), '顧客の住所も扱ってよい？') })
  await settle()
  expect(consent().getAttribute('data-state')).toBe('unchecked')
  expect(buttonOf(page, planText.consult.send)?.disabled).toBe(true)
  expect(page.querySelector('[data-testid="private-plan-consult-inputs"] [data-testid="plan-input-question"]')?.textContent).toContain('顧客の住所も扱ってよい？')
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a consultation refused for its processing region says so, never that the plan changed', async () => {
  const id = await privatePlan()
  const page = await open(id)
  await act(async () => { typeInto(control(page, '#private-plan-question', window.HTMLTextAreaElement), '誰が使う？') })
  await settle()
  await press(page.querySelector('#private-plan-consult-consent'))
  // The region requirement stops matching after the status was read.
  await post('/api/v1/__mock/planning', { consult: 'region' })
  await press(buttonOf(page, planText.consult.send))
  await settle()
  const turns = mock.requests.filter((request) => request.method === 'POST' && request.path.endsWith(`${id}/conversation-turns`))
  expect(turns.map((request) => request.status)).toEqual([412])
  expect(page.textContent).toContain(planText.blockers.consult.region)
  expect(page.textContent).not.toContain(planText.consult.changed)
  // The readiness is read again and now names the region too.
  expect(page.querySelector('[data-testid="plan-readiness-consult"]')?.getAttribute('data-ready')).toBe('false')
})

test('an idle plan whose permission is withdrawn is read again and redacted, words and cache alike', async () => {
  const id = await privatePlan('秘密の在庫計画')
  const page = await open(id)
  expect(page.textContent).toContain('秘密の在庫計画')
  await post('/api/v1/__mock/planning', { save: 'permission' })
  const { client } = mounted.at(-1)!
  await act(async () => { await client.invalidateQueries({ queryKey: capabilitiesOptions('commerce').queryKey, exact: true }) })
  await settle(20)
  expect(page.textContent).not.toContain('秘密の在庫計画')
  expect(page.textContent).toContain(aiText.denied)
  expect(client.getQueryData(buildKeys.privatePlan('commerce', id))).toBeUndefined()
})

const AT = '2026-12-21T00:00:00Z'
const attachedSource = { kind: 'excel', revision: AT, workbooks: [{ id: 'wb-0123456789ab', fileName: '在庫.xlsx', sheetCount: 1, rowCount: 3, truncated: false, bytes: 100, digest: 'a'.repeat(64), addedAt: AT }] }

test('a lost transition answer whose plan reads back with a workbook attached meanwhile plans nothing, its words unchanged or not', async () => {
  const id = await privatePlan()
  const page = await open(id)
  await press(page.querySelector('#private-plan-implement-consent'))
  mock.rewrites.push({ method: 'PATCH', path: new RegExp(`/application-drafts/${id}$`), once: true, lost: true })
  // Same title, words, specification and architecture; only an attached source the consent never showed.
  mock.rewrites.push({ method: 'GET', path: new RegExp(`/application-drafts/${id}$`), once: true, body: (draft) => ({ ...draft, source: attachedSource }) })
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  expect(page.querySelector('[data-testid="private-plan-halted"]')?.getAttribute('data-reason')).toBe('changed')
  expect(generationsOf(id)).toEqual([])
})

/** A plan that left private planning and whose first plan then failed on its own (no conversation turn at all). */
async function stalledFirstPlan() {
  await post('/api/v1/__mock/plan-generation', { outcome: 'failed' })
  const id = await privatePlan()
  const page = await open(id)
  await press(page.querySelector('#private-plan-implement-consent'))
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  for (let step = 0; step < 4; step++) await post('/api/v1/__mock/advance', {})
  return id
}

test('a reload after transition but before a generation was accepted requires an explicit retry', async () => {
  const id = await privatePlan()
  const page = await open(id)
  mock.rewrites.push({ method: 'POST', path: new RegExp(`${id}/creation-plan-generations$`), once: true, response: () => new Response(null, { status: 503 }) })
  await press(page.querySelector('#private-plan-implement-consent'))
  await press(buttonOf(page, planText.implement.start))
  await settle(30)
  const retry = await open(id)
  await settle(30)
  expect(generationsOf(id).map(row => row.status)).toEqual([503])
  await press(retry.querySelector('#first-plan-retry-consent'))
  await press(buttonOf(retry, planText.retry.start))
  await settle(30)
  const requests = generationsOf(id)
  expect(requests.map(row => row.status)).toEqual([503, 202])
  expect(requests[1]?.idempotencyKey).toBe(requests[0]?.idempotencyKey)
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a first plan that failed before any conversation offers an explicit, bound retry after a reload, and sends nothing on its own', async () => {
  const id = await stalledFirstPlan()
  const page = await open(id)
  await settle(30)
  const retry = page.querySelector('[data-testid="first-plan-retry"]')
  expect(retry).not.toBeNull()
  expect(retry?.querySelector('[data-testid="first-plan-retry-inputs"] [data-testid="plan-input-intent"]')?.textContent).toContain('在庫を数えたい')
  // Opening it sends nothing: no plan, no turn.
  expect(generationsOf(id)).toHaveLength(1)
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
  expect(buttonOf(page, planText.retry.start)?.disabled).toBe(true)
  await press(page.querySelector('#first-plan-retry-consent'))
  await press(buttonOf(page, planText.retry.start))
  await settle(30)
  const [first, second] = generationsOf(id)
  expect(second?.status).toBe(202)
  // A new request after the definitive failure, bound to the version shown and the approved specification.
  expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey)
  expect(second?.idempotencyKey).toMatch(new RegExp(`^build-plan-${id}-initial-.+`))
  expect(second?.idempotencyKey?.endsWith('-initial')).toBe(false)
  expect(second?.ifMatch).toMatch(/^"[0-9a-f]{32}"$/)
  expect(second?.body).toEqual({ expectedSpecSha256: await specSha256(derivedSpec('在庫を数えたい')) })
  expect(page.querySelector('[data-testid="first-plan-retry"]')).toBeNull()
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a retry whose answer is lost is never resent as a new plan; a later definitive failure gets a new key', async () => {
  const id = await stalledFirstPlan()
  const page = await open(id)
  await settle(30)
  mock.rewrites.push({ method: 'POST', path: new RegExp(`${id}/creation-plan-generations$`), once: true, lost: true })
  await press(page.querySelector('#first-plan-retry-consent'))
  await press(buttonOf(page, planText.retry.start))
  await settle(30)
  // The plan did start: the page reads that back and moves on, without a second request.
  expect(generationsOf(id)).toHaveLength(2)
  expect(page.querySelector('[data-testid="first-plan-retry"]')).toBeNull()
  // That plan fails too: after a reload the next retry is again new, never a replay of the failed one.
  for (let step = 0; step < 4; step++) await post('/api/v1/__mock/advance', {})
  const again = await open(id)
  await settle(30)
  await press(again.querySelector('#first-plan-retry-consent'))
  await press(buttonOf(again, planText.retry.start))
  await settle(30)
  const keys = generationsOf(id).map((request) => request.idempotencyKey)
  expect(keys).toHaveLength(3)
  expect(new Set(keys).size).toBe(3)
  expect(mock.count('POST', new RegExp(`${id}/conversation-turns$`))).toBe(0)
})

test('a stalled first plan carrying an attachment the consent cannot show offers no retry', async () => {
  const id = await stalledFirstPlan()
  mock.rewrites.push({ method: 'GET', path: new RegExp(`/application-drafts/${id}$`), once: false, body: (draft) => ({ ...draft, source: attachedSource }) })
  const page = await open(id)
  await settle(30)
  expect(page.querySelector('[data-testid="first-plan-retry"]')?.textContent).toContain(planText.implement.attached)
  expect(control(page, '#first-plan-retry-consent', window.HTMLButtonElement).disabled).toBe(true)
  expect(generationsOf(id)).toHaveLength(1)
})
