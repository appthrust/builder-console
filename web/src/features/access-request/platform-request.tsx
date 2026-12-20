// The person's own request for an app whose users the Platform governs. Only
// the Platform's answer for this exact target decides what is shown; the URL's
// `reason` never enables anything here.
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { AlertCircle, CheckCircle2, Clock3, FileQuestion, Lock } from 'lucide-react'
import { useRef, useState } from 'react'
import { IntentKeys, platformStatus, submitAccessRequest, withdrawAccessRequest } from '../../api/application-iam'
import { isAccessDenied } from '../../api/platform-error'
import { iamKeys } from '../../api/queries/application-iam'
import { copy } from '../../copy'
import { accessRequestCopy as words } from '../../copy/access-request'
import { knownValue } from '../../model/contracts/build'
import { myRequestView, type AudienceRequest, type MyAudienceRequest } from '../../model/application-iam'
import { ActionError, Button, CopyButton, Notice } from '../../ui'
import { StaleNotice, UnconfirmedNotice, useWriteConfirmation } from '../app/notices'
import { MAX_MESSAGE_LENGTH, RequestHeading, RequestMessage } from './request-message'

/** What a successful write says about the caller's own request, before it is read back. */
function answerOf(request: AudienceRequest): MyAudienceRequest {
  const state = knownValue(request.state)
  return state ? { exists: true, state: { kind: 'known', value: state }, id: request.id } : { exists: true, state: { kind: 'unknown' }, id: request.id }
}

export function PlatformRequest({ appName, target, mine, dashboardUrl, personId }: {
  personId: string
  appName: string
  target: string
  mine: UseQueryResult<MyAudienceRequest>
  /** The Dashboard's standard request page for this target, when the console knows the Dashboard. */
  dashboardUrl?: string
}) {
  const queryClient = useQueryClient()
  const [message, setMessage] = useState('')
  const keys = useRef(new IntentKeys())
  const key = iamKeys.mine(target, personId)
  const settle = async (request: AudienceRequest) => {
    // A read that started before the write must not land over its answer.
    await queryClient.cancelQueries({ queryKey: key, exact: true })
    queryClient.setQueryData(key, answerOf(request))
    await queryClient.invalidateQueries({ queryKey: key, exact: true })
  }
  const submit = useMutation({
    mutationFn: (text: string) => submitAccessRequest(target, text, keys.current.key(`submit:${text}`)),
    onSettled: (_data, error, text) => keys.current.settle(`submit:${text}`, error ?? undefined),
    throwOnError: isAccessDenied,
    onSuccess: async (request) => {
      setMessage('')
      await settle(request)
    },
  })
  const withdraw = useMutation({
    mutationFn: (id: string) => withdrawAccessRequest(id, keys.current.key(`withdraw:${id}`)),
    onSettled: (_data, error, id) => keys.current.settle(`withdraw:${id}`, error ?? undefined),
    throwOnError: isAccessDenied,
    onSuccess: settle,
    onError: async (error) => {
      // The owner may have decided the request since the last read.
      if (platformStatus(error) !== 409) return
      await queryClient.invalidateQueries({ queryKey: key, exact: true })
      withdraw.reset()
    },
  })
  const confirmation = useWriteConfirmation([submit.error, withdraw.error], () => { submit.reset(); withdraw.reset() }, () => mine.refetch())
  const answer = mine.data
  if (!answer) return null
  const view = myRequestView(answer, target)
  // A target the Platform no longer discloses answers 404 to a write: the same "not found" as an unknown app.
  const notFound = view.kind === 'none' || platformStatus(submit.error) === 404 || platformStatus(withdraw.error) === 404
  const stale = mine.isError
  const busy = submit.isPending || withdraw.isPending || confirmation.unconfirmed || stale
  const messageLength = Array.from(message).length
  const tooLong = messageLength > MAX_MESSAGE_LENGTH
  const canRequest = !notFound && (view.kind === 'available' || view.kind === 'closed')
  // A closed request, including one withdrawn in another tab, allows a new
  // explicit intent. An older "available" response must not replay a success.
  const canSubmit = !tooLong && !busy && (!submit.isSuccess || view.kind === 'closed')
  const Icon = notFound ? FileQuestion : view.kind === 'granted' ? CheckCircle2 : view.kind === 'pending' || view.kind === 'applying' || view.kind === 'approved' ? Clock3 : view.kind === 'unknown' ? AlertCircle : Lock
  const title = notFound ? words.notFound
    : view.kind === 'granted' ? words.granted
      : view.kind === 'approved' ? words.approved
      : view.kind === 'pending' ? words.sent
        : view.kind === 'applying' ? words.applying
          : view.kind === 'closed' ? words.closed[view.state]
            : view.kind === 'unknown' ? words.unknownState
              : words.needAccess
  const body = notFound ? words.notFoundBody
    : view.kind === 'granted' ? view.returnUrl ? words.grantedBody : words.grantedNoUrlBody
      : view.kind === 'approved' ? words.approvedBody
      : view.kind === 'pending' ? words.sentBody
        : view.kind === 'applying' ? words.applyingBody
          : view.kind === 'closed' ? words.closedBody
            : view.kind === 'unknown' ? words.unknownStateBody
              : words.notShared(appName)
  const writeError = submit.error ?? withdraw.error
  return (
    <>
      {stale ? <StaleNotice updatedAt={mine.dataUpdatedAt} refetching={mine.isFetching} onRetry={() => void mine.refetch()} /> : null}
      <div className="text-center" aria-live="polite">
        <Icon aria-hidden className="mx-auto mb-4 size-8 text-stone-500" />
        <RequestHeading title={title} submitted={submit.isSuccess} withdrawn={withdraw.isSuccess} />
        <p className="mt-3 break-words text-sm leading-relaxed text-stone-600">{body}</p>
      </div>
      {!notFound && (view.kind === 'available' || view.kind === 'pending' || view.kind === 'applying' || view.kind === 'closed' || (view.kind === 'granted' && view.returnUrl)) ? (
        <div className="text-center">
          <p className="text-xs text-stone-500">{words.appUrl}</p>
          <div className="mt-1 flex items-center justify-center gap-1">
            <a href={target} className="min-w-0 break-all text-sm font-medium text-accent-strong hover:underline">{target}</a>
            <CopyButton value={target} label={words.copyUrl} iconOnly />
          </div>
        </div>
      ) : null}
      {canRequest ? (
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault()
          if (canSubmit) submit.mutate(message)
        }}>
          <RequestMessage message={message} length={messageLength} onChange={setMessage} pending={submit.isPending} />
          <Button type="submit" tone="primary" className="w-full" loading={submit.isPending} disabled={!canSubmit}>
            {view.kind === 'closed' ? words.requestAgain : words.request}
          </Button>
        </form>
      ) : null}
      {confirmation.unconfirmed
        ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
        : writeError && !notFound ? platformStatus(writeError) === 429 ? <Notice tone="error">{words.tooMany}</Notice> : <ActionError error={writeError} /> : null}
      {!notFound && view.kind === 'pending' && view.id ? (
        <Button className="w-full" loading={withdraw.isPending} disabled={busy} onClick={() => { if (view.id) withdraw.mutate(view.id) }}>{words.withdraw}</Button>
      ) : null}
      {!notFound && (view.kind === 'applying' || view.kind === 'approved' || (view.kind === 'granted' && !view.returnUrl)) ? <Button className="w-full" loading={mine.isFetching} onClick={() => void mine.refetch()}>{words.recheck}</Button> : null}
      {/* Open only where the Platform verified the return URL: an approval or an unverified answer is not access. */}
      {!notFound && view.kind === 'granted' && view.returnUrl ? <Button asChild tone="primary" className="w-full"><a href={view.returnUrl}>{words.openApp}</a></Button> : null}
      {!notFound && view.kind === 'unknown' && dashboardUrl ? <Button asChild className="w-full"><a href={dashboardUrl}>{words.openDashboard}</a></Button> : null}
      {!notFound && view.kind === 'unknown' ? <Button className="w-full" tone="ghost" loading={mine.isFetching} onClick={() => void mine.refetch()}>{copy.common.retry}</Button> : null}
    </>
  )
}
