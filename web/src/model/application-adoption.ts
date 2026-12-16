// Adopting existing Applications (application-adoption 03 §3–§5): which Platform
// Applications have no Application-scope manager, and whom an administrator may
// assign as the first one. The Platform is the only authority: coverage,
// candidates and every write's answer come from it. Only a `protected` Platform
// candidate is ever chosen for the administrator (D5); a `recorded` candidate and
// the Console's own records (owners, managing department, creator, joined to the
// Application by name only) are shown and selectable, never pre-selected. A
// Console person becomes a Platform user only through the Platform's identity
// search, and a Console department never becomes a Platform group (D9).
import { isUnknownPerson, managementGroupName, type BusinessApp, type Group, type Person } from './contracts/console'
import type {
  AdoptionCandidate,
  AuthorityBinding,
  AuthorityCoverage,
  BindingSubject,
  CandidateStrength,
  IdentityProfile,
  PlatformUser,
  UseRoleBindings,
} from './contracts/adoption'
import { platformApplicationName } from './application-iam'

/** The role every adoption assigns: the built-in Admin, the same one a creator receives. */
export const ADOPTION_ROLE = 'Admin'
/** One binding per Application UID: a resend or a second administrator meets 409, never a second binding. */
export const adoptionBindingName = (applicationUid: string) => `adopted-${applicationUid}`

export interface AdoptionRow {
  application: string
  applicationUid: string
  management: 'managed' | 'unmanaged'
  /** Distinct subjects a usable binding names (a group counts once); not a head count (D13). */
  managers: number
  /** An AppInstallation owns it; no person is assigned. */
  installation: boolean
  /** Protected first, then recorded. */
  candidates: AdoptionCandidate[]
  /** Console app records joined to this Application by name (normally one). */
  consoleApps: BusinessApp[]
  /** Console hints, deduplicated across those records. */
  owners: Person[]
  creators: Person[]
  departments: string[]
  /** Console owners the Directory no longer resolves. */
  removedOwners: number
}

const STRENGTH_ORDER: Record<CandidateStrength, number> = { protected: 0, recorded: 1 }

function pushPerson(list: Person[], person: Person) {
  if (!list.some((entry) => entry.id === person.id)) list.push(person)
}

/** The display name: the Console app's, else the Platform name. */
export const rowName = (row: AdoptionRow) => row.consoleApps[0]?.displayName ?? row.application

/** Coverage joined with Console app records by Platform Application name; sorted by display name. */
export function joinCoverage(coverage: AuthorityCoverage, apps: readonly BusinessApp[], groups: readonly Pick<Group, 'id' | 'name'>[]): AdoptionRow[] {
  const byName = new Map<string, BusinessApp[]>()
  for (const app of apps) {
    const name = platformApplicationName(app)
    if (!name) continue
    byName.set(name, [...(byName.get(name) ?? []), app])
  }
  const rows = coverage.applications.map((entry): AdoptionRow => {
    const consoleApps = byName.get(entry.application) ?? []
    const owners: Person[] = []
    const creators: Person[] = []
    const departments: string[] = []
    let removedOwners = 0
    for (const app of consoleApps) {
      for (const owner of app.owners) {
        if (isUnknownPerson(owner)) removedOwners += 1
        else pushPerson(owners, owner)
      }
      if (!isUnknownPerson(app.createdBy)) pushPerson(creators, app.createdBy)
      const department = managementGroupName(app, groups)
      if (department && !departments.includes(department)) departments.push(department)
    }
    return {
      application: entry.application,
      applicationUid: entry.applicationUid,
      management: entry.management,
      managers: entry.applicationManagers,
      installation: entry.appInstallationManaged,
      candidates: [...entry.candidates].sort((a, b) => STRENGTH_ORDER[a.strength] - STRENGTH_ORDER[b.strength]),
      consoleApps,
      owners,
      creators,
      departments,
      removedOwners,
    }
  })
  return rows.sort((a, b) => rowName(a).localeCompare(rowName(b), 'ja'))
}

/** Still needs a first manager and is not owned by an installation: the default list. */
export const needsManager = (row: AdoptionRow) => row.management === 'unmanaged' && !row.installation

/**
 * The only first manager chosen for the administrator (D5): a `protected` Platform candidate.
 * A `recorded` candidate and Console hints are never suggested, pre-selected or batched.
 */
export function suggestionFor(row: AdoptionRow): AdoptionCandidate | undefined {
  return row.candidates.find((candidate) => candidate.strength === 'protected')
}

/** The Console people shown as hints, in order: owners, then creators not already owners. */
export function hintPeople(row: AdoptionRow): Array<{ person: Person; role: 'owner' | 'creator' }> {
  const people: Array<{ person: Person; role: 'owner' | 'creator' }> = row.owners.map((person) => ({ person, role: 'owner' }))
  for (const person of row.creators) {
    if (!row.owners.some((owner) => owner.id === person.id)) people.push({ person, role: 'creator' })
  }
  return people
}

/** Whether a Console person can be looked up at all: a signed-in person with an identity subject. */
export const searchablePerson = (person: Person) => !person.pending && Boolean(person.subject) && Boolean(person.email)

/**
 * A Console person as a Platform user, from the Platform's identity search for their email:
 * exactly one profile with the same subject and the same email (case-insensitive). Anything
 * else (none, several issuers, another subject) is not this person.
 */
export function resolvePerson(person: Person, profiles: readonly IdentityProfile[]): PlatformUser | undefined {
  if (!searchablePerson(person)) return undefined
  const email = person.email.toLowerCase()
  const matches = profiles.filter((profile) => profile.subject === person.subject && profile.email.toLowerCase() === email)
  const [only] = matches
  return matches.length === 1 && only ? { kind: 'User', issuer: only.issuer, subject: only.subject } : undefined
}

/** A Console person's lookup: still running, found, not found, or the search could not be made. */
export type PersonResolution =
  | { state: 'pending' }
  | { state: 'resolved'; user: PlatformUser }
  | { state: 'unresolved' }
  | { state: 'unverifiable' }

const sameSubject = (a: BindingSubject, b: BindingSubject) =>
  a.kind === 'User' ? b.kind === 'User' && a.issuer === b.issuer && a.subject === b.subject : b.kind === 'Group' && a.name === b.name

/** The same subjects, in any order, none missing and none extra. */
export const sameSubjects = (read: readonly BindingSubject[], asked: readonly BindingSubject[]) =>
  read.length === asked.length && asked.every((subject) => read.some((entry) => sameSubject(entry, subject)))

/**
 * After a 409, whether the Application already has exactly the adoption asked for (D11): the
 * binding read back has the expected name, role and only the asked subject, it is bound to the
 * UID the administrator saw (the name carries it, and the re-read coverage still has that UID),
 * and the re-read coverage says managed. Anything else is an unknown outcome.
 */
export function confirmsAdoption(
  asked: { applicationUid: string; subject: BindingSubject },
  bindings: readonly AuthorityBinding[],
  current: { applicationUid: string; management: string } | undefined,
): boolean {
  const binding = bindings.find((entry) => entry.name === adoptionBindingName(asked.applicationUid))
  return binding !== undefined && binding.role === ADOPTION_ROLE && sameSubjects(binding.subjects, [asked.subject])
    && current?.applicationUid === asked.applicationUid && current.management === 'managed'
}

/**
 * The use-plane roles an Application manager would gain (H4): roles of the Application's role
 * bindings that name "whoever can manage the Project" (`ProjectAccess` with `project.manage`),
 * which an Application-scope Admin satisfies for this Application.
 */
export function gainedUseRoles(bindings: UseRoleBindings): string[] {
  const roles: string[] = []
  for (const binding of bindings.bindings) {
    const names = binding.subjects.some((subject) => subject.kind === 'ProjectAccess' && subject.action === 'project.manage')
    if (names && !roles.includes(binding.role)) roles.push(binding.role)
  }
  return roles
}
