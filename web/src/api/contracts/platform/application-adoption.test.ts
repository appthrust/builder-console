import { describe, expect, test } from 'bun:test'
import { assertWireContractCases } from '../../testing/wire-contract-cases'
import { authorityCoverageContract, createAuthorityBindingContract } from './application-adoption'

const user = { kind: 'User' as const, issuer: 'https://id.example.com', subject: 'sub-1' }
const entry = { application: 'zaiko', applicationUid: 'uid-1', management: 'unmanaged', applicationManagers: 0, appInstallationManaged: false, candidates: [{ source: 'creator-grant-owed', strength: 'protected', subject: user }] }
const coverage = { projectId: 'pj', projectUID: 'pj-uid', applications: [entry] }

describe('authority coverage', () => {
  test('read with the published contract: a strength it does not define is refused, never read as a candidate; another Project is refused', () => {
    assertWireContractCases(authorityCoverageContract('pj'), [
      { name: 'the published shape', variant: 'present', path: '/', wire: coverage, expect: { accept: true, check: (value) => {
        expect(value.applications[0]?.candidates[0]?.strength).toBe('protected')
      } } },
      { name: 'a strength outside the published contract', variant: 'unknown', path: '/applications/*/candidates/*/strength', wire: { ...coverage, applications: [{ ...entry, candidates: [{ ...entry.candidates[0], strength: 'inferred' }] }] }, expect: { accept: false } },
      { name: 'an answer for another Project', variant: 'present', path: '/projectId', wire: { ...coverage, projectId: 'pj-other' }, expect: { accept: false } },
      { name: 'without the installation flag nothing says whether a person is needed', variant: 'absent', path: '/applications/*/appInstallationManaged', wire: { ...coverage, applications: [{ ...entry, appInstallationManaged: undefined }] }, expect: { accept: false } },
    ])
  })
})

describe('creating the adoption binding', () => {
  const request = { projectId: 'pj', role: 'Admin', subjects: [user] }
  const binding = { name: 'adopted-uid-1', role: 'Admin', projectId: 'pj', application: 'zaiko', subjects: [user] }
  test('success only when the answer is the binding asked for: its Project, Application, name, role and subjects', () => {
    assertWireContractCases(createAuthorityBindingContract('zaiko', 'adopted-uid-1', request), [
      { name: 'the requested binding', variant: 'present', path: '/', wire: binding, expect: { accept: true } },
      { name: 'another Project', variant: 'present', path: '/projectId', wire: { ...binding, projectId: 'pj-other' }, expect: { accept: false } },
      { name: 'another role', variant: 'present', path: '/role', wire: { ...binding, role: 'Viewer' }, expect: { accept: false } },
      { name: 'other subjects', variant: 'present', path: '/subjects', wire: { ...binding, subjects: [{ kind: 'Group', name: 'everyone' }] }, expect: { accept: false } },
      { name: 'an extra subject', variant: 'present', path: '/subjects', wire: { ...binding, subjects: [user, { kind: 'Group', name: 'everyone' }] }, expect: { accept: false } },
      { name: 'another binding name', variant: 'present', path: '/name', wire: { ...binding, name: 'adopted-uid-2' }, expect: { accept: false } },
      { name: 'another Application', variant: 'present', path: '/application', wire: { ...binding, application: 'nippo' }, expect: { accept: false } },
    ])
  })
})
