// 「AI と作る」 pressed again with the same words resumes the session it started
// before instead of opening another one: /new keeps the typed intent across
// visits, so a second press (back button, reload, retry) otherwise multiplies
// 作りかけ. A draft whose app was already created is a different thing.
import type { BuildDraft } from '../contracts/build'
import { sameBuildOpening } from './questions'

export async function findResumableDraft(drafts: readonly BuildDraft[], intent: string, belongsToStart: (id: string) => boolean): Promise<BuildDraft | undefined> {
  const wanted = intent.trim()
  if (!wanted) return undefined
  let newest: BuildDraft | undefined
  for (const draft of drafts) {
    // A private plan is never adopted by an AI start: it leaves private planning only by its owner's explicit consent.
    if (draft.planningOnly || draft.phase.kind !== 'known' || draft.phase.value === 'created' || draft.phase.value === 'archived' || draft.createdApplicationStackId) continue
    if (newest && Date.parse(draft.updatedAt) <= Date.parse(newest.updatedAt)) continue
    if (await sameBuildOpening(draft.intent, wanted) && belongsToStart(draft.id)) newest = draft
  }
  return newest
}
