import { isUnknownPerson, type BusinessApp, type DirectoryEntry } from '../../model/contracts/console'

type SearchableApp = Pick<BusinessApp, 'displayName' | 'description' | 'path' | 'group' | 'tags' | 'capabilities' | 'owners'>

/** Match only authorized apps already returned by scope=all; owner names are not an API filter. */
export function matchesAppSearch(app: BusinessApp, query: string): boolean {
  return matchesSearch(app, query, app.slug)
}

/** Directory entries deliberately contain neither the guide nor the sharing policy. */
export function matchesDirectoryEntrySearch(entry: DirectoryEntry, query: string): boolean {
  return matchesSearch(entry, query)
}

function matchesSearch(app: SearchableApp, query: string, slug = ''): boolean {
  const words = query.normalize('NFKC').toLocaleLowerCase('ja').trim().split(/\s+/).filter(Boolean)
  const searchable = [app.displayName, app.description, `/${app.path}`, slug, app.group?.name ?? '', app.group?.path ?? '', ...app.tags,
    ...app.capabilities, ...app.owners.flatMap((owner) => (isUnknownPerson(owner) ? [] : [owner.displayName, owner.email]))]
    .join('\n').normalize('NFKC').toLocaleLowerCase('ja')
  return words.every((word) => searchable.includes(word))
}
