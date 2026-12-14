import { describe, expect, test } from 'bun:test'
import { assertWireContractCases } from '../../testing/wire-contract-cases'
import {
  approveAccessRequestContract,
  getAudiencePolicyContract,
  getMyAccessRequestContract,
  listAccessRequestsContract,
  listAccessUsersContract,
  listInvitationsContract,
} from './application-iam'

const SECRET = 'SENTINEL-iam-contract-4b1d'
const at = '2026-12-14T00:00:00Z'
const policy = { allowGuests: true, acceptRequests: true, guestMaxDays: 30, effective: { allowGuests: false, acceptRequests: true, guestMaxDays: 30 }, etag: 'p-3', applied: true }
const request = { id: 'r1', state: 'pending', issuer: 'https://id.example.com', subject: 'sub-1', message: 'hi', requestedAt: at, expiresAt: at }
const operation = { id: 'op-1', type: 'applicationAccess.approve', state: 'succeeded' }

describe('audience policy', () => {
  test('wire variants', () => {
    assertWireContractCases(getAudiencePolicyContract, [
      { name: 'the ETag is kept as written (unquoted) next to the effective policy', variant: 'present', path: '/', wire: policy, expect: { accept: true, check: (value) => {
        expect(value.etag).toBe('p-3')
        expect(value.effective.allowGuests).toBe(false)
      } } },
      { name: 'without the effective policy nothing can say what is in force', variant: 'absent', path: '/effective', wire: { ...policy, effective: undefined }, expect: { accept: false } },
    ])
  })
})

describe('users and requests', () => {
  test('an unknown user kind is never a guest or member; the cursor is kept', () => {
    assertWireContractCases(listAccessUsersContract, [
      { name: 'unknown kind', variant: 'unknown', path: '/data/*/kind', wire: { data: [{ id: 'u1', issuer: 'i', subject: 's', kind: SECRET, active: true }], nextCursor: 'c2' }, expect: { accept: true, check: (value) => {
        expect(value.data[0]?.kind).toEqual({ kind: 'unknown' })
        expect(value.nextCursor).toBe('c2')
        expect(JSON.stringify(value)).not.toContain(SECRET)
      } } },
      { name: 'the last page has no cursor', variant: 'absent', path: '/nextCursor', wire: { data: [] }, expect: { accept: true, value: { data: [] } } },
    ])
  })

  test('an unknown request state is never pending; a decision answer is its resource', () => {
    assertWireContractCases(listAccessRequestsContract, [
      { name: 'unknown state', variant: 'unknown', path: '/data/*/state', wire: { data: [{ ...request, state: SECRET }] }, expect: { accept: true, check: (value) => expect(value.data[0]?.state).toEqual({ kind: 'unknown' }) } },
    ])
    assertWireContractCases(approveAccessRequestContract, [
      { name: 'applying is read from the resource', variant: 'present', path: '/resource', wire: { resource: { ...request, state: 'applying' }, operation }, expect: { accept: true, check: (value) => expect(value.state).toEqual({ kind: 'known', value: 'applying' }) } },
      { name: 'a write answer without its resource is broken', variant: 'absent', path: '/resource', wire: { operation }, expect: { accept: false } },
    ])
  })

  test('an unknown invitation state is kept unknown', () => {
    assertWireContractCases(listInvitationsContract, [
      { name: 'unknown state', variant: 'unknown', path: '/data/*/state', wire: { data: [{ id: 'i1', state: SECRET, expiresAt: at }] }, expect: { accept: true, check: (value) => expect(value.data[0]?.state).toEqual({ kind: 'unknown' }) } },
    ])
  })
})

describe('the person’s own request', () => {
  test('exists:false discloses nothing else; a known state and return URL are read', () => {
    assertWireContractCases(getMyAccessRequestContract, [
      { name: 'not disclosed', variant: 'absent', path: '/state', wire: { exists: false }, expect: { accept: true, value: { exists: false } } },
      { name: 'not disclosed drops anything else', variant: 'unknown', path: '/', wire: { exists: false, state: 'pending', id: SECRET }, expect: { accept: true, check: (value) => expect(JSON.stringify(value)).not.toContain(SECRET) } },
      { name: 'granted', variant: 'present', path: '/state', wire: { exists: true, state: 'granted', returnUrl: 'https://zaiko.example.com/' }, expect: { accept: true, check: (value) => expect(value).toEqual({ exists: true, state: { kind: 'known', value: 'granted' }, returnUrl: 'https://zaiko.example.com/' }) } },
      { name: 'an unknown state stays unknown', variant: 'unknown', path: '/state', wire: { exists: true, state: SECRET }, expect: { accept: true, check: (value) => expect(value).toMatchObject({ exists: true, state: { kind: 'unknown' } }) } },
    ])
  })
})
