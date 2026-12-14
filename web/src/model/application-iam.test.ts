import { describe, expect, test } from 'bun:test'
import { businessAppOf } from '../api/testing/app-domain'
import {
  applicationIamMode,
  dashboardRequestUrl,
  ifMatch,
  myRequestView,
  needsConfirmation,
  platformApplicationName,
  policyChange,
  samePolicy,
  validGuestDays,
  verifiedReturnUrl,
} from './application-iam'

const target = 'https://zaiko.example.com'

describe('who governs an app’s users', () => {
  test('absent is the legacy console flow; an unknown marker is never legacy', () => {
    expect(applicationIamMode({})).toBe('legacy')
    expect(applicationIamMode({ applicationIAM: { kind: 'known', value: 'platform' } })).toBe('platform')
    expect(applicationIamMode({ applicationIAM: { kind: 'known', value: 'frozen' } })).toBe('frozen')
    expect(applicationIamMode({ applicationIAM: { kind: 'unknown' } })).toBe('frozen')
  })

  test('the app reader keeps the marker as read: absent, known or unknown (never legacy)', () => {
    const owner = { id: 'o', subject: 's', pending: false, displayName: 'O', email: 'o@example.com', avatarVersion: null }
    const wire = {
      id: 'a', slug: 'zaiko', path: '-/personal/a', displayName: '在庫', description: '', icon: '', tags: [], owners: [owner], createdBy: owner,
      stackId: 'zaiko', appName: 'zaiko', share: { scope: 'private', groupIds: [], extraPersonIds: [] }, createdAt: '', updatedAt: '',
      guide: '', capabilities: [], screenshots: [], contribution: { scope: 'off' },
    }
    expect(applicationIamMode(businessAppOf(wire))).toBe('legacy')
    expect(applicationIamMode(businessAppOf({ ...wire, applicationIAM: 'platform' }))).toBe('platform')
    expect(applicationIamMode(businessAppOf({ ...wire, applicationIAM: 'console-v2' }))).toBe('frozen')
  })

  test('the Platform application is the bound application id, else the app name', () => {
    expect(platformApplicationName({ applicationId: 'zaiko-x1', appName: 'zaiko' })).toBe('zaiko-x1')
    expect(platformApplicationName({ appName: 'zaiko' })).toBe('zaiko')
    expect(platformApplicationName({ appName: null })).toBeUndefined()
  })
})

describe('policy changes', () => {
  const internal = { allowGuests: false, acceptRequests: false, guestMaxDays: 30 }

  test('opening requests or guests widens; closing them narrows; each is confirmed', () => {
    const open = policyChange(internal, { ...internal, acceptRequests: true, allowGuests: true })
    expect(open.widens).toEqual({ requests: true, guests: true, guestDays: false })
    expect(open.narrows).toEqual({ requests: false, guests: false, guestDays: false })
    const close = policyChange({ ...internal, acceptRequests: true, allowGuests: true }, internal)
    expect(close.narrows).toEqual({ requests: true, guests: true, guestDays: false })
    expect(needsConfirmation(open) && needsConfirmation(close)).toBe(true)
  })

  test('guest days only count while guests are allowed on both sides', () => {
    const guests = { ...internal, allowGuests: true }
    expect(policyChange(guests, { ...guests, guestMaxDays: 60 }).widens.guestDays).toBe(true)
    expect(policyChange(guests, { ...guests, guestMaxDays: 7 }).narrows.guestDays).toBe(true)
    expect(needsConfirmation(policyChange(internal, { ...internal, guestMaxDays: 90 }))).toBe(false)
    expect(samePolicy(internal, { ...internal, guestMaxDays: 90 })).toBe(true)
    expect(samePolicy(guests, { ...guests, guestMaxDays: 90 })).toBe(false)
  })

  test('guest days are whole days from 1 to the cap in force (at most 90)', () => {
    expect([0, 1, 30, 90, 91, 1.5, Number.NaN].map((days) => validGuestDays(days))).toEqual([false, true, true, true, false, false, false])
    expect(validGuestDays(31, 30)).toBe(false)
    expect(validGuestDays(30, 30)).toBe(true)
  })

  test('If-Match quotes the body ETag', () => {
    expect(ifMatch('p-3')).toBe('"p-3"')
  })
})

describe('the person’s own request', () => {
  test('a target the Platform does not disclose is none: the caller decides legacy or not found', () => {
    expect(myRequestView({ exists: false }, target)).toEqual({ kind: 'none' })
  })

  test('a state this console does not know is neither granted nor open for a request', () => {
    expect(myRequestView({ exists: true, state: { kind: 'unknown' } }, target)).toEqual({ kind: 'unknown' })
  })

  test('only granted is access, and it opens only on the verified return URL (never a fallback to the target)', () => {
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'granted' }, returnUrl: `${target}/` }, target)).toEqual({ kind: 'granted', returnUrl: `${target}/` })
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'granted' } }, target)).toEqual({ kind: 'granted' })
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'granted' }, returnUrl: 'https://evil.example.net' }, target)).toEqual({ kind: 'granted' })
  })

  test('an approval is a past outcome, not access: it never offers Open, whatever URL comes with it', () => {
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'approved' }, returnUrl: `${target}/` }, target)).toEqual({ kind: 'approved' })
  })

  test('pending keeps its id for withdrawal; finished requests may be sent again', () => {
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'pending' }, id: 'r1' }, target)).toEqual({ kind: 'pending', id: 'r1' })
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'applying' }, id: 'r1' }, target)).toEqual({ kind: 'applying' })
    for (const state of ['declined', 'withdrawn', 'cancelled', 'expired'] as const) {
      expect(myRequestView({ exists: true, state: { kind: 'known', value: state } }, target)).toEqual({ kind: 'closed', state })
    }
    expect(myRequestView({ exists: true, state: { kind: 'known', value: 'available' } }, target)).toEqual({ kind: 'available' })
  })

  test('a return URL is followed only when it is exactly the target origin', () => {
    expect(verifiedReturnUrl(target, target)).toBe(target)
    expect(verifiedReturnUrl(`${target}/`, target)).toBe(`${target}/`)
    expect(verifiedReturnUrl('http://zaiko.example.com/', target)).toBeUndefined()
    expect(verifiedReturnUrl('https://user:pw@zaiko.example.com/', target)).toBeUndefined()
    expect(verifiedReturnUrl('https://zaiko.example.com:8443/', target)).toBeUndefined()
    expect(verifiedReturnUrl(`${target}/orders`, target)).toBeUndefined()
    expect(verifiedReturnUrl('https://zaiko.example.com.evil.net', target)).toBeUndefined()
    expect(verifiedReturnUrl('not a url', target)).toBeUndefined()
  })
})

test('the Dashboard request page carries only the target, on the configured Dashboard origin', () => {
  const url = dashboardRequestUrl('https://dashboard.example.com/teams/acme/settings?tab=1', target)
  expect(url).toBe('https://dashboard.example.com/application-access/request?target=https%3A%2F%2Fzaiko.example.com')
  expect(dashboardRequestUrl(undefined, target)).toBeUndefined()
  expect(dashboardRequestUrl('nonsense', target)).toBeUndefined()
})
