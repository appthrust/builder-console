import { expect, test } from 'bun:test'
import { createPrivatePlanApi, planKey, specSha256 } from './private-plan'
import { createTestGateway } from './testing/gateway'

const at = '2026-12-21T00:00:00Z'
const plan = {
  id: 'plan-1', projectId: 'commerce', title: '在庫', intent: '在庫を数えたい', specMarkdown: '', architectureMarkdown: '', phase: 'specifying',
  planningOnly: true, ownerUserId: 'alice', ownerIdentity: { issuer: 'https://id.test', subject: 'sub-alice', login: 'alice' }, createdAt: at, updatedAt: at,
}
const ETAG = '"v1-9f86d081"'

function recorder(answer: (request: Request) => Response) {
  const requests: { method: string; path: string; headers: Headers; body: unknown }[] = []
  const api = createPrivatePlanApi(createTestGateway({
    platformFetch: async (request) => {
      const text = request.method === 'GET' ? '' : await request.clone().text()
      requests.push({ method: request.method, path: new URL(request.url).pathname, headers: request.headers, body: text ? JSON.parse(text) : undefined })
      return answer(request)
    },
  }))
  return { api, requests }
}

test('a private plan read keeps the exact ETag of that response, and none when the answer has no validator', async () => {
  const { api } = recorder(() => Response.json(plan, { headers: { ETag: ETAG } }))
  const read = await api.read('commerce', 'plan-1')
  expect(read.etag).toBe(ETAG)
  expect(read.draft.planningOnly).toBe(true)

  const bare = recorder(() => Response.json(plan))
  expect((await bare.api.read('commerce', 'plan-1')).etag).toBeUndefined()
})

test('starting the implementation sends only the transition, conditional on exactly the approved version, and keeps the answer’s validator', async () => {
  const { api, requests } = recorder(() => Response.json({ resource: { ...plan, planningOnly: undefined } }, { headers: { ETag: '"v2-transitioned"' } }))
  const started = await api.startImplementation('commerce', 'plan-1', ETAG)
  expect(started.draft.planningOnly).toBeUndefined()
  // The first plan is bound to the transitioned version, never to the one before it.
  expect(started.etag).toBe('"v2-transitioned"')
  const [patch] = requests
  expect(patch?.method).toBe('PATCH')
  expect(patch?.path).toBe('/api/v1/projects/commerce/application-drafts/plan-1')
  // Never a wildcard, never re-quoted: the server compares it byte for byte.
  expect(patch?.headers.get('If-Match')).toBe(ETAG)
  expect(patch?.body).toEqual({ startImplementation: true })
})

test('saving a plan asks for no model and replays under the caller-held key; editing it is conditional', async () => {
  const { api, requests } = recorder((request) => Response.json({ resource: plan }, { status: request.method === 'POST' ? 201 : 200 }))
  await api.save('commerce', { title: '在庫', intent: '在庫を数えたい' }, 'save-key-1')
  await api.edit('commerce', 'plan-1', { intent: '在庫と棚卸し' }, ETAG)
  const [save, edit] = requests
  // The creation kind is explicit: the transitioned draft is a creation for every consumer.
  expect(save?.body).toEqual({ kind: 'creation', title: '在庫', intent: '在庫を数えたい', planningOnly: true })
  expect(save?.headers.get('Idempotency-Key')).toBe('save-key-1')
  expect(save?.headers.get('If-Match')).toBeNull()
  expect(edit?.body).toEqual({ intent: '在庫と棚卸し' })
  expect(edit?.headers.get('If-Match')).toBe(ETAG)
})

test('a consultation is one conversation turn under its kept key, and the first plan reuses the build session key', async () => {
  const turn = { id: 'turn-1', kind: 'conversation', status: 'pending', startedAt: at, userMessage: '誰が使う？' }
  const { api, requests } = recorder((request) => new URL(request.url).pathname.endsWith('/conversation-turns')
    ? Response.json({ resource: turn }, { status: 202 })
    : Response.json({ resource: { id: 'gen-1', status: 'pending', startedAt: at, devWorkspaceId: 'ws-1' } }, { status: 202 }))
  // A private consultation answers without a workspace.
  expect((await api.consult('commerce', 'plan-1', '誰が使う？', 'consult-key-1', ETAG)).devWorkspaceId).toBeUndefined()
  const spec = await specSha256('# Application Draft\n\n## Initial Intent\n\n在庫を数えたい\n')
  await api.plan('commerce', { id: 'plan-1', conversationTurns: [], creationPlanGenerations: [] }, { etag: '"v2-transitioned"', specSha256: spec })
  const [consult, generation] = requests
  expect(consult?.body).toEqual({ kind: 'conversation', message: '誰が使う？' })
  expect(consult?.headers.get('Idempotency-Key')).toBe('consult-key-1')
  expect(consult?.headers.get('If-Match')).toBe(ETAG)
  expect(generation?.path).toBe('/api/v1/projects/commerce/application-drafts/plan-1/creation-plan-generations')
  expect(generation?.headers.get('Idempotency-Key')).toBe('build-plan-plan-1-initial-initial')
  // Bound to the transitioned version and to exactly the approved specification.
  expect(generation?.headers.get('If-Match')).toBe('"v2-transitioned"')
  expect(generation?.body).toEqual({ expectedSpecSha256: spec })
  expect(planKey({ id: 'plan-1', conversationTurns: [{ id: 'turn-9' } as never], creationPlanGenerations: [] })).toBe('build-plan-plan-1-turn-9-initial')
  // After a plan that definitively failed, the next attempt is a new request; the same state always the same key.
  expect(planKey({ id: 'plan-1', conversationTurns: [], creationPlanGenerations: [{ id: 'gen-1' } as never] })).toBe('build-plan-plan-1-initial-gen-1')
})

test('the approved specification is pinned by the lowercase hex SHA-256 of its UTF-8 bytes, as Platform compares it', async () => {
  expect(await specSha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  // Multi-byte text hashes its UTF-8 encoding, not UTF-16 code units.
  expect(await specSha256('在庫')).toBe('ee34caad192a015d4f88759c18c63b25e2cba4475a45cebf33771c924a91844a')
})
