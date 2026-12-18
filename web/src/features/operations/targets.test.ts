import { describe, expect, test } from 'bun:test'
import type { AppStack, PlatformApplication } from '../../model/contracts/app'
import { operationsTargets } from './targets'

const stack = (id: string, fields: Partial<AppStack> = {}): AppStack => ({
  id, projectId: 'commerce', templateId: 'web-postgres', sourceKind: { kind: 'known', value: 'application-source-repository' }, ...fields,
})
const application = (id: string, fields: Partial<PlatformApplication> = {}): PlatformApplication => ({
  id, name: id, defaultBranchId: 'production', status: {}, ...fields,
})

describe('operations targets', () => {
  test('use the stack’s own Application and branch, never the stack id or another row', () => {
    const targets = operationsTargets({
      applications: [application('stack-a'), application('app-a', { name: '勤怠', defaultBranchId: 'main' })],
      stacks: [stack('stack-a', { applicationId: 'app-a', branchId: 'staging', databaseComponentId: 'app-a-db' })],
    }, new Set())
    expect(targets.map(({ applicationId, branchId, label, stack: row }) => ({ applicationId, branchId, label, stack: row.id }))).toEqual([
      { applicationId: 'app-a', branchId: 'staging', label: '勤怠', stack: 'stack-a' },
    ])
  })

  test('leave out stacks listed on the screen, unbound stacks and Applications that are unreadable or going away', () => {
    const targets = operationsTargets({
      applications: [
        application('listed'), application('deleting', { deleting: true }),
        application('unresolved', { defaultBranchId: '', status: { reason: { kind: 'known', value: 'default_branch_unresolved' } } }),
        application('kept'),
      ],
      stacks: [
        stack('listed', { applicationId: 'listed' }), stack('unbound'), stack('orphan', { applicationId: 'missing' }),
        stack('deleting', { applicationId: 'deleting' }), stack('unresolved', { applicationId: 'unresolved' }), stack('kept', { applicationId: 'kept' }),
      ],
    }, new Set(['listed']))
    expect(targets.map((target) => target.stack.id)).toEqual(['kept'])
    expect(targets[0]!.branchId).toBe('production')
  })

  test('tell apart stacks of the same Application by their stack id', () => {
    const targets = operationsTargets({
      applications: [application('nippo', { name: '日報' })],
      stacks: [stack('nippo-b', { applicationId: 'nippo' }), stack('nippo-a', { applicationId: 'nippo' })],
    }, new Set())
    expect(targets.map((target) => target.label)).toEqual(['日報 · nippo-a', '日報 · nippo-b'])
  })
})
