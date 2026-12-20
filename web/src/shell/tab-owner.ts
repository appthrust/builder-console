import type { Me } from '../model/contracts/console'

// A document owns one query cache, router and set of in-flight writes. Never
// retarget an old callback's storage writes to the person who just signed in.
let owner: string | undefined

export function ownsTab(me: Pick<Me, 'projectId'> & { person: Pick<Me['person'], 'id' | 'subject'> }): boolean {
  const identity = JSON.stringify([me.projectId, me.person.id, me.person.subject])
  owner ??= identity
  return owner === identity
}

function tabKey(key: string): string {
  if (!owner) throw new Error('Console account not loaded')
  return `${key}:${owner}`
}

// The router can ask for a scroll key before the first account has loaded.
export function tabScrollKey(entry: string): string {
  return owner ? tabKey(entry) : `pending:${entry}`
}

export const accountStorage = {
  getItem: (key: string) => sessionStorage.getItem(tabKey(key)),
  setItem: (key: string, value: string) => sessionStorage.setItem(tabKey(key), value),
  removeItem: (key: string) => sessionStorage.removeItem(tabKey(key)),
}
