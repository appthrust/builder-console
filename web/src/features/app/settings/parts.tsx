import { useQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { useDeferredValue, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { sharingCopy } from '../../../copy/sharing'
import type { DirectoryUser, Person } from '../../../model/contracts/console'
import { isConsoleError } from '../../../api/console'
import { directoryUsersQuery, isIdentitySearchForbidden, peopleSearchQuery } from '../../../api/queries/console'
import { copy } from '../../../copy'
import { Avatar, Button, Card, CardBody, CardHeader, cn, LoadFailed, Loading, Notice, TextInput } from '../../../ui'
import { text } from '../copy'

/** First message among TanStack Form field errors (strings or Standard Schema issues). */
export function fieldError(errors: readonly unknown[]): string | undefined {
  for (const error of errors) {
    if (typeof error === 'string') return error
    if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message
  }
  return undefined
}

/** One independently saved settings block; `id` is the in-page anchor (`…/-/settings#share`). */
export function SettingsCard({
  id,
  title,
  lead,
  danger = false,
  children,
}: {
  id: string
  title: string
  lead?: string
  danger?: boolean
  children: ReactNode
}) {
  return (
    <section id={id} aria-label={title} className="scroll-mt-48 md:scroll-mt-24">
      <Card>
        <CardHeader title={danger ? <span className="text-bad-ink">{title}</span> : title} lead={lead} />
        <CardBody>{children}</CardBody>
      </Card>
    </section>
  )
}

/** Save button + 「保存しました。」 in place, shared by every settings form. */
export function SaveRow({ pending, disabled, saved, label = copy.app.settings.save }: { pending: boolean; disabled: boolean; saved: boolean; label?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="submit" tone="primary" loading={pending} disabled={disabled}>
        {pending ? copy.app.settings.saving : label}
      </Button>
      {saved ? (
        <span role="status" className="text-sm text-accent-strong">
          {copy.app.settings.saved}
        </span>
      ) : null}
    </div>
  )
}

const DIRECTORY_LIMIT = 6

/**
 * What a person picker hands back. A registered Directory person is used as it is; a realm account or a typed
 * email still has to become a Directory person (`ensurePerson`). Person ids and realm account ids are different
 * namespaces and are never compared with each other.
 */
export type PersonPick =
  | { kind: 'person'; person: Person }
  | { kind: 'account'; account: DirectoryUser }
  | { kind: 'email'; email: string }

/** One key per pick, namespaced by kind, for "this action is in flight". */
export function personPickKey(pick: PersonPick): string {
  return pick.kind === 'person' ? `person:${pick.person.id}` : pick.kind === 'account' ? `account:${pick.account.id}` : `email:${pick.email}`
}

interface Candidate {
  pick: PersonPick
  name: string
  email: string
  avatar: { id: string; displayName: string; avatarVersion: string | null }
}

const fromPerson = (person: Person): Candidate => ({ pick: { kind: 'person', person }, name: person.displayName, email: person.email, avatar: person })
const fromAccount = (account: DirectoryUser): Candidate =>
  ({ pick: { kind: 'account', account }, name: account.displayName, email: account.email, avatar: { id: account.id, displayName: account.displayName, avatarVersion: null } })

/**
 * Search people by name or email and act on a hit (make owner, add viewer). Realm accounts are searched first;
 * when the Directory refuses this caller that search (403 `identity_search_forbidden`), the picker switches, for the
 * rest of its life, to the people already registered in the Directory, read with the same sign-in. Any other
 * refusal or outage is shown as such, never as "no match".
 */
export function PersonSearch({
  id,
  label,
  hint,
  actionLabel,
  takenEmails,
  takenLabel,
  pending,
  onPick,
  allowEmail = false,
  disabled = false,
}: {
  id: string
  label: string
  hint?: string
  actionLabel: string
  /** Emails already chosen (shown with `takenLabel` instead of the action). */
  takenEmails: readonly string[]
  takenLabel: string
  /** `personPickKey` of the pick whose action is in flight; '' holds every action without marking one. */
  pending?: string
  onPick: (pick: PersonPick) => void
  allowEmail?: boolean
  disabled?: boolean
}) {
  const [query, setQuery] = useState('')
  // Normalize lookup only. Never turn a pasted address into a different invitation target.
  const lookup = query.trim().replace(/[！-～]/g, (character) => character.normalize('NFKC')).replace(/\s+/g, ' ')
  const term = useDeferredValue(lookup)
  const [restricted, setRestricted] = useState(false)
  const accounts = useQuery({ ...directoryUsersQuery(term), enabled: !restricted && term.length > 0 })
  // The refusal is the caller's, not the term's: later terms go straight to registered people.
  if (!restricted && isIdentitySearchForbidden(accounts.error)) setRestricted(true)
  const people = useQuery({ ...peopleSearchQuery(term), enabled: restricted && term.length > 0 })
  const search = restricted ? people : accounts
  const candidates = restricted ? people.data?.map(fromPerson) : accounts.data?.map(fromAccount)
  // The shown answer belongs to an earlier term while the typed one is still being taken up.
  const stale = lookup !== term
  const searching = term.length > 0 && !search.isError && candidates === undefined
  const held = disabled || pending !== undefined || stale
  const email = query.trim().toLowerCase()
  const validEmail = z.email().safeParse(email).success
  const emailKnown = takenEmails.includes(email) || candidates?.some((entry) => entry.email.toLowerCase() === email)
  const invite: PersonPick = { kind: 'email', email }

  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium text-stone-800">
        {label}
      </label>
      {hint ? <p className="mt-0.5 text-xs text-stone-500">{hint}</p> : null}
      <div className="relative mt-1.5">
        <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-stone-400" />
        <TextInput
          id={id}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={text.settings.ownerSearchPlaceholder}
          autoComplete="off"
          className="pl-9"
          disabled={disabled}
          aria-describedby={restricted ? `${id}-restricted` : undefined}
        />
      </div>
      {restricted ? <p id={`${id}-restricted`} data-testid="person-search-restricted" className="mt-1.5 text-xs text-stone-600">{text.settings.personRestricted}</p> : null}
      {term ? (
        <div className="mt-2" aria-live="polite" aria-busy={searching || stale}>
          {search.isError ? (
            // A refusal cannot be retried away; an outage or an unreadable answer can.
            isConsoleError(search.error) && search.error.status === 403 ? (
              <Notice tone="error">{text.settings.personSearchForbidden}</Notice>
            ) : (
              <LoadFailed error={search.error} onRetry={() => void search.refetch()} />
            )
          ) : candidates === undefined ? (
            <Loading className="py-3" label={text.settings.personSearching} />
          ) : candidates.length === 0 ? (
            <p className={cn('py-2 text-sm text-stone-500', stale && 'opacity-60')}>
              {restricted ? text.settings.personRestrictedNoMatch : text.settings.ownerNoMatch}
              {restricted && allowEmail && !validEmail ? <span className="mt-0.5 block text-xs">{text.settings.personInviteHint}</span> : null}
            </p>
          ) : (
            <ul data-testid="person-search-results" className={cn('divide-y divide-stone-100 rounded-md border border-stone-200 bg-white transition-opacity', stale && 'opacity-60')}>
              {candidates.slice(0, DIRECTORY_LIMIT).map((entry) => {
                const key = personPickKey(entry.pick)
                return (
                  <li key={key} className="flex min-h-12 items-center gap-3 px-3 py-2">
                    <Avatar person={entry.avatar} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-stone-900">{entry.name}</span>
                      <span className="block truncate text-xs text-stone-500">{entry.email}</span>
                    </span>
                    {takenEmails.includes(entry.email.toLowerCase()) ? (
                      <span className="shrink-0 text-xs text-stone-500">{takenLabel}</span>
                    ) : (
                      <Button
                        size="sm"
                        className="shrink-0"
                        loading={pending === key}
                        disabled={held}
                        onClick={() => onPick(entry.pick)}
                        aria-label={text.settings.personAction(entry.name, actionLabel)}
                      >
                        {actionLabel}
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}
      {allowEmail && email.includes('@') && !emailKnown ? (
        <div className="mt-2">
          {/* Offered once the search has answered, so a registered match is seen before an invitation. */}
          <Button loading={pending === personPickKey(invite)} disabled={held || searching || !validEmail} onClick={() => onPick(invite)}>
            {sharingCopy.invite}
          </Button>
          {!validEmail ? <p className="mt-1 text-xs text-bad-ink">{sharingCopy.invalidEmail}</p> : null}
        </div>
      ) : null}
    </div>
  )
}
