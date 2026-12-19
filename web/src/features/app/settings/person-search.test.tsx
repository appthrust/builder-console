// The person picker over the real queries, gateway and contracts against the in-memory Console mock. When the
// Directory refuses this caller's realm-account search (403 `identity_search_forbidden`) the picker lists the
// people already registered in the Directory, and a picked person is used as is: nothing is looked up again or
// created. Every other refusal, a lapsed sign-in or an outage is shown as what it is, never as "no match", and
// never switches the picker.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { queryClient as appQueryClient } from '../../../api/queries/shared'
import { sessionExpiryStore } from '../../../api/session-expiry'
import { createConsoleMockFetch, resetMocks, type ConsoleMockFetch } from '../../../api/testing/console-mock-fetch'
import { copy } from '../../../copy'
import { sharingCopy } from '../../../copy/sharing'
import { setLanguage } from '../../../shell/language'
import { preserveLanguage } from '../../../../test/language'
import { text } from '../copy'
import { ensurePerson } from '../mutations'
import { PersonSearch, type PersonPick } from './parts'

const ACCOUNTS = /^\/api\/console\/directory\/directory-users\?/
const PEOPLE_SEARCH = /^\/api\/console\/directory\/people\?q=/
const CREATE_PERSON = /^\/api\/console\/directory\/people$/
const ACTION = '追加'

const answer = (status: number, body: unknown) => () => Response.json(body, { status })
const identitySearchForbidden = answer(403, { error: 'identity_search_forbidden', message: 'SENTINEL realm search refused' })
/** A gateway in front of the console with no Pod ready: no contract envelope. */
const outageAnswer = () => new Response('upstream connect error', { status: 503, headers: { 'Content-Type': 'text/plain' } })

let mock: ConsoleMockFetch
let client: QueryClient
let root: Root | undefined
let container: HTMLDivElement
let picks: PersonPick[]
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
  picks = []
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
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <PersonSearch id="picker" label="名前やメールアドレスで追加" actionLabel={ACTION} takenEmails={[]} takenLabel="追加済み" onPick={(pick) => picks.push(pick)} allowEmail />
      </QueryClientProvider>,
    )
  })
  await settle()
}

const input = () => container.querySelector<HTMLInputElement>('#picker')!
const shown = () => container.textContent ?? ''
const button = (name: string) => [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name)

async function search(term: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input()), 'value')!.set!.call(input(), term)
    input().dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event)
  })
  await settle()
}

async function click(target: HTMLElement) {
  await act(async () => { target.click() })
  await settle()
}

describe('the Directory refuses this caller the realm-account search', () => {
  test('a registered name matches across full-width and repeated spaces', async () => {
    mock.rewrites.push({ method: 'GET', path: ACCOUNTS, once: false, response: identitySearchForbidden })
    await render()
    await search('　鈴木　 一郎　')
    await click(button(text.settings.personAction('鈴木 一郎', ACTION))!)
    expect(picks).toMatchObject([{ kind: 'person', person: { id: 'p-suzuki' } }])
  })

  test('registered people are found by name and email, and a picked person is used as is', async () => {
    mock.rewrites.push({ method: 'GET', path: ACCOUNTS, once: false, response: identitySearchForbidden })
    await render()

    await search('sato')
    expect(container.querySelector('[data-testid="person-search-restricted"]')?.textContent).toBe(text.settings.personRestricted)
    expect(input().getAttribute('aria-describedby')).toBe('picker-restricted')
    expect(shown()).toContain('佐藤 花子')
    expect(shown()).toContain('sato@example.com')
    expect(shown()).not.toContain('SENTINEL')
    expect(mock.count('GET', ACCOUNTS)).toBe(1)
    expect(mock.count('GET', PEOPLE_SEARCH)).toBe(1)

    // The refusal belongs to the caller: the next term goes straight to registered people, by email too.
    await search('tanaka@example.com')
    expect(mock.count('GET', ACCOUNTS)).toBe(1)
    expect(shown()).toContain('田中 美咲')
    expect(button(sharingCopy.invite)).toBeUndefined()
    await click(button(text.settings.personAction('田中 美咲', ACTION))!)
    expect(picks).toHaveLength(1)
    const [pick] = picks
    expect(pick?.kind).toBe('person')
    const reads = mock.requests.length
    const person = await ensurePerson(pick!)
    expect(person.id).toBe('p-tanaka')
    // A registered person is neither searched again nor created.
    expect(mock.requests.length).toBe(reads)
  })

  test('a realm-only account is not a registered match; inviting it by email registers it once', async () => {
    mock.rewrites.push({ method: 'GET', path: ACCOUNTS, once: false, response: identitySearchForbidden })
    await render()

    await search('takahashi')
    expect(shown()).toContain(text.settings.personRestrictedNoMatch)
    expect(shown()).toContain(text.settings.personInviteHint)
    expect(shown()).not.toContain(text.settings.ownerNoMatch)

    await search('takahashi@example.com')
    await click(button(sharingCopy.invite)!)
    expect(picks).toEqual([{ kind: 'email', email: 'takahashi@example.com' }])
    const first = await ensurePerson(picks[0]!)
    const again = await ensurePerson(picks[0]!)
    expect(again.id).toBe(first.id)
    expect(mock.count('POST', CREATE_PERSON)).toBe(1)
  })

  test('a refused or failed registered-people search is shown as such, never as no match', async () => {
    mock.rewrites.push({ method: 'GET', path: ACCOUNTS, once: false, response: identitySearchForbidden })
    const refused = { method: 'GET', path: PEOPLE_SEARCH, once: false, response: answer(403, { error: 'forbidden', message: 'SENTINEL people refused' }) }
    mock.rewrites.push(refused)
    await render()

    await search('sato')
    expect(shown()).toContain(text.settings.personSearchForbidden)
    expect(shown()).not.toContain(text.settings.personRestrictedNoMatch)
    expect(shown()).not.toContain('SENTINEL')
    expect(button(copy.common.retry)).toBeUndefined()

    mock.rewrites.splice(mock.rewrites.indexOf(refused), 1, { method: 'GET', path: PEOPLE_SEARCH, once: false, response: outageAnswer })
    await search('suzuki')
    expect(shown()).toContain(copy.common.loadFailed)
    expect(shown()).not.toContain(text.settings.personRestrictedNoMatch)
    mock.rewrites.splice(1)
    await click(button(copy.common.retry)!)
    expect(shown()).toContain('鈴木 一郎')
  })
})

describe('any other answer keeps the realm-account search', () => {
  test('full-width lookup finds an account without rewriting an unknown invitation address', async () => {
    await render()
    await search('ｓｕｚｕｋｉ＠ｅｘａｍｐｌｅ．ｃｏｍ')
    await click(button(text.settings.personAction('鈴木 一郎', ACTION))!)
    expect(picks).toMatchObject([{ kind: 'account', account: { email: 'suzuki@example.com' } }])
    await search('ｎｅｗ@example.com')
    expect(button(sharingCopy.invite)?.disabled).toBe(true)
    expect(input().value).toBe('ｎｅｗ@example.com')
  })

  test('a generic 403 is a refusal, not no match, and does not switch to registered people', async () => {
    mock.rewrites.push({ method: 'GET', path: ACCOUNTS, once: false, response: answer(403, { error: 'forbidden', message: 'SENTINEL generic' }) })
    await render()
    await search('sato')
    expect(shown()).toContain(text.settings.personSearchForbidden)
    expect(shown()).not.toContain(text.settings.ownerNoMatch)
    expect(container.querySelector('[data-testid="person-search-restricted"]')).toBeNull()
    expect(mock.count('GET', PEOPLE_SEARCH)).toBe(0)
  })

  test('an outage offers a retry, not no match, and recovers to the accounts', async () => {
    const outage = { method: 'GET', path: ACCOUNTS, once: false, response: outageAnswer }
    mock.rewrites.push(outage)
    await render()
    await search('takahashi')
    expect(shown()).toContain(copy.common.loadFailed)
    expect(shown()).not.toContain(text.settings.ownerNoMatch)
    expect(mock.count('GET', PEOPLE_SEARCH)).toBe(0)
    mock.rewrites.splice(0)
    await click(button(copy.common.retry)!)
    expect(shown()).toContain('高橋 健')
    await click(button(text.settings.personAction('高橋 健', ACTION))!)
    expect(picks.map((pick) => pick.kind)).toEqual(['account'])
  })

  test('a lapsed sign-in is a sign-in problem, not no match', async () => {
    restore.push(() => sessionExpiryStore.setState(() => false))
    mock.rewrites.push({ method: 'GET', path: ACCOUNTS, once: false, response: answer(401, { error: 'unauthorized', message: 'SENTINEL' }) })
    await render()
    await search('sato')
    expect(shown()).toContain(copy.common.accessDenied)
    expect(shown()).not.toContain(text.settings.ownerNoMatch)
    expect(mock.count('GET', PEOPLE_SEARCH)).toBe(0)
  })

  test('an honest empty answer is no match', async () => {
    await render()
    await search('nobody-here')
    expect(shown()).toContain(text.settings.ownerNoMatch)
    expect(container.querySelector('[data-testid="person-search-restricted"]')).toBeNull()
  })
})
