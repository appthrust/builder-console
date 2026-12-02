// A proposal whose apply stopped (ApplyFailed) leaves the improvement session open: the proposer can write, and
// 「もう一度提案する」 sends the same proposal again through one start, never two.
import { afterEach, beforeEach, expect, spyOn, test, type Mock } from 'bun:test'
import type { ApplicationDraft } from '@appthrust/api-schema/platform-api'
import { ORPCError } from '@orpc/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { preserveLanguage } from '../../../test/language'
import * as buildApi from '../../api/build'
import { getSourceChangeProposalContract } from '../../api/contracts/platform/proposal'
import { apiGateway } from '../../api/gateway'
import { buildDraftOptions } from '../../api/queries/build'
import { draftOf } from '../../api/testing/build-domain'
import { proposalOf, proposalWire } from '../../api/testing/proposal-domain'
import { buildCopy } from '../../model/build/copy'
import { setLanguage } from '../../shell/language'
import { implementationTodoId } from '../build/implement/state'
import { ImproveConversation } from './conversation'
import { text } from './copy'
import { useImproveSession } from './use-improve-session'

const at = '2026-12-01T00:00:00Z'
const tasks = [{ title: '一覧に絞り込みを足す', description: '状態で絞り込めるようにする。', acceptanceCriteria: ['絞り込める'] }]
const taskId = implementationTodoId(tasks[0]!.title, 0)
// Every task was made and submitted; the owner accepted it and applying it stopped.
const draft = draftOf({
  id: 'draft-1', projectId: 'p1', kind: 'improvement', title: '見積作成', intent: '一覧に絞り込みを足したい', phase: 'created',
  specMarkdown: '', architectureMarkdown: '', creationPlanGenerations: [], conversationTurns: [], creationExecutions: [], createdSourceRepositories: [],
  ownerUserId: 'owner', createdAt: at, updatedAt: at, createdApplicationId: 'mitsumori', createdApplicationStackId: 'mitsumori', proposalId: 'proposal-1',
  creationPlan: { summary: '絞り込み', markdown: '# 絞り込み', representation: ['ApplicationStack'], implementationHandoff: { summary: '絞り込み', workspaceMode: 'application-develop', targetApplicationRef: 'createdApplicationId', sourceRepositoryStrategy: 'existing-source-repository', tasks } },
  implementationRuns: [{ id: 'r1', status: 'succeeded', startedAt: at, finishedAt: at, devWorkspaceId: '', taskIds: [taskId], tasks: [{ id: taskId, title: tasks[0]!.title, status: 'done' }] }],
} satisfies ApplicationDraft)
const blocked = () => new ORPCError('CONFLICT', { status: 409, data: { body: { error: { code: 'source_change_proposal_run_blocked', message: 'source change proposal is awaiting review, applying, or closed' } } } })

let root: Root
let container: HTMLDivElement
let client: QueryClient
let restoreLanguage: () => void
let spies: Mock<(...args: never[]) => unknown>[]
let start: { promise: Promise<never>; reject(reason: unknown): void }

function Session() {
  const session = useImproveSession('p1', draft)
  return <ImproveConversation draft={draft} state={session.state} locked={session.locked} review={session.review} applyFailed={session.applyFailed} starting={session.implementation.pending} startFailure={session.implementation.requestFailure} onSend={session.send} onRetrySend={session.retrySend} onStart={session.start} onConfirmSend={session.confirmSend} onConfirmStart={session.implementation.confirm} />
}

async function settle() {
  for (let index = 0; index < 8; index++) await act(async () => { await Bun.sleep(1) })
}

const resubmit = () => [...container.querySelectorAll('button')].find((button) => button.textContent === text.proposal.resubmit)

beforeEach(async () => {
  restoreLanguage = preserveLanguage()
  setLanguage('ja')
  start = Promise.withResolvers<never>()
  spies = [
    spyOn(buildApi, 'createImplementationRun').mockImplementation((() => start.promise) as never),
    spyOn(buildApi, 'getDraft').mockResolvedValue(draft),
    spyOn(apiGateway, 'platform').mockImplementation((async (contract: unknown) => {
      if (contract !== getSourceChangeProposalContract) throw new Error('unexpected Platform call')
      return proposalOf(proposalWire({ phase: 'ApplyFailed', decisions: [{ subject: 'sub-yamada', decision: 'Accept', at }] }))
    }) as typeof apiGateway.platform),
  ] as unknown as Mock<(...args: never[]) => unknown>[]
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(buildDraftOptions('p1', draft.id).queryKey, draft)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root.render(<QueryClientProvider client={client}><Session /></QueryClientProvider>) })
  await settle()
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  client.clear()
  for (const spy of spies) spy.mockRestore()
  restoreLanguage()
})

test('an ApplyFailed session takes messages and offers 「もう一度提案する」, which starts once however often it is pressed', async () => {
  expect(container.textContent).toContain(buildCopy.failure.run.proposalApplyFailed.title)
  expect(container.querySelector('textarea')!.disabled).toBe(false)
  const button = resubmit()!
  expect(button.disabled).toBe(false)
  await act(async () => { button.click(); button.click() })
  await settle()
  await act(async () => { resubmit()!.click() })
  expect(spies[0]).toHaveBeenCalledTimes(1)
  // Nothing is left to make: the start carries no task selection, so Platform sends the proposal again as it is.
  expect(spies[0]!.mock.calls[0]).toEqual(['p1', draft.id, undefined] as never)
  expect(resubmit()!.disabled).toBe(true)

  // An older Platform refuses the run: said in the user's words, once, and not offered again.
  await act(async () => { start.reject(blocked()) })
  await settle()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(buildCopy.failure.run.proposalPending.title)
  expect(resubmit()!.disabled).toBe(true)
  expect(spies[0]).toHaveBeenCalledTimes(1)
})
