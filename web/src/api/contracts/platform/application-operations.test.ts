import { describe, test } from 'bun:test'
import { assertWireContractCases } from '../../testing/wire-contract-cases'
import { applicationOperationsContract } from './application-operations'

const answer = (...names: string[]) => ({
  projectId: 'commerce', application: 'orders', canManage: true,
  actions: names.map((action) => ({ action, grants: [] })),
})
const denied = { manage: false, editEnvironment: false, readData: false, writeData: false, prepareFirstUrl: false }
/** `answer` manages the Application: management alone grants no other operation. */
const managing = { ...denied, manage: true }

describe('application operations', () => {
  test('management is not a DB grant, and read and write each require both actions on this target', () => {
    const read = answer('project.database.read', 'project.database.data.read')
    assertWireContractCases(applicationOperationsContract('commerce', 'orders'), [
      { name: 'management only', variant: 'empty', path: '/actions', wire: answer(), expect: { accept: true, value: managing } },
      { name: 'wrong project', variant: 'unknown', path: '/projectId', wire: { ...read, projectId: 'sales' }, expect: { accept: false } },
      { name: 'different application', variant: 'unknown', path: '/application', wire: { ...read, application: 'inventory' }, expect: { accept: false } },
      { name: 'data read alone', variant: 'present', path: '/', wire: answer('project.database.data.read', 'project.database.write'), expect: { accept: true, value: managing } },
      { name: 'crossed data and config', variant: 'present', path: '/', wire: answer('project.database.read', 'project.database.data.write'), expect: { accept: true, value: managing } },
      { name: 'read only', variant: 'present', path: '/', wire: read, expect: { accept: true, value: { ...managing, readData: true } } },
      { name: 'environment only', variant: 'present', path: '/', wire: answer('project.application.write'), expect: { accept: true, value: { ...managing, editEnvironment: true } } },
      { name: 'row write only', variant: 'present', path: '/', wire: answer('project.database.write', 'project.database.data.write'), expect: { accept: true, value: { ...managing, writeData: true } } },
    ])
  })

  test('the first URL needs both management of this application and network writes', () => {
    assertWireContractCases(applicationOperationsContract('commerce', 'orders'), [
      { name: 'manager with network write', variant: 'present', path: '/', wire: answer('project.network.write'), expect: { accept: true, value: { ...managing, prepareFirstUrl: true } } },
      { name: 'network write without management', variant: 'present', path: '/canManage', wire: { ...answer('project.network.write'), canManage: false }, expect: { accept: true, value: denied } },
      { name: 'management without network write', variant: 'present', path: '/actions', wire: answer('project.application.write'), expect: { accept: true, value: { ...managing, editEnvironment: true } } },
    ])
  })
})
