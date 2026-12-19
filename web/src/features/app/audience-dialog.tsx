// Sharing for an app whose users the Platform governs (Application IAM). The
// console only shows and forwards: who may use, request and approve is decided
// by the Platform on every call (access:manage), never by console roles. The
// legacy share, people and request writes are not offered here at all.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type UseInfiniteQueryResult, type InfiniteData } from '@tanstack/react-query'
import { Building2, Clock3, Mail, MessageSquareOff, UserRoundCheck, Users } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { z } from 'zod'
import {
  approveAccessRequest,
  cancelInvitation,
  createInvitation,
  declineAccessRequest,
  IntentKeys,
  platformStatus,
  renewGuest,
  revokeGuest,
  updateAudiencePolicy,
  type AppRef,
} from '../../api/application-iam'
import { accessRequestsQuery, accessUsersQuery, audiencePolicyQuery, iamKeys, invitationsQuery } from '../../api/queries/application-iam'
import { audienceCopy as words } from '../../copy/audience'
import { sharingCopy } from '../../copy/sharing'
import { knownValue } from '../../model/contracts/build'
import type { BusinessApp } from '../../model/contracts/console'
import {
  GUEST_DAYS_MAX,
  needsConfirmation,
  platformApplicationName,
  policyChange,
  samePolicy,
  validGuestDays,
  type AccessUser,
  type AudienceInvitation,
  type AudiencePolicy,
  type AudiencePolicyView,
  type AudienceRequest,
  type Page,
} from '../../model/application-iam'
import { locale } from '../../shell/language'
import { ActionError, Button, ConfirmDialog, CopyButton, Dialog, Disclosure, Field, Loading, LoadFailed, Notice, RadioCards, TextInput, useUnsavedChangesGuard } from '../../ui'
import { text } from './copy'
import { PendingBadge } from './pending-badge'
import { UnconfirmedNotice, useWriteConfirmation } from './notices'

type Rows<T> = UseInfiniteQueryResult<InfiniteData<Page<T>>, unknown>

const rowsOf = <T,>(query: Rows<T>): T[] => query.data?.pages.flatMap((page) => page.data) ?? []
const at = (value: string) => new Date(value).toLocaleString(locale())
const EMAIL = z.email()

// Console's people directory has no issuer. Matching on subject alone could
// show an employee's identity for a guest from another realm.
function Identity({ issuer, subject }: { issuer: string; subject: string }) {
  return (
    <div className="min-w-0 flex-1 basis-48">
      <p className="break-words text-stone-900"><bdi>{subject}</bdi></p>
      <p className="break-all text-xs text-stone-500">{words.issuer(issuer)}</p>
    </div>
  )
}

function MoreButton<T>({ query }: { query: Rows<T> }) {
  if (!query.hasNextPage) return null
  return <Button size="sm" tone="ghost" className="mt-2" loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{words.more}</Button>
}

type ReportDirty = (dirty: boolean) => void

function useDraftStatus(report: ReportDirty, dirty: boolean) {
  useEffect(() => {
    report(dirty)
    return () => report(false)
  }, [report, dirty])
}

export function AudienceShareDialog({ app, projectId, url, mode, open, onOpenChange, returnFocusRef }: {
  returnFocusRef?: RefObject<HTMLElement | null>
  app: BusinessApp; projectId: string; url?: string; mode: 'frozen' | 'platform'; open: boolean; onOpenChange: (open: boolean) => void
}) {
  const name = platformApplicationName(app)
  const [policyDirty, setPolicyDirty] = useState(false)
  const [inviteDirty, setInviteDirty] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const dirty = policyDirty || inviteDirty
  useUnsavedChangesGuard(open && policyDirty, text.settings.unsaved(words.policy))
  useUnsavedChangesGuard(open && inviteDirty, text.settings.unsaved(words.invite))
  return (
    <Dialog open={open} returnFocusRef={returnFocusRef} onOpenChange={(next) => {
      if (!next && dirty) setDiscarding(true)
      else onOpenChange(next)
    }} title={sharingCopy.title} description={app.displayName} className="sm:max-w-2xl">
      <div className="space-y-6">
        <p role="status" data-testid="share-access-status" className="text-sm text-stone-700">{mode === 'frozen' ? words.status.frozen : words.status.platform}</p>
        {mode === 'frozen' ? <Notice tone="warning">{words.frozen}</Notice>
          : name ? <AudiencePanels appRef={{ projectId, app: name }} onPolicyDirty={setPolicyDirty} onInviteDirty={setInviteDirty} />
            : <Notice tone="warning">{words.noApplication}</Notice>}
        {url ? <div className="flex flex-wrap gap-2 border-t border-stone-100 pt-4"><CopyButton value={url} label={sharingCopy.copyLink} /></div> : null}
      </div>
      <ConfirmDialog
        open={discarding && dirty}
        onOpenChange={setDiscarding}
        title={text.app.discardTitle}
        body={<>
          {policyDirty && <p>{text.settings.unsaved(words.policy)}</p>}
          {inviteDirty && <p>{text.settings.unsaved(words.invite)}</p>}
        </>}
        confirmLabel={text.app.discard}
        cancelLabel={text.app.keepEditing}
        onConfirm={() => {
          setDiscarding(false)
          onOpenChange(false)
        }}
      />
    </Dialog>
  )
}

function AudiencePanels({ appRef, onPolicyDirty, onInviteDirty }: { appRef: AppRef; onPolicyDirty: ReportDirty; onInviteDirty: ReportDirty }) {
  const policy = useQuery(audiencePolicyQuery(appRef))
  const users = useInfiniteQuery(accessUsersQuery(appRef))
  const requests = useInfiniteQuery(accessRequestsQuery(appRef))
  const invitations = useInfiniteQuery(invitationsQuery(appRef))
  if (policy.isPending) return <Loading />
  if (!policy.data) {
    // Without access:manage the Platform refuses (403) or does not disclose (404): nothing to manage here.
    const status = platformStatus(policy.error)
    return status === 403 || status === 404 ? <Notice tone="info">{words.denied}</Notice> : <LoadFailed error={policy.error} onRetry={() => void policy.refetch()} />
  }
  return (
    <>
      <RequestsSection appRef={appRef} policy={policy.data} requests={requests} />
      <UsersSection appRef={appRef} policy={policy.data} users={users} />
      <PolicySection appRef={appRef} view={policy.data} users={users} requests={requests} onDirty={onPolicyDirty} />
      <InvitationsSection appRef={appRef} policy={policy.data} invitations={invitations} onDirty={onInviteDirty} />
    </>
  )
}

function savedPolicy(view: AudiencePolicyView): AudiencePolicy {
  return { allowGuests: view.allowGuests, acceptRequests: view.acceptRequests, guestMaxDays: view.guestMaxDays }
}

function PolicySection({ appRef, view, users, requests, onDirty }: { appRef: AppRef; view: AudiencePolicyView; users: Rows<AccessUser>; requests: Rows<AudienceRequest>; onDirty: ReportDirty }) {
  const queryClient = useQueryClient()
  // Never send an old draft with the latest policy's ETag.
  const [draft, setDraft] = useState<{ base: AudiencePolicyView; policy: AudiencePolicy }>()
  const [days, setDays] = useState<string>()
  const [confirm, setConfirm] = useState<AudiencePolicy>()
  const [conflict, setConflict] = useState(false)
  const keys = useRef(new IntentKeys())
  const base = draft?.base ?? view
  const saved = savedPolicy(base)
  const current = draft?.policy ?? saved
  const daysText = days ?? String(current.guestMaxDays || GUEST_DAYS_MAX)
  const next: AudiencePolicy = { ...current, guestMaxDays: current.allowGuests ? Number(daysText) : current.guestMaxDays }
  const daysValid = !next.allowGuests || validGuestDays(next.guestMaxDays)
  const dirty = !samePolicy(next, saved)
  useDraftStatus(onDirty, dirty)
  const intent = ({ policy, etag }: { policy: AudiencePolicy; etag: string }) => `policy:${etag}:${policy.allowGuests}:${policy.acceptRequests}:${policy.guestMaxDays}`
  const save = useMutation({
    mutationFn: (input: { policy: AudiencePolicy; etag: string }) => updateAudiencePolicy(appRef, input.policy, input.etag, keys.current.key(intent(input))),
    onSettled: (_data, error, input) => keys.current.settle(intent(input), error ?? undefined),
    onSuccess: async (resource) => {
      setConflict(false)
      setConfirm(undefined)
      setDraft(undefined)
      setDays(undefined)
      queryClient.setQueryData(iamKeys.policy(appRef), resource)
      await queryClient.invalidateQueries({ queryKey: iamKeys.app(appRef) })
    },
    onError: async (error) => {
      // A concurrent save can beat polling. Keep the draft for comparison
      // after refetch, but never carry it across a changed target (409).
      const status = platformStatus(error)
      if (status !== 412 && status !== 409) return
      setConfirm(undefined)
      if (status === 409) {
        setDraft(undefined)
        setDays(undefined)
        setConflict(true)
      }
      save.reset()
      await queryClient.refetchQueries({ queryKey: iamKeys.policy(appRef), exact: true })
    },
  })
  const confirmation = useWriteConfirmation([save.error], save.reset, () => queryClient.refetchQueries({ queryKey: iamKeys.policy(appRef), exact: true }))
  const stale = base.etag !== view.etag && !save.isPending
  if (stale && confirm) setConfirm(undefined)
  if (stale && !dirty) {
    setDraft(undefined)
    setDays(undefined)
  }
  const busy = save.isPending || confirmation.unconfirmed || stale
  const edit = (change: Partial<AudiencePolicy>) => {
    setConflict(false)
    setDraft({ base, policy: { ...current, ...change } })
  }
  const submit = () => {
    if (!dirty || !daysValid || busy) return
    if (needsConfirmation(policyChange(saved, next))) setConfirm(next)
    else save.mutate({ policy: next, etag: base.etag })
  }
  const reason = view.reason ? words.reasons[view.reason] ?? words.reasonUnknown : undefined
  const effective = view.effective
  return (
    <section aria-label={words.policy} className="space-y-4 border-t border-stone-100 pt-4">
      <h3 className="font-medium text-stone-900">{words.policy}</h3>
      {conflict ? <Notice tone="info">{words.conflict}</Notice> : null}
      {stale && <Notice tone="warning">{words.staleDraft}</Notice>}
      {!view.applied ? <Notice tone="warning" title={words.notApplied}>{reason ?? words.notAppliedBody}</Notice> : reason ? <Notice tone="warning">{reason}</Notice> : null}
      {view.allowGuests && !effective.allowGuests ? <Notice tone="info">{words.guestsRestricted}</Notice> : null}
      {view.acceptRequests && !effective.acceptRequests ? <Notice tone="info">{words.requestsRestricted}</Notice> : null}
      {view.allowGuests && effective.allowGuests && effective.guestMaxDays < view.guestMaxDays ? <Notice tone="info">{words.daysRestricted(effective.guestMaxDays)}</Notice> : null}
      <RadioCards
        name="audience-limit" legend={words.limit} value={current.allowGuests ? 'guests' : 'internal'} disabled={busy}
        onChange={(value) => edit({ allowGuests: value === 'guests' })}
        options={[
          { value: 'internal', title: words.internalOnly, description: words.internalOnlyHint, icon: <Building2 /> },
          {
            value: 'guests', title: words.guests, description: words.guestsHint, icon: <UserRoundCheck />,
            children: current.allowGuests ? (
              <Field id="audience-guest-days" label={words.guestMaxDays} error={daysValid ? undefined : words.guestDaysRange(GUEST_DAYS_MAX)}>
                <TextInput id="audience-guest-days" type="number" inputMode="numeric" min={1} max={GUEST_DAYS_MAX} value={daysText} invalid={!daysValid} disabled={busy}
                  onChange={(event) => { setConflict(false); setDraft({ base, policy: current }); setDays(event.target.value) }} />
              </Field>
            ) : undefined,
          },
        ]}
      />
      <RadioCards
        name="audience-requests" legend={words.requests} value={current.acceptRequests ? 'internal' : 'off'} disabled={busy}
        onChange={(value) => edit({ acceptRequests: value === 'internal' })}
        options={[
          { value: 'off', title: words.requestsOff, description: words.requestsOffHint, icon: <MessageSquareOff /> },
          { value: 'internal', title: words.requestsInternal, description: words.requestsInternalHint, icon: <Users />, note: current.allowGuests ? words.requestsGuestHint : undefined },
        ]}
      />
      <Button tone="primary" loading={save.isPending} disabled={!dirty || !daysValid || busy} onClick={submit}>{words.save}</Button>
      {stale && <Button onClick={() => {
        setDraft(undefined)
        setDays(undefined)
      }}>{words.discardDraft}</Button>}
      {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
        : save.error && !confirm ? <ActionError error={save.error} /> : null}
      <ConfirmDialog
        open={Boolean(confirm)} onOpenChange={(open) => { if (!open && !save.isPending) setConfirm(undefined) }}
        title={words.confirmTitle} confirmLabel={words.confirmLabel}
        body={confirm ? <PolicyImpact saved={saved} next={confirm} users={users} requests={requests} /> : null}
        onConfirm={() => { if (confirm) save.mutate({ policy: confirm, etag: base.etag }) }} pending={save.isPending} error={save.error ?? undefined}
      />
    </section>
  )
}

/** Before widening: who newly learns the app exists. Before narrowing: who is affected. */
function PolicyImpact({ saved, next, users, requests }: { saved: AudiencePolicy; next: AudiencePolicy; users: Rows<AccessUser>; requests: Rows<AudienceRequest> }) {
  const change = policyChange(saved, next)
  // Counts are only exact when every page was read; otherwise they are not claimed.
  const usersKnown = users.isSuccess && !users.hasNextPage
  const requestsKnown = requests.isSuccess && !requests.hasNextPage
  const guests = rowsOf(users).filter((user) => user.active && knownValue(user.kind) === 'guest')
  const pending = rowsOf(requests).filter((request) => knownValue(request.state) === 'pending').length
  const limit = Date.now() + next.guestMaxDays * 86_400_000
  let later: number | undefined
  if (change.narrows.guestDays && usersKnown) {
    later = 0
    for (const guest of guests) {
      const expiry = guest.expiresAt ? Date.parse(guest.expiresAt) : NaN
      if (!Number.isFinite(expiry)) {
        later = undefined
        break
      }
      if (expiry > limit) later++
    }
  }
  const lines = [
    change.widens.requests && words.widensRequests,
    change.widens.guests && words.widensGuests,
    change.widens.guestDays && words.widensGuestDays(next.guestMaxDays),
    change.narrows.guests && (usersKnown ? words.narrowsGuests(guests.length) : words.narrowsGuestsUnknown),
    change.narrows.requests && (requestsKnown ? words.narrowsRequests(pending) : words.narrowsRequestsUnknown),
    change.narrows.guestDays && words.narrowsGuestDays(next.guestMaxDays, later),
  ].filter((line): line is string => typeof line === 'string')
  return <ul className="list-disc space-y-1 pl-5" data-testid="audience-policy-impact">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
}

function RequestsSection({ appRef, policy, requests }: { appRef: AppRef; policy: AudiencePolicyView; requests: Rows<AudienceRequest> }) {
  const queryClient = useQueryClient()
  const keys = useRef(new IntentKeys())
  const [conflict, setConflict] = useState(false)
  const decide = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => {
      const key = keys.current.key(`${approve ? 'approve' : 'decline'}:${id}`)
      return approve ? approveAccessRequest(appRef, id, key) : declineAccessRequest(appRef, id, key)
    },
    onSettled: (_data, error, { id, approve }) => keys.current.settle(`${approve ? 'approve' : 'decline'}:${id}`, error ?? undefined),
    onSuccess: async () => {
      setConflict(false)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: iamKeys.requests(appRef) }),
        queryClient.invalidateQueries({ queryKey: iamKeys.users(appRef) }),
      ])
    },
    onError: async (error) => {
      // Withdrawn, expired, already decided or the target changed: read the latest instead of retrying.
      const status = platformStatus(error)
      if (status !== 409 && status !== 404 && status !== 412) return
      setConflict(true)
      decide.reset()
      await queryClient.refetchQueries({ queryKey: iamKeys.requests(appRef) })
    },
  })
  const confirmation = useWriteConfirmation([decide.error], decide.reset, () => queryClient.refetchQueries({ queryKey: iamKeys.requests(appRef) }))
  const rows = rowsOf(requests)
  const pending = rows.filter((request) => knownValue(request.state) === 'pending')
  const applying = rows.filter((request) => knownValue(request.state) === 'applying')
  const previous = rows.filter((request) => { const state = knownValue(request.state); return state !== 'pending' && state !== 'applying' })
  const busy = decide.isPending || confirmation.unconfirmed
  const status = platformStatus(requests.error)
  return (
    <section aria-label={words.requestsSection} className="space-y-3">
      <h3 className="flex flex-wrap items-center gap-2 font-medium text-stone-900">{words.requestsSection}<PendingBadge count={pending.length} partial={requests.hasNextPage} /></h3>
      {requests.hasNextPage && <p className="text-xs text-stone-600">{words.moreRequests}</p>}
      {requests.isPending ? <Loading /> : null}
      {!requests.data && requests.isError ? status === 403 || status === 404 ? <Notice tone="info">{words.requestsDenied}</Notice> : <LoadFailed error={requests.error} onRetry={() => void requests.refetch()} /> : null}
      {requests.data && pending.length === 0 && applying.length === 0 && !policy.effective.acceptRequests ? <p className="text-sm text-stone-500">{words.requestsClosed}</p> : null}
      {conflict ? <Notice tone="info">{words.decisionConflict}</Notice> : null}
      {pending.length + applying.length > 0 ? (
        <>
          <p className="text-xs text-stone-500">{words.approveNote}</p>
          <ul className="divide-y divide-stone-100">
            {[...pending, ...applying].map((request) => (
              <li key={request.id} className="flex flex-wrap items-start gap-3 py-3" data-testid={`audience-request-${request.id}`}>
                <div className="min-w-0 flex-1 basis-48 space-y-1">
                  <Identity issuer={request.issuer} subject={request.subject} />
                  <p className="text-xs text-stone-500"><time dateTime={request.requestedAt}>{at(request.requestedAt)}</time> · {words.requestExpires(at(request.expiresAt))}</p>
                  {request.message ? <p className="whitespace-pre-wrap break-words text-sm text-stone-700">{request.message}</p> : null}
                </div>
                {knownValue(request.state) === 'applying' ? <p role="status" className="flex items-center gap-1 text-sm text-stone-600"><Clock3 aria-hidden className="size-4" />{words.applying}</p> : (
                  <div className="flex flex-wrap gap-2">
                    <Button tone="primary" size="sm" disabled={busy} loading={decide.isPending && decide.variables.id === request.id && decide.variables.approve} onClick={() => decide.mutate({ id: request.id, approve: true })}>{words.approve}</Button>
                    <Button size="sm" disabled={busy} loading={decide.isPending && decide.variables.id === request.id && !decide.variables.approve} onClick={() => decide.mutate({ id: request.id, approve: false })}>{words.decline}</Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
        : decide.error ? <ActionError error={decide.error} /> : null}
      {previous.length > 0 ? (
        <Disclosure title={words.previousRequests}>
          <ul className="divide-y divide-stone-100 px-4">
            {previous.map((request) => {
              const state = knownValue(request.state)
              return (
                <li key={request.id} className="flex flex-wrap items-start gap-3 py-3">
                  <Identity issuer={request.issuer} subject={request.subject} />
                  <span className="text-xs text-stone-500">{state ? words.requestStates[state] : words.unknownState}</span>
                </li>
              )
            })}
          </ul>
        </Disclosure>
      ) : null}
      <MoreButton query={requests} />
    </section>
  )
}

function accessKind(user: AccessUser) {
  const kind = knownValue(user.kind)
  return kind === 'member' ? words.member : kind === 'guest' ? words.guest : words.unknownKind
}

function UsersSection({ appRef, policy, users }: { appRef: AppRef; policy: AudiencePolicyView; users: Rows<AccessUser> }) {
  const queryClient = useQueryClient()
  const keys = useRef(new IntentKeys())
  const [revoking, setRevoking] = useState<AccessUser>()
  const renewDays = policy.effective.guestMaxDays
  const change = useMutation({
    mutationFn: ({ id, days }: { id: string; days: number }) => {
      const key = keys.current.key(`guest:${id}:${days}`)
      return days > 0 ? renewGuest(appRef, id, days, key) : revokeGuest(appRef, id, key)
    },
    onSettled: (_data, error, { id, days }) => keys.current.settle(`guest:${id}:${days}`, error ?? undefined),
    onSuccess: async () => {
      setRevoking(undefined)
      await queryClient.invalidateQueries({ queryKey: iamKeys.users(appRef) })
    },
  })
  const confirmation = useWriteConfirmation([change.error], change.reset, () => queryClient.refetchQueries({ queryKey: iamKeys.users(appRef) }))
  const active: AccessUser[] = []
  const inactive: AccessUser[] = []
  for (const page of users.data?.pages ?? []) {
    for (const user of page.data) (user.active ? active : inactive).push(user)
  }
  // A renewal or revocation in another tab invalidates the grant being reviewed.
  if (revoking && !active.some((user) =>
    user.id === revoking.id && knownValue(user.kind) === 'guest'
    && user.issuer === revoking.issuer && user.subject === revoking.subject && user.expiresAt === revoking.expiresAt
  )) setRevoking(undefined)
  const busy = change.isPending || confirmation.unconfirmed
  const status = platformStatus(users.error)
  return (
    <section aria-label={words.users} className="space-y-3 border-t border-stone-100 pt-4">
      <h3 className="font-medium text-stone-900">{words.users}</h3>
      {users.isPending ? <Loading /> : null}
      {!users.data && users.isError ? status === 403 || status === 404 ? <Notice tone="info">{words.denied}</Notice> : <LoadFailed error={users.error} onRetry={() => void users.refetch()} /> : null}
      {users.isSuccess && !users.hasNextPage && active.length === 0 ? <p className="text-sm text-stone-500">{words.usersEmpty}</p> : null}
      <ul className="divide-y divide-stone-100">
        {active.map((user) => {
          const guest = knownValue(user.kind) === 'guest'
          return (
            <li key={user.id} className="flex flex-wrap items-center gap-3 py-3" data-testid={`audience-user-${user.id}`}>
              <Identity issuer={user.issuer} subject={user.subject} />
              <div className="flex flex-wrap items-center gap-2 text-xs text-stone-600">
                <span className="rounded-full bg-stone-100 px-2 py-0.5">{accessKind(user)}</span>
                {guest && !policy.effective.allowGuests ? <span>{words.guestBlocked}</span> : null}
                {user.expiresAt ? <span>{words.expires(at(user.expiresAt))}</span> : null}
              </div>
              {guest ? (
                <div className="flex flex-wrap gap-2">
                  {policy.effective.allowGuests && validGuestDays(renewDays) ? (
                    <Button size="sm" disabled={busy} loading={change.isPending && change.variables.id === user.id && change.variables.days > 0} onClick={() => change.mutate({ id: user.id, days: renewDays })}>{words.renew(renewDays)}</Button>
                  ) : null}
                  <Button size="sm" tone="danger" disabled={busy} onClick={() => setRevoking(user)}>{words.revoke}</Button>
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
      {inactive.length > 0 && (
        <Disclosure title={words.inactiveUsers}>
          <ul className="divide-y divide-stone-100 px-4">
            {inactive.map((user) => (
              <li key={user.id} className="flex flex-wrap items-center gap-3 py-3">
                <Identity issuer={user.issuer} subject={user.subject} />
                <span className="text-xs text-stone-500">{accessKind(user)} · {words.inactive}</span>
                {user.expiresAt && <span className="text-xs text-stone-500">{words.expires(at(user.expiresAt))}</span>}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      <MoreButton query={users} />
      <p className="text-xs text-stone-500">{words.usersNote}</p>
      {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
        : change.error && !revoking ? <ActionError error={change.error} /> : null}
      <ConfirmDialog
        open={Boolean(revoking)} onOpenChange={(open) => { if (!open && !change.isPending) setRevoking(undefined) }}
        tone="danger" title={words.revokeTitle} confirmLabel={words.revoke}
        body={revoking ? words.revokeBody(revoking.subject) : null}
        onConfirm={() => { if (revoking) change.mutate({ id: revoking.id, days: 0 }) }} pending={change.isPending} error={change.error ?? undefined}
      />
    </section>
  )
}

function InvitationsSection({ appRef, policy, invitations, onDirty }: { appRef: AppRef; policy: AudiencePolicyView; invitations: Rows<AudienceInvitation>; onDirty: ReportDirty }) {
  const queryClient = useQueryClient()
  const keys = useRef(new IntentKeys())
  const max = policy.effective.guestMaxDays
  const [email, setEmail] = useState('')
  const [days, setDays] = useState<string>()
  const [review, setReview] = useState<{ email: string; days: number }>()
  const [sent, setSent] = useState<{ id: string; email: string }>()
  const daysText = days ?? String(max)
  const dayCount = Number(daysText)
  const emailValid = EMAIL.safeParse(email.trim()).success
  const daysValid = validGuestDays(dayCount, max)
  const allowed = policy.effective.allowGuests && validGuestDays(max)
  // The default duration follows the effective limit, but a reviewed invitation
  // must never silently change duration or survive a policy that forbids it.
  if (review && (!allowed || !daysValid || review.days !== dayCount)) setReview(undefined)
  useDraftStatus(onDirty, allowed && (email.trim() !== '' || dayCount !== max))
  const invite = useMutation({
    mutationFn: (input: { email: string; days: number }) => createInvitation(appRef, input.email, input.days, keys.current.key(`invite:${input.email}:${input.days}`)),
    onSettled: (_data, error, input) => keys.current.settle(`invite:${input.email}:${input.days}`, error ?? undefined),
    onSuccess: async (invitation, input) => {
      setReview(undefined)
      setEmail('')
      setDays(undefined)
      setSent({ id: invitation.id, email: input.email })
      await queryClient.invalidateQueries({ queryKey: iamKeys.invitations(appRef) })
    },
    onError: (error) => {
      // A refusal by policy or rate is explained in the section, not inside the review.
      const status = platformStatus(error)
      if (status === 403 || status === 429) setReview(undefined)
    },
  })
  const cancel = useMutation({
    mutationFn: (id: string) => cancelInvitation(appRef, id, keys.current.key(`cancel:${id}`)),
    onSettled: (_data, error, id) => keys.current.settle(`cancel:${id}`, error ?? undefined),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: iamKeys.invitations(appRef) }),
  })
  const confirmation = useWriteConfirmation([invite.error, cancel.error], () => { invite.reset(); cancel.reset() }, () => queryClient.refetchQueries({ queryKey: iamKeys.invitations(appRef) }))
  const rows = rowsOf(invitations)
  const open = rows.filter((row) => { const state = knownValue(row.state); return state === 'issued' || state === 'applying' })
  const closed = rows.filter((row) => !open.includes(row))
  const busy = invite.isPending || cancel.isPending || confirmation.unconfirmed
  const inviteStatus = platformStatus(invite.error)
  const listStatus = platformStatus(invitations.error)
  // The reason this app cannot invite, from what is in force: the app's own limit, or a higher policy.
  const blocked = allowed ? undefined : policy.allowGuests ? (policy.reason ? words.reasons[policy.reason] ?? words.inviteDenied : words.inviteDenied) : words.inviteOffLimit
  return (
    <section aria-label={words.invite} className="space-y-3 border-t border-stone-100 pt-4">
      <h3 className="font-medium text-stone-900">{words.invite}</h3>
      {blocked ? <Notice tone="info">{blocked}</Notice> : (
        <form className="space-y-3" noValidate onSubmit={(event) => {
          event.preventDefault()
          if (!emailValid || !daysValid || busy) return
          setSent(undefined)
          invite.reset()
          setReview({ email: email.trim(), days: dayCount })
        }}>
          <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
            <Field id="audience-invite-email" label={words.inviteEmail} error={email && !emailValid ? words.invalidEmail : undefined}>
              <TextInput id="audience-invite-email" type="email" autoComplete="off" value={email} invalid={Boolean(email) && !emailValid} disabled={busy} onChange={(event) => setEmail(event.target.value)} />
            </Field>
            <Field id="audience-invite-days" label={words.inviteDays} error={daysValid ? undefined : words.guestDaysRange(max)}>
              <TextInput id="audience-invite-days" type="number" inputMode="numeric" min={1} max={max} value={daysText} invalid={!daysValid} disabled={busy} onChange={(event) => setDays(event.target.value)} />
            </Field>
          </div>
          <Button type="submit" icon={<Mail />} disabled={!emailValid || !daysValid || busy}>{words.inviteSend}</Button>
          <p className="text-xs text-stone-500">{words.inviteNote}</p>
        </form>
      )}
      {sent && !closed.some((row) => row.id === sent.id) ? <Notice tone="success" className="break-words">{words.inviteSent(sent.email)}</Notice> : null}
      {confirmation.unconfirmed ? <UnconfirmedNotice onConfirm={() => void confirmation.confirm()} confirming={confirmation.confirming} />
        : invite.error && !review ? inviteStatus === 403 ? <Notice tone="error">{words.inviteDenied}</Notice> : inviteStatus === 429 ? <Notice tone="error">{words.inviteTooMany}</Notice> : <ActionError error={invite.error} />
          : cancel.error ? <ActionError error={cancel.error} /> : null}
      {invitations.isPending ? <Loading /> : null}
      {!invitations.data && invitations.isError ? listStatus === 403 || listStatus === 404 ? <Notice tone="info">{words.denied}</Notice> : <LoadFailed error={invitations.error} onRetry={() => void invitations.refetch()} /> : null}
      {open.length > 0 ? (
        <ul aria-label={words.invitations} className="divide-y divide-stone-100">
          {open.map((row) => {
            const issued = knownValue(row.state) === 'issued'
            return (
              <li key={row.id} className="flex flex-wrap items-center gap-3 py-3" data-testid={`audience-invitation-${row.id}`}>
                <div className="min-w-0 flex-1 basis-48">
                  <p className="text-stone-900">{issued ? words.invitationStates.issued : words.invitationStates.applying}</p>
                  {issued ? <p className="text-xs text-stone-500">{words.acceptBy(at(row.expiresAt))}</p> : null}
                </div>
                {issued ? <Button size="sm" disabled={busy} loading={cancel.isPending && cancel.variables === row.id} onClick={() => cancel.mutate(row.id)}>{words.cancelInvitation}</Button> : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      {closed.length > 0 ? (
        <Disclosure title={words.previousInvitations}>
          <ul className="divide-y divide-stone-100 px-4">
            {closed.map((row) => {
              const state = knownValue(row.state)
              return <li key={row.id} className="py-3 text-sm text-stone-700">{state ? words.invitationStates[state] : words.unknownState}<span className="ml-2 text-xs text-stone-500">{at(row.expiresAt)}</span></li>
            })}
          </ul>
          <p className="px-4 pb-3 text-xs text-stone-500">{words.reinvite}</p>
        </Disclosure>
      ) : null}
      <MoreButton query={invitations} />
      <ConfirmDialog
        open={Boolean(review)} onOpenChange={(next) => { if (!next && !invite.isPending) setReview(undefined) }}
        title={words.inviteConfirmTitle} confirmLabel={words.inviteConfirmLabel}
        body={review ? <span className="break-words">{words.inviteConfirmBody(review.email, review.days)}</span> : null}
        onConfirm={() => { if (review) invite.mutate(review) }} pending={invite.isPending} error={invite.error ?? undefined}
      />
    </section>
  )
}
