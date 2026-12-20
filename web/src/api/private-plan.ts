// A new application's private plan (a draft saved with `planningOnly`): the owner's own words, saved by hand, never
// sent to a model by saving or opening it. Consulting the AI and starting the implementation are two further,
// separately consented writes; Platform rechecks the caller's live authority for each of them. The per-operation
// prerequisites (`planning`) come with the creation capabilities (api/build.ts `draftCapabilities`).
//
// Every write that changes the stored plan is conditional on the exact `ETag` of the version the user saw
// (`If-Match`, sent unchanged): a version changed meanwhile answers 412 and nothing is written. The first plan after
// the transition is bound the same way: to the transitioned version (`If-Match`) and to the specification the owner
// approved (`expectedSpecSha256`).
import type { BuildDraft, BuildGeneration, BuildTurn } from '../model/contracts/build'
import {
  createApplicationDraftContract, createConversationTurnContract, createPlanGenerationContract, getApplicationDraftContract, updateApplicationDraftContract,
} from './contracts/platform/build'
import { apiGateway, type ApiGateway } from './gateway'

/** A read (or write answer) of a private plan together with the validator of exactly that version. */
export interface PrivatePlanRead { draft: BuildDraft; etag: string | undefined }

/** What the owner edits by hand before the implementation starts (Platform accepts no other private field here). */
export interface PrivatePlanChange { title?: string; intent?: string }

/**
 * What the first plan is bound to: the version the transition answered (or the read back version whose content was
 * verified to be the approved one) and the SHA-256 of the specification the owner approved.
 */
export interface FirstPlanBinding { etag: string; specSha256: string }

/**
 * The generation key Platform replays for the next plan of a draft, in the build session's format (use-build-session.ts
 * `attemptKey`): fixed by what the draft holds, so a resend after an uncertain answer replays the same plan (also
 * after a reload), and only a plan that definitively ended (a new last generation) makes the next attempt a new one.
 */
export function planKey(draft: Pick<BuildDraft, 'id' | 'conversationTurns' | 'creationPlanGenerations'>): string {
  return `build-plan-${draft.id}-${draft.conversationTurns.at(-1)?.id ?? 'initial'}-${draft.creationPlanGenerations.at(-1)?.id ?? 'initial'}`
}

const utf8 = new TextEncoder()

/** Lowercase hex SHA-256 of the UTF-8 specification, as Platform compares `expectedSpecSha256`. */
export async function specSha256(spec: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8.encode(spec))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export interface PrivatePlanApi {
  save(projectId: string, plan: { title: string; intent: string }, idempotencyKey: string): Promise<BuildDraft>
  read(projectId: string, draftId: string, signal?: AbortSignal): Promise<PrivatePlanRead>
  edit(projectId: string, draftId: string, change: PrivatePlanChange, etag: string): Promise<BuildDraft>
  startImplementation(projectId: string, draftId: string, etag: string): Promise<PrivatePlanRead>
  consult(projectId: string, draftId: string, message: string, idempotencyKey: string, etag: string): Promise<BuildTurn>
  plan(projectId: string, draft: Pick<BuildDraft, 'id' | 'conversationTurns' | 'creationPlanGenerations'>, binding: FirstPlanBinding): Promise<BuildGeneration>
}

export function createPrivatePlanApi(gateway: ApiGateway): PrivatePlanApi {
  return {
    /**
     * Saves the owner's words only: no model, no workspace, no repository. The key replays a lost answer. The creation
     * kind is explicit: Platform stores it unchanged, and the transitioned draft is read as a creation everywhere.
     */
    save(projectId: string, plan: { title: string; intent: string }, idempotencyKey: string): Promise<BuildDraft> {
      return gateway.platform(createApplicationDraftContract, { projectId, kind: 'creation', title: plan.title, intent: plan.intent, planningOnly: true }, { idempotencyKey })
    },

    async read(projectId: string, draftId: string, signal?: AbortSignal): Promise<PrivatePlanRead> {
      let etag: string | undefined
      const draft = await gateway.platform(getApplicationDraftContract, { projectId, id: draftId }, { signal, onETag: (value) => { etag = value } })
      return { draft, etag }
    },

    edit(projectId: string, draftId: string, change: PrivatePlanChange, etag: string): Promise<BuildDraft> {
      return gateway.platform(updateApplicationDraftContract, { projectId, id: draftId, ...change }, { ifMatch: etag })
    },

    /** The explicit private → executable transition of exactly the version the owner approved; keeps the answer's validator. */
    async startImplementation(projectId: string, draftId: string, etag: string): Promise<PrivatePlanRead> {
      let answered: string | undefined
      const draft = await gateway.platform(updateApplicationDraftContract, { projectId, id: draftId, startImplementation: true }, { ifMatch: etag, onETag: (value) => { answered = value } })
      return { draft, etag: answered }
    },

    /** One consultation turn the owner sent; its caller-held key replays a lost answer instead of asking twice. */
    consult(projectId: string, draftId: string, message: string, idempotencyKey: string, etag: string): Promise<BuildTurn> {
      return gateway.platform(createConversationTurnContract, { projectId, id: draftId, kind: 'conversation', message }, { idempotencyKey, ifMatch: etag })
    },

    /**
     * A plan after the transition (the existing generation route), only for the bound version and approved
     * specification. A resend for the same draft state uses the same key: Platform replays an admitted plan first.
     */
    plan(projectId: string, draft: Pick<BuildDraft, 'id' | 'conversationTurns' | 'creationPlanGenerations'>, binding: FirstPlanBinding): Promise<BuildGeneration> {
      return gateway.platform(createPlanGenerationContract, { projectId, id: draft.id, expectedSpecSha256: binding.specSha256 }, { idempotencyKey: planKey(draft), ifMatch: binding.etag })
    },
  }
}

export const privatePlanApi = createPrivatePlanApi(apiGateway)
