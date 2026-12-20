import { isUnknownPerson, pathPrefixes, type BusinessApp, type DirectoryEntry, type Group } from '../../model/contracts/console'
import { paths } from '../../routes/paths'
import { parseResourcePath } from '../../routes/resource-path'

/** Keep only the resource path when submitting a pasted Console link. */
export function appSearchTerm(input: string, origin: string): string {
  const term = input.trim()
  if (!/^(?:https?:\/\/|\/(?!\/))/i.test(term) || /\s/.test(term)) return term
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
  // A permanent link identifies one app, not a substring of another app's metadata.
  if (query.startsWith('/-/apps/')) return query === paths.appById(app.id)
  const words = query.normalize('NFKC').toLocaleLowerCase('ja').trim().split(/\s+/).filter(Boolean)
  const searchable = [app.displayName, app.description, `/${app.path}`, slug, app.group?.name, app.group?.path,
    app.group && ancestors?.get(app.group.path), ...app.tags,
    ...app.capabilities, ...app.owners.flatMap((owner) => (isUnknownPerson(owner) ? [] : [owner.displayName, owner.email]))]
    .join('\n').normalize('NFKC').toLocaleLowerCase('ja')
  return words.every((word) => searchable.includes(word))
}
