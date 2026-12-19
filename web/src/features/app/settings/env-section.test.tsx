// 設定値 over the real section, queries, gateway and contracts against the in-memory Platform mock. A save goes to
// the branch the values were read from, conditional on the revision they were made on. A refusal (403) keeps every
// staged change and says what to ask for, never "saved"; a configuration changed elsewhere (412) is read back with
// the staged changes on top before anything is written; a refused read is not offered as a retryable failure.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { envVarsKey, type ComponentScope } from '../../../api/queries/app'
import { queryClient as appQueryClient } from '../../../api/queries/shared'
import { sessionExpiryStore } from '../../../api/session-expiry'
import { createConsoleMockFetch, resetMocks, type ConsoleMockFetch } from '../../../api/testing/console-mock-fetch'
import { copy } from '../../../copy'
import type { ComponentConfig } from '../../../model/contracts/app'
import { setLanguage } from '../../../shell/language'
import { UnsavedChangesProvider } from '../../../ui/use-unsaved-changes-guard'
import { preserveLanguage } from '../../../../test/language'
import { text } from '../copy'
import { EnvSection } from './env-section'

const SCOPE: ComponentScope = { projectId: 'commerce', applicationId: 'mitsumori', branchId: 'production', componentId: 'mitsumori-web' }
const ENV_PATH = '/api/v1/projects/commerce/applications/mitsumori/branches/production/components/mitsumori-web/env-vars'
const ENV = /^\/api\/v1\/projects\/commerce\/applications\/mitsumori\/branches\/production\/components\/mitsumori-web\/env-vars$/
const SECRET = 'SENTINEL-env-refusal'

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
  // Radix form controls check `instanceof HTMLFormElement`; the shared DOM preload does not expose it.
  const form = Object.getOwnPropertyDescriptor(globalThis, 'HTMLFormElement')
  Object.defineProperty(globalThis, 'HTMLFormElement', { configurable: true, value: window.HTMLFormElement })
  restore.push(() => form ? Object.defineProperty(globalThis, 'HTMLFormElement', form) : Reflect.deleteProperty(globalThis, 'HTMLFormElement'))
})

afterEach(async () => {
  await act(async () => { root?.unmount() })
  root = undefined
  container?.remove()
  client?.clear()
  globalThis.fetch = originalFetch
  for (const undo of restore.splice(0).reverse()) undo()
})

async function settle(rounds = 12) {
  for (let tick = 0; tick < rounds; tick++) await act(async () => { await Bun.sleep(5) })
}

async function render() {
  client = new QueryClient({ defaultOptions: { queries: { ...appQueryClient.getDefaultOptions().queries, retryDelay: 0, refetchInterval: false, refetchOnWindowFocus: false } } })
  const rootRoute = createRootRoute()
  const page = createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => null })
  const router = createRouter({ routeTree: rootRoute.addChildren([page]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(<QueryClientProvider client={client}><RouterContextProvider router={router}><UnsavedChangesProvider><EnvSection scope={SCOPE} canEdit /></UnsavedChangesProvider></RouterContextProvider></QueryClientProvider>)
  })
  await settle()
}

const section = () => container.querySelector<HTMLElement>('#env')!
const shown = () => section().textContent ?? ''
const addForm = () => section().querySelector<HTMLFormElement>(`form[aria-label="${text.settings.envAdding}"]`)!
const saveForm = () => [...section().querySelectorAll('form')].find((form) => form !== addForm())!
const saveButton = () => [...saveForm().querySelectorAll<HTMLButtonElement>('button[type="submit"]')][0]!
const button = (name: string) => [...section().querySelectorAll('button')].find((item) => item.textContent?.trim() === name)
const revision = () => client.getQueryData<ComponentConfig>(envVarsKey(SCOPE))!.revision
const puts = () => mock.requests.filter((item) => item.method === 'PUT' && ENV.test(item.path))

function type(field: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
  field.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event)
}

async function stage(key: string, value: string) {
  await act(async () => {
    type(section().querySelector<HTMLInputElement>('#env-key')!, key)
    type(section().querySelector<HTMLInputElement>('#env-value')!, value)
  })
  await settle(2)
  await act(async () => { addForm().requestSubmit() })
  await settle(2)
}

async function save() {
  await act(async () => { saveForm().requestSubmit() })
  await settle()
}

async function savedKeys(): Promise<string[]> {
  const config = (await (await mock.fetch(ENV_PATH)).json()) as { variables: { key: string; source: string }[] }
  return config.variables.filter((entry) => entry.source === 'user').map((entry) => entry.key).sort()
}

test('saving staged changes preserves an unfinished add without a false revision conflict', async () => {
  await render()
  await stage('FIRST_FLAG', 'on')
  const key = section().querySelector<HTMLInputElement>('#env-key')!
  const value = section().querySelector<HTMLInputElement>('#env-value')!
  await act(async () => { type(key, 'SECOND_FLAG'); type(value, 'off') })
  await save()
  expect(shown()).not.toContain(text.settings.envConflictTitle)
  expect(shown()).toContain(text.settings.envNotAdded)
  expect(await savedKeys()).toContain('FIRST_FLAG')
  expect(await savedKeys()).not.toContain('SECOND_FLAG')
  expect(key.value).toBe('SECOND_FLAG')
  expect(value.value).toBe('off')
  const latest = revision()
  await act(async () => { addForm().requestSubmit() })
  await settle()
  expect(saveButton().disabled).toBe(false)
  await save()
  expect(puts().at(-1)?.ifMatch).toBe(`"${latest}"`)
  expect(await savedKeys()).toContain('SECOND_FLAG')
})

test('a refused save keeps the staged change and says what to ask for; the save after the grant writes it', async () => {
  await render()
  const before = await savedKeys()
  await stage('FEATURE_FLAG', 'on')
  expect(shown()).toContain(text.settings.envPending(1))

  mock.rewrites.push({ method: 'PUT', path: ENV, once: true, response: () => Response.json({ error: { code: 'forbidden', message: SECRET } }, { status: 403 }) })
  await save()
  expect(puts()).toHaveLength(1)
  // The write went to the branch the values were read from, on the revision they were made on.
  expect(puts()[0]!.ifMatch).toBe(`"${revision()}"`)
  expect(puts()[0]!.idempotencyKey).toBeTruthy()
  expect(shown()).toContain(text.settings.envForbiddenTitle)
  expect(shown()).toContain(text.settings.envForbiddenBody)
  expect(shown()).not.toContain(SECRET)
  expect(shown()).not.toContain(copy.app.settings.saved)
  expect(shown()).toContain(text.settings.envPending(1))
  expect(shown()).toContain('FEATURE_FLAG')
  expect(await savedKeys()).toEqual(before)
  expect(saveButton().disabled).toBe(false)

  await save()
  expect(puts().map((item) => item.status)).toEqual([403, 202])
  expect(shown()).toContain(copy.app.settings.saved)
  expect(shown()).not.toContain(text.settings.envForbiddenTitle)
  expect(shown()).not.toContain(text.settings.envPending(1))
  expect(await savedKeys()).toEqual([...before, 'FEATURE_FLAG'].sort())
})

test('a configuration changed elsewhere is not overwritten: it is read back with the staged change on top', async () => {
  await render()
  const before = await savedKeys()
  await stage('FEATURE_FLAG', 'on')
  // Another session adds a value after this one read the list.
  const current = (await (await mock.fetch(ENV_PATH)).json()) as { variables: { key: string; value?: string; sensitive: boolean; source: string }[] }
  const theirs = [...current.variables.filter((entry) => entry.source === 'user').map(({ key, value, sensitive }) => ({ key, value, sensitive })), { key: 'OTHER', value: 'x', sensitive: false }]
  const other = await mock.fetch(ENV_PATH, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ variables: theirs }) })
  expect(other.status).toBe(202)

  await save()
  expect(puts().at(-1)!.status).toBe(412)
  expect(shown()).toContain(text.settings.envConflictTitle)
  expect(shown()).not.toContain('Configuration changed')
  expect(saveButton().disabled).toBe(true)
  expect(shown()).toContain(text.settings.envPending(1))
  expect(await savedKeys()).toEqual([...before, 'OTHER'].sort())

  await act(async () => { button(text.settings.envConflictReload)!.click() })
  await settle()
  expect(shown()).not.toContain(text.settings.envConflictTitle)
  expect(shown()).toContain('OTHER')
  expect(shown()).toContain(text.settings.envPending(1))
  expect(saveButton().disabled).toBe(false)
  const reloaded = revision()
  expect(puts().at(-1)!.ifMatch).not.toBe(`"${reloaded}"`)

  await save()
  expect(puts().at(-1)!.status).toBe(202)
  expect(puts().at(-1)!.ifMatch).toBe(`"${reloaded}"`)
  expect(await savedKeys()).toEqual([...before, 'FEATURE_FLAG', 'OTHER'].sort())
})

test('any other failed save says so in the console’s words, never the Platform’s, and keeps the staged change', async () => {
  await render()
  const before = await savedKeys()
  await stage('FEATURE_FLAG', 'on')
  mock.rewrites.push({ method: 'PUT', path: ENV, once: true, response: () => Response.json({ error: { code: 'internal', message: SECRET, details: { reason: SECRET } } }, { status: 500 }) })
  await save()
  expect(puts().map((item) => item.status)).toEqual([500])
  expect(shown()).toContain(copy.common.actionFailed)
  expect(shown()).toContain(text.settings.envSaveFailedBody)
  expect(shown()).not.toContain(SECRET)
  expect(shown()).not.toContain(copy.app.settings.saved)
  expect(shown()).toContain(text.settings.envPending(1))
  expect(saveButton().disabled).toBe(false)
  expect(await savedKeys()).toEqual(before)
})

test('a background refresh cannot silently advance the revision of a pending edit', async () => {
  await render()
  await stage('FEATURE_FLAG', 'on')
  const before = revision()
  const other = await mock.fetch(ENV_PATH, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ variables: [{ key: 'APP_TITLE', value: 'changed', sensitive: false }] }) })
  expect(other.status).toBe(202)
  await act(async () => { await client.refetchQueries({ queryKey: envVarsKey(SCOPE) }) })
  await settle()
  expect(revision()).not.toBe(before)
  expect(shown()).toContain(text.settings.envConflictTitle)
  expect(shown()).toContain('FEATURE_FLAG')
  expect(saveButton().disabled).toBe(true)
  await save()
  expect(puts()).toHaveLength(1)
})

test.each([401, 403, 404])('a revoked read (%i) hides the cached list and edit controls', async (status) => {
  if (status === 401) restore.push(() => sessionExpiryStore.setState(() => false))
  await render()
  expect(shown()).toContain('APP_TITLE')
  mock.rewrites.push({ method: 'GET', path: ENV, once: false, response: () => Response.json({ error: { code: status === 404 ? 'not_found' : status === 401 ? 'unauthenticated' : 'forbidden', message: SECRET } }, { status }) })
  await act(async () => { await client.refetchQueries({ queryKey: envVarsKey(SCOPE) }) })
  await settle()
  expect(shown()).toContain(text.settings.envReadForbidden)
  expect(shown()).not.toContain('APP_TITLE')
  expect(shown()).not.toContain(SECRET)
  expect(section().querySelector('[data-testid="env-table"]')).toBeNull()
  expect(section().querySelector('form')).toBeNull()
})

test('a refused read is said as such, without a retry or anything to save', async () => {
  mock.rewrites.push({ method: 'GET', path: ENV, once: false, response: () => Response.json({ error: { code: 'forbidden', message: SECRET } }, { status: 403 }) })
  await render()
  expect(shown()).toContain(text.settings.envReadForbidden)
  expect(shown()).not.toContain(SECRET)
  expect(button(copy.common.retry)).toBeUndefined()
  expect(section().querySelector('form')).toBeNull()
})
