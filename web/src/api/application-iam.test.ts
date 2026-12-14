import { describe, expect, test } from 'bun:test'
import { ORPCError } from '@orpc/client'
import { IntentKeys, mayHaveApplied } from './application-iam'

describe('idempotency keys per intent', () => {
  test('a write whose outcome is unknown is re-sent under the same key', () => {
    const keys = new IntentKeys()
    const first = keys.key('approve:r1')
    keys.settle('approve:r1', new TypeError('Failed to fetch'))
    expect(keys.key('approve:r1')).toBe(first)
    keys.settle('approve:r1', new ORPCError('SERVICE_UNAVAILABLE', { status: 503 }))
    expect(keys.key('approve:r1')).toBe(first)
  })

  test('an answered write (success or refusal) frees the intent for a new key', () => {
    const keys = new IntentKeys()
    const first = keys.key('invite:a@example.com:7')
    keys.settle('invite:a@example.com:7', new ORPCError('FORBIDDEN', { status: 403 }))
    const second = keys.key('invite:a@example.com:7')
    expect(second).not.toBe(first)
    keys.settle('invite:a@example.com:7')
    expect(keys.key('invite:a@example.com:7')).not.toBe(second)
  })

  test('different inputs are different intents', () => {
    const keys = new IntentKeys()
    expect(keys.key('invite:a@example.com:7')).not.toBe(keys.key('invite:a@example.com:8'))
  })

  test('only a 4xx answer proves the write was not applied', () => {
    expect(mayHaveApplied(new ORPCError('CONFLICT', { status: 409 }))).toBe(false)
    expect(mayHaveApplied(new ORPCError('INTERNAL_SERVER_ERROR', { status: 500 }))).toBe(true)
    expect(mayHaveApplied(new TypeError('Failed to fetch'))).toBe(true)
  })
})
