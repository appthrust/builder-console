import { describe, expect, test } from 'bun:test'
import { appOf, appWireDefaults } from '../../api/testing/catalog-domain'
import { initialValues } from './form'
import { clearCreateSession, readCreateSession, readGroupSession, restoreCreateDraft, saveCreateSession, type CreateSession } from './persistence'

const person = { id: 'p1', subject: 's1', pending: false, displayName: '山田', email: 'yamada@example.test', avatarVersion: null }
/** The console app as `GET /api/console/apps/{id}` answers it. */
const wireDraft = {
  id: 'app-draft', slug: 'stock', path: 'sales/stock', displayName: '在庫管理', description: '備品の在庫', icon: '', tags: ['備品'], guide: '', capabilities: [], screenshots: [],
  group: { id: 'sales', path: 'sales', name: '営業部' }, owners: [person], createdBy: person,
  stackId: null, appName: 'stock', share: { scope: 'group', groupIds: ['sales'], extraPersonIds: [] },
  createdAt: '2026-10-07T00:00:00Z', updatedAt: '2026-10-07T00:00:00Z', ...appWireDefaults,
}
const draft = appOf(wireDraft)
function storage() {
  const data = new Map<string, string>()
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) }, removeItem: (key: string) => { data.delete(key) } }
}
const session: CreateSession = {
  version: 1, step: 'confirm', values: { ...initialValues('sales'), entry: 'template', templateId: 'biz-inventory-postgres', displayName: '在庫管理', description: '備品の在庫', urlName: 'stock' },
  seed: { template: 'biz-inventory-postgres', intent: '備品を数えたい' },
  progress: { draft, sourceRepositoryId: 'stock-src', sourceRepositoryOrigin: { kind: 'template', appName: 'stock' } }, phase: 'platform', failure: { message: '一時的な問題' },
}
const unconfirmedSession: CreateSession = { ...session, progress: { ...session.progress, unconfirmed: 'platform' } }


describe('create session', () => {
  test('answers, current step, phase and resource ids survive a JSON storage round trip', () => {
    const target = storage()
    saveCreateSession(session, target)
    expect(readCreateSession(draft.id, target)).toEqual(session)
    expect(readCreateSession(undefined, target)).toEqual(session)
    clearCreateSession(draft.id, target)
    expect(readCreateSession(draft.id, target)).toBeUndefined()
    expect(readCreateSession(undefined, target)).toBeUndefined()
  })
  test('department forms stay separate and an explicit draft resume updates the original link', () => {
    const target = storage()
    const other = { ...session, values: { ...session.values, groupId: 'other' }, progress: {} }
    saveCreateSession(session, target, 'sales')
    expect(readCreateSession(undefined, target, 'other')).toBeUndefined()
    saveCreateSession(other, target, 'other')
    saveCreateSession(unconfirmedSession, target, null)
    expect(readCreateSession(undefined, target, 'sales')).toEqual(unconfirmedSession)
    clearCreateSession(draft.id, target, null)
    expect(readCreateSession(undefined, target, 'sales')).toBeUndefined()
    expect(readCreateSession(undefined, target, 'other')).toEqual(other)
  })

  test('a legacy hold moves only to its own department and survives a reload', () => {
    const target = storage()
    const held = { ...session, progress: { draftUnknown: true } }
    target.setItem('builder-console:create:new', JSON.stringify(held))
    expect(readGroupSession('other', target)).toBeUndefined()
    expect(readGroupSession('sales', target)).toEqual(held)
    expect(readGroupSession('sales', target)).toEqual(held)
    expect(readCreateSession(undefined, target)).toBeUndefined()
  })

  test('a legacy pending execution follows the draft department, not an unrelated form choice', () => {
    const target = storage()
    const pending = { ...session, values: { ...session.values, groupId: 'other' }, progress: { draft, lifecycle: { appName: 'stock', key: 'same-request' } } }
    target.setItem('builder-console:create:new', JSON.stringify(pending))
    expect(readGroupSession('other', target)).toBeUndefined()
    expect(readGroupSession('sales', target)?.progress.lifecycle?.key).toBe('same-request')
    expect(readCreateSession(draft.id, target)?.progress.lifecycle?.key).toBe('same-request')
  })

  test('a new attempt saves under new before a console draft exists', () => {
    const target = storage()
    const fresh: CreateSession = { ...session, step: 'details', progress: {} }
    saveCreateSession(fresh, target)
    expect(readCreateSession(undefined, target)).toEqual(fresh)
  })
  test('an unconfirmed step survives a reload, so only the readback may follow', () => {
    const target = storage()
    saveCreateSession(unconfirmedSession, target)
    expect(readCreateSession(draft.id, target)?.progress.unconfirmed).toBe('platform')
  })
  test('how kept ids were learned, a readback hit awaiting the user\'s choice and rejected hits survive a reload', () => {
    const target = storage()
    const binding = { repository: 'acme/stock', image: 'ghcr.io/acme/stock', revision: 'rd-1', connectionId: 'gh' }
    const held: CreateSession = {
      ...session,
      progress: {
        draft, sourceRepositoryProvenance: 'found', stackProvenance: 'created',
        notMine: [{ key: 'K', candidate: { step: 'source', id: 'source-old', binding, createdAt: '2026-11-14T00:00:00Z' } }, { candidate: { step: 'stack', id: 'stack-old', appName: 'stock' } }],
        attempts: { source: { key: 'K', origin: { kind: 'template', appName: 'stock' }, binding, sentAt: '2026-11-15T00:00:00.000Z' } },
        candidate: { step: 'source', id: 'source-abc', binding, createdAt: '2026-11-15T00:00:01Z', sentAt: '2026-11-15T00:00:00.000Z' },
      },
    }
    saveCreateSession(held, target)
    expect(readCreateSession(draft.id, target)).toEqual(held)
  })
  test('malformed, incompatible or inaccessible storage does not block creation', () => {
    const target = storage()
    for (const raw of ['{broken', '{"version":2}', '{"version":1,"values":{}}']) {
      target.setItem('builder-console:create:new', raw)
      expect(readCreateSession(undefined, target)).toBeUndefined()
    }
    expect(readCreateSession(undefined, { getItem() { throw new Error('denied') } })).toBeUndefined()
  })
  test('resume restores server name, description, group and share while retaining source progress', () => {
    const changed = appOf({ ...wireDraft, displayName: '営業の在庫', description: '営業で使う備品', group: { id: 'team', path: 'sales/team', name: '営業1課' }, share: { scope: 'private', groupIds: [], extraPersonIds: [] } })
    const restored = restoreCreateDraft(changed, { ...session, step: 'share' })
    expect(restored.step).toBe('confirm')
    expect(restored.values).toMatchObject({ displayName: changed.displayName, description: changed.description, groupId: 'team', scope: 'private', shareGroupIds: [] })
    expect(restored.progress).toEqual({ ...session.progress, draft: changed })
    expect(restored.phase).toBeUndefined()
  })
  test('a share scope this console does not know is never carried into the form: resume asks for the audience first', () => {
    const unknown = appOf({ ...wireDraft, share: { scope: 'partners-only', groupIds: [], extraPersonIds: [] } })
    expect(unknown.share.scope).toEqual({ kind: 'unknown' })
    const restored = restoreCreateDraft(unknown, session)
    expect(restored.step).toBe('share')
    expect(restored.values.scope).toBe('private')
  })
  test('without stored origin, the draft is kept and the user chooses how to finish it', () => {
    const restored = restoreCreateDraft(draft)
    expect(restored.step).toBe('start')
    expect(restored.progress.draft?.id).toBe(draft.id)
    expect(restored.values.displayName).toBe(draft.displayName)
  })
})
