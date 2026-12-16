import { useQueries, useQuery } from '@tanstack/react-query'
import { Search } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { appUseRolesQuery, identitySearchQuery, platformGroupsQuery } from '../../api/queries/application-adoption'
import { copy } from '../../copy'
import {
  hintPeople,
  resolvePerson,
  rowName,
  searchablePerson,
  suggestionFor,
  type AdoptionRow,
  type PersonResolution,
} from '../../model/application-adoption'
import type { BindingSubject, IdentityProfile, PlatformUser } from '../../model/contracts/adoption'
import { Button, Dialog, Field, Loading, Notice, RadioCards, Select, TextInput, type RadioCardOption } from '../../ui'
import { text } from './copy'
import { UseRolesNotice } from './use-roles-notice'

/** What the administrator chose: the Platform subject and how it reads. */
export interface AssignChoice { subject: BindingSubject; label: string }

const profileKey = (profile: Pick<IdentityProfile, 'issuer' | 'subject'>) => `${profile.issuer}\n${profile.subject}`

/**
 * Assign one Application's first manager (application-adoption 03 §5.2). Only a `protected`
 * Platform candidate starts selected (D5); a `recorded` candidate, a Console hint person (once the
 * Platform's identity search confirms them), someone found by search, or a manually chosen Platform
 * group (D9) are picked by the administrator. Before assigning it says which use-plane roles the
 * assignee would gain through bindings naming "whoever can manage the Project" (H4).
 */
export function AssignDialog({ projectId, row, coverageReading, userName, onClose, onAssign }: {
  projectId: string
  row: AdoptionRow
  /** Coverage is being re-read: nothing is sent until it lands (03 §5.2 「読み込み直すまで、割り当てない」). */
  coverageReading: boolean
  userName: (user: PlatformUser) => string
  onClose: () => void
  onAssign: (choice: AssignChoice) => void
}) {
  const words = text.dialog
  const suggested = suggestionFor(row)
  const [mode, setMode] = useState<string | undefined>(suggested ? `candidate:${row.candidates.indexOf(suggested)}` : undefined)
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [found, setFound] = useState<string>()
  const [group, setGroup] = useState<string>()
  const search = useQuery({ ...identitySearchQuery(submitted), enabled: mode === 'search' && submitted !== '' })
  const groups = useQuery({ ...platformGroupsQuery, enabled: mode === 'group' })
  const usePlane = useQuery(appUseRolesQuery(projectId, row.application))

  // Console hint people, each looked up once by email through the Platform's identity search.
  const people = hintPeople(row)
  const lookups = useQueries({ queries: people.map(({ person }) => ({ ...identitySearchQuery(person.email), enabled: searchablePerson(person) })) })
  const resolution = (index: number): PersonResolution => {
    const entry = people[index]
    const lookup = lookups[index]
    if (!entry || !lookup || !searchablePerson(entry.person)) return { state: 'unresolved' }
    if (lookup.isError) return { state: 'unverifiable' }
    if (lookup.isPending) return { state: 'pending' }
    const user = resolvePerson(entry.person, lookup.data)
    return user ? { state: 'resolved', user } : { state: 'unresolved' }
  }

  const candidateOptions = row.candidates.map((candidate, index): RadioCardOption<string> => ({
    value: `candidate:${index}`,
    title: text.withNote(userName(candidate.subject), text.strength[candidate.strength]),
    description: candidate.subject.subject,
  }))
  const personOptions = people.map(({ person, role }, index): RadioCardOption<string> => {
    const state = resolution(index)
    return {
      value: `person:${person.id}`,
      title: text.withNote(person.displayName, `${text.role[role]}・${text.hint}`),
      description: state.state === 'resolved' ? person.email
        : state.state === 'pending' ? words.personPending
          : state.state === 'unverifiable' ? words.personUnverifiable : words.personUnresolved,
      disabled: state.state !== 'resolved',
    }
  })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    setFound(undefined)
    setSubmitted(query.trim())
  }
  const results = search.data ?? []
  const searchPanel = (
    <div className="space-y-3">
      <form onSubmit={submit} className="flex items-end gap-2">
        <Field id="adoption-search" label={words.searchLabel} className="min-w-0 flex-1">
          <TextInput id="adoption-search" value={query} autoComplete="off" onChange={(event) => setQuery(event.target.value)} />
        </Field>
        <Button type="submit" icon={<Search />} disabled={query.trim() === ''}>{words.searchButton}</Button>
      </form>
      {submitted === '' ? null : search.isPending ? <Loading label={words.searching} className="py-2" />
        : search.isError ? <Notice tone="error">{words.searchFailed}</Notice>
          : results.length === 0 ? <p className="text-sm text-stone-500">{words.noResults}</p>
            : (
              <RadioCards
                name="adoption-found"
                legend={words.results}
                value={found}
                onChange={setFound}
                options={results.map((profile) => ({ value: profileKey(profile), title: profile.displayName || profile.email || profile.subject, description: profile.email }))}
              />
            )}
    </div>
  )
  const groupList = groups.data ?? []
  const groupPanel = (
    <div className="space-y-2">
      {groups.isPending ? <Loading className="py-2" />
        : groups.isError ? <Notice tone="error">{words.groupsFailed}</Notice>
          : groupList.length === 0 ? <p className="text-sm text-stone-500">{words.noGroups}</p>
            : (
              <Field id="adoption-group" label={words.groupLabel}>
                <Select
                  id="adoption-group"
                  value={group}
                  onChange={setGroup}
                  placeholder={words.groupPlaceholder}
                  options={groupList.map((entry) => ({ value: entry.name, label: entry.displayName ? `${entry.displayName}（${entry.name}）` : entry.name }))}
                />
              </Field>
            )}
      {row.departments.map((name) => <p key={name} className="text-xs text-stone-500">{words.departmentNote(name)}</p>)}
    </div>
  )

  const choice = ((): AssignChoice | undefined => {
    if (!mode) return undefined
    if (mode.startsWith('candidate:')) {
      const candidate = row.candidates[Number(mode.slice('candidate:'.length))]
      return candidate ? { subject: candidate.subject, label: userName(candidate.subject) } : undefined
    }
    if (mode.startsWith('person:')) {
      const index = people.findIndex((entry) => `person:${entry.person.id}` === mode)
      const state = resolution(index)
      return state.state === 'resolved' ? { subject: state.user, label: people[index]!.person.displayName } : undefined
    }
    if (mode === 'search') {
      const profile = results.find((entry) => profileKey(entry) === found)
      return profile ? { subject: { kind: 'User', issuer: profile.issuer, subject: profile.subject }, label: profile.displayName || profile.email || profile.subject } : undefined
    }
    const picked = groupList.find((entry) => entry.name === group)
    return picked ? { subject: { kind: 'Group', name: picked.name }, label: picked.displayName || picked.name } : undefined
  })()

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title={words.title}
      description={rowName(row)}
      className="sm:max-w-xl"
      footer={
        <>
          <Button onClick={onClose}>{copy.common.cancel}</Button>
          <Button tone="primary" disabled={!choice || usePlane.isPending || coverageReading} onClick={() => { if (choice) onAssign(choice) }}>{words.submit}</Button>
        </>
      }
    >
      <div className="space-y-5">
        <RadioCards
          name="adoption-subject"
          legend={words.subject}
          value={mode}
          onChange={setMode}
          options={[
            ...candidateOptions,
            ...personOptions,
            { value: 'search', title: words.searchOption, description: words.searchOptionBody, children: searchPanel },
            { value: 'group', title: words.groupOption, description: words.groupOptionBody, children: groupPanel },
          ]}
        />
        <p className="text-xs text-stone-500">{words.roleNote}</p>
        <UseRolesNotice read={usePlane} />
        {choice ? (
          <Notice tone={choice.subject.kind === 'Group' ? 'warning' : 'info'}>
            <span data-testid="adoption-confirm-line">
              {choice.subject.kind === 'Group' ? words.confirmGroup(choice.label) : words.confirmPerson(choice.label)}
            </span>
          </Notice>
        ) : null}
      </div>
    </Dialog>
  )
}
