import { describe, expect, test } from 'bun:test'
import { businessAppOf } from '../api/testing/app-domain'
import {
  joinCoverage,
  needsManager,
  resolvePerson,
  rowName,
  suggestionFor,
  type AdoptionRow,
} from './application-adoption'
import type { AdoptionCandidate, AuthorityCoverage, CoverageApplication } from './contracts/adoption'
import type { Person } from './contracts/console'

const ISSUER = 'https://id.example.com/realms/acme'
const person = (id: string, extra: Partial<Person> = {}): Person =>
  ({ id, subject: `sub-${id}`, pending: false, email: `${id}@example.com`, displayName: id.toUpperCase(), avatarVersion: null, ...extra })
const consoleApp = (fields: Record<string, unknown>) => businessAppOf({
  id: 'a', slug: 'zaiko', path: 'sales/zaiko', displayName: '在庫', description: '', icon: '', tags: [], owners: [person('yamada')], createdBy: person('yamada'),
  stackId: 'zaiko', appName: 'zaiko', share: { scope: 'private', groupIds: [], extraPersonIds: [] }, createdAt: '', updatedAt: '',
  guide: '', capabilities: [], screenshots: [], contribution: { scope: 'off' }, ...fields,
})
const candidate = (subject: string, strength: AdoptionCandidate['strength']): AdoptionCandidate =>
  ({ source: strength === 'protected' ? 'creator-grant-owed' : 'creator-record', strength, subject: { kind: 'User', issuer: ISSUER, subject } })
const application = (application: string, fields: Partial<CoverageApplication> = {}): CoverageApplication => ({
  application, applicationUid: `uid-${application}`, management: 'unmanaged', applicationManagers: 0,
  appInstallationManaged: false, candidates: [], ...fields,
})
const coverage = (...applications: CoverageApplication[]): AuthorityCoverage => ({ projectId: 'pj', projectUID: 'pj-uid', applications })
const groups = [{ id: 'g-sales', name: '営業部' }]

describe('joining coverage with Console records', () => {
  test('a Console app joins by its bound Application id, else its app name; a Platform-only Application keeps its name', () => {
    const rows = joinCoverage(
      coverage(application('zaiko-x1'), application('old-report'), application('nippo')),
      [consoleApp({ id: 'a1', displayName: '在庫', applicationId: 'zaiko-x1' }), consoleApp({ id: 'a2', displayName: '日報', appName: 'nippo' }), consoleApp({ id: 'a3', appName: 'zaiko-x1' })],
      groups,
    )
    const byName = new Map(rows.map((row) => [row.application, row]))
    expect(rowName(byName.get('zaiko-x1')!)).toBe('在庫')
    // `a3` names the same Application only by app name, so it joins too.
    expect(byName.get('zaiko-x1')!.consoleApps.map((app) => app.id)).toEqual(['a1', 'a3'])
    expect(rowName(byName.get('old-report')!)).toBe('old-report')
    expect(byName.get('old-report')!.consoleApps).toEqual([])
    expect(rowName(byName.get('nippo')!)).toBe('日報')
  })

  test('hints are deduplicated across records; removed people are counted, never named; the department reads by name', () => {
    const [row] = joinCoverage(coverage(application('zaiko')), [
      consoleApp({ id: 'a1', owners: [person('yamada'), { unknown: true, id: 'gone', displayName: '' }], createdBy: person('sato'), managementGroupId: 'g-sales' }),
      consoleApp({ id: 'a2', owners: [person('yamada')], createdBy: { unknown: true, id: 'gone', displayName: '' }, managementGroupId: 'g-missing' }),
    ], groups)
    expect(row!.owners.map((owner) => owner.id)).toEqual(['yamada'])
    expect(row!.removedOwners).toBe(1)
    expect(row!.creators.map((creator) => creator.id)).toEqual(['sato'])
    expect(row!.departments).toEqual(['営業部', 'g-missing'])
  })

  test('candidates read protected first, then recorded', () => {
    const [row] = joinCoverage(coverage(application('zaiko', {
      candidates: [candidate('rec', 'recorded'), candidate('prot', 'protected')],
    })), [], groups)
    expect(row!.candidates.map((entry) => entry.subject.subject)).toEqual(['prot', 'rec'])
  })

  test('an installation-owned Application never needs a person', () => {
    const [row] = joinCoverage(coverage(application('tracker', { appInstallationManaged: true })), [], groups)
    expect(needsManager(row!)).toBe(false)
  })
})

describe('a Console person as a Platform user', () => {
  const yamada = person('yamada')
  const profile = (fields: Partial<{ issuer: string; subject: string; email: string }> = {}) =>
    ({ issuer: ISSUER, subject: 'sub-yamada', email: 'Yamada@Example.com', displayName: '山田', ...fields })

  test('exactly one profile with the same subject and email (any case) is the person, with its issuer', () => {
    expect(resolvePerson(yamada, [profile(), profile({ subject: 'sub-other', email: 'yamada@example.com' })]))
      .toEqual({ kind: 'User', issuer: ISSUER, subject: 'sub-yamada' })
  })

  test('the same subject under two issuers, another email or another subject is not this person', () => {
    expect(resolvePerson(yamada, [profile(), profile({ issuer: 'https://guests.example.com' })])).toBeUndefined()
    expect(resolvePerson(yamada, [profile({ email: 'someone@example.com' })])).toBeUndefined()
    expect(resolvePerson(yamada, [profile({ subject: 'sub-yamada-2' })])).toBeUndefined()
    expect(resolvePerson(yamada, [])).toBeUndefined()
  })

  test('a pending person (no subject yet) never resolves, even when a profile shares the email', () => {
    expect(resolvePerson(person('yamada', { subject: null, pending: true }), [profile()])).toBeUndefined()
  })
})

describe('the suggested first manager (D5)', () => {
  const row = (fields: Partial<AdoptionRow>): AdoptionRow => ({
    application: 'zaiko', applicationUid: 'uid', management: 'unmanaged', managers: 0, installation: false, candidates: [],
    consoleApps: [], owners: [], creators: [], departments: ['営業部'], removedOwners: 0, ...fields,
  })
  const resolvedPeople = () => ({ state: 'resolved', user: { kind: 'User', issuer: ISSUER, subject: 'sub-yamada' } })

  test('only a protected Platform candidate is suggested', () => {
    expect(suggestionFor(row({ candidates: [candidate('prot', 'protected'), candidate('rec', 'recorded')] }))?.subject.subject).toBe('prot')
  })

  test('a recorded candidate, Console owners and the creator are never suggested, even when they resolve', () => {
    // The second argument is how the earlier rule resolved Console people; the rule no longer reads them.
    const call = suggestionFor as (row: AdoptionRow, resolution?: unknown) => unknown
    expect(call(row({ candidates: [candidate('rec', 'recorded')], owners: [person('yamada')] }), resolvedPeople)).toBeUndefined()
    expect(call(row({ owners: [person('yamada')], creators: [person('sato')] }), resolvedPeople)).toBeUndefined()
  })
})
