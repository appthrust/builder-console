import { isUnknownPerson, pathPrefixes, type BusinessApp, type DirectoryEntry, type Group } from '../../model/contracts/console'
import { paths } from '../../routes/paths'
import { parseResourcePath } from '../../routes/resource-path'

/** Keep only the resource path when submitting a pasted Console link. */
export function appSearchTerm(input: string, origin: string): string {
  return input.trim().replace(/(?<!\S)(?:https?:\/\/|\/(?!\/))\S*/gi, term => resourceTerm(term, origin))
}

function resourceTerm(term: string, origin: string): string {
  try {
    const url = new URL(term, origin)
    if (url.origin !== origin) return term
    const permanent = /^\/-\/apps\/([^/]+)\/?$/.exec(url.pathname)
    if (permanent) return paths.appById(decodeURIComponent(permanent[1]))
    const resource = parseResourcePath(url.pathname)
    return resource ? `/${resource.path}` : term
  } catch {
    return term
  }
}

type SearchableApp = Pick<BusinessApp, 'id' | 'displayName' | 'description' | 'path' | 'group' | 'tags' | 'capabilities' | 'owners'>

// Match the directory cards' subtree counts using only groups visible to this caller.
export function ancestorNames(groups: readonly Pick<Group, 'path' | 'name'>[]) {
  const names = new Map(groups.map(group => [group.path, group.name]))
  const ancestors = new Map<string, string>()
  for (const { path } of groups) {
    if (!path.includes('/')) continue
    const parents = pathPrefixes(path).slice(0, -1)
    ancestors.set(path, parents.map(parent => names.get(parent)).join('\n'))
  }
  return ancestors
}

/** Match only authorized apps already returned by scope=all; owner names are not an API filter. */
export function matchesAppSearch(app: BusinessApp, query: string, ancestors?: ReadonlyMap<string, string>): boolean {
  return matchesSearch(app, query, ancestors, app.slug)
}

/** Directory entries deliberately contain neither the guide nor the sharing policy. */
export function matchesDirectoryEntrySearch(entry: DirectoryEntry, query: string, ancestors?: ReadonlyMap<string, string>): boolean {
  return matchesSearch(entry, query, ancestors)
}

function matchesSearch(app: SearchableApp, query: string, ancestors?: ReadonlyMap<string, string>, slug = ''): boolean {
  // Compare permanent IDs before normalizing human-readable terms, regardless of word order.
  const words = query.trim().split(/\s+/)
  if (words.length === 1 && words[0].startsWith('/-/apps/')) return words[0] === paths.appById(app.id)
  const searchable = [app.displayName, app.description, `/${app.path}`, slug, app.group?.name, app.group?.path,
    app.group && ancestors?.get(app.group.path), ...app.tags,
    ...app.capabilities, ...app.owners.flatMap((owner) => (isUnknownPerson(owner) ? [] : [owner.displayName, owner.email]))]
    .join('\n').normalize('NFKC').toLocaleLowerCase('ja')
  return words.every(word => word.startsWith('/-/apps/')
    ? word === paths.appById(app.id)
    : searchable.includes(word.normalize('NFKC').toLocaleLowerCase('ja')))
}
