// 「下書きとして保存」 on the new-app page: the owner's words become a private plan; no model, workspace or repository
// is involved, and no department is needed (an employee with none, one or several may save). The caller's current
// department is recorded with the plan only when there is one; otherwise none is recorded, and none is ever chosen
// for the plan later on its own. Pressing it again with the same words (and the same department, or again none)
// opens the plan made before instead of a second one; a save whose answer was lost is resent under its kept key, so
// Platform replays it.
import { listDrafts } from '../../../api/build'
import { privatePlanApi, type PrivatePlanApi } from '../../../api/private-plan'
import type { BuildDraftList } from '../../../model/contracts/build'
import { readBuildGroup, rememberBuildGroup, titleFromIntent } from '../session'
import { pendingSave, planWriteOutcome, PrivatePlanUnconfirmed } from './storage'

export interface SavePlanDeps {
  api: Pick<PrivatePlanApi, 'save'>
  list: (projectId: string) => Promise<BuildDraftList>
}

const defaultDeps: SavePlanDeps = { api: privatePlanApi, list: listDrafts }

export async function savePrivatePlan(projectId: string, intent: string, owner: { subject: string; groupId?: string }, deps: SavePlanDeps = defaultDeps): Promise<{ id: string }> {
  const words = intent.trim()
  if (!words || !owner.subject) throw new Error('A private plan needs words and a signed-in owner')
  const drafts = await deps.list(projectId)
  const existing = drafts.data.find((draft) => draft.planningOnly === true && draft.projectId === projectId && draft.intent === words
    && draft.ownerIdentity?.subject === owner.subject && readBuildGroup(projectId, owner.subject, draft.id) === owner.groupId)
  if (existing) {
    pendingSave.settle(projectId, owner.subject)
    return existing
  }
  const pending = pendingSave.begin(projectId, owner.subject, words, owner.groupId ? { groupId: owner.groupId } : {})
  try {
    const draft = await deps.api.save(projectId, { title: titleFromIntent(words), intent: words }, pending.key)
    // Only a confirmed private plan of this owner in this Project opens (fail closed: anything else would open the
    // build page, which sends the words to AI on its own).
    if (draft.planningOnly !== true || draft.projectId !== projectId || draft.ownerIdentity?.subject !== owner.subject) throw new PrivatePlanUnconfirmed()
    if (owner.groupId) rememberBuildGroup(projectId, owner.subject, draft.id, owner.groupId)
    pendingSave.settle(projectId, owner.subject)
    return draft
  } catch (error) {
    // Only an answer saying nothing was written lets the key go; otherwise the next press replays it.
    if (planWriteOutcome(error) !== 'unconfirmed') pendingSave.settle(projectId, owner.subject)
    throw error
  }
}
