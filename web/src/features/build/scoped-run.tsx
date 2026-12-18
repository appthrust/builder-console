import { useMutation } from '@tanstack/react-query'
import { useEffect } from 'react'
import { stopImplementationRun } from '../../api/build'
import { jobState, type BuildDraft } from '../../model/contracts/build'
import { useShell } from '../../shell/use-shell'
import { Button, Notice } from '../../ui'
import { aiText } from './ai-access'
import { forgetBuildSession } from './session'

// Persist only the run handle, not its contents. It confers no authority: cancellation verifies
// the initiator, project, draft and run again, including when the detail URL is now a 404.
function stopKey(project: string, subject: string, draftId: string) {
  return `builder-console:stop:${JSON.stringify([project, subject, draftId])}`
}

export function useScopedRun(draft: BuildDraft | undefined) {
  const { me } = useShell()
  const run = draft?.implementationRuns.at(-1)
  const runId = draft?.scopedAI && jobState(run) === 'active' ? run?.id : undefined
  useEffect(() => {
    if (!draft) return
    const key = stopKey(me.projectId, me.person.subject, draft.id)
    try {
      if (runId) sessionStorage.setItem(key, runId)
      else sessionStorage.removeItem(key)
    } catch { /* The current view still has its own handle. */ }
  }, [draft?.id, me.projectId, me.person.subject, runId])
  return runId
}

export function StopRun({ draftId, runId }: { draftId: string; runId?: string }) {
  const { me } = useShell()
  const key = stopKey(me.projectId, me.person.subject, draftId)
  const stop = useMutation({
    mutationFn: (id: string) => stopImplementationRun(me.projectId, draftId, id),
    onSuccess: (_, id) => {
      try { if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key) } catch { /* No saved handle. */ }
    },
    retry: false,
  })
  if (stop.isSuccess) return <p role="status" className="text-sm">{aiText.stopped}</p>
  let id = runId
  if (!id) {
    try { id = sessionStorage.getItem(key) ?? undefined } catch { return null }
  }
  if (!id) return null
  return <div className="flex flex-wrap items-center gap-2">
    <Button size="sm" loading={stop.isPending} onClick={() => stop.mutate(id)}>{aiText.stop}</Button>
    {stop.isError ? <p role="alert" className="text-sm text-bad-ink">{aiText.stopFailed}</p> : null}
  </div>
}

export function HiddenDraft({ draftId }: { draftId: string }) {
  useEffect(() => { forgetBuildSession(draftId) }, [draftId])
  return <div className="p-5"><Notice tone="warning" actions={<StopRun draftId={draftId} />}>{aiText.denied}</Notice></div>
}
