// Console URL builders (ux-design §7.1.1). Group and app URLs are dynamic
// splats, so links take these strings through `<HrefLink href>` / `<LinkButton href>`.

export type GroupTab = 'front' | 'apps' | 'members'
export type AppTab = 'overview' | 'guide' | 'data' | 'releases' | 'settings' | 'logs'

/** データ tab deep link: `table` = `<schema>.<name>`, `q` = search, `row` = key of the row whose sheet is open. */
export type AppDataSearch = {
  table?: string
  q?: string
  row?: string
  offset?: string
  orderBy?: string
  direction?: 'asc' | 'desc'
}

export type NewAppSearch = { group?: string; resume?: string; template?: string; intent?: string }

/** 自分のアプリ: `stack` = the Platform stack whose operations are open below the list, with its データ deep link. */
export type MineSearch = { status?: 'problem'; stack?: string; tool?: 'settings' | 'data' } & AppDataSearch

function withSearch(path: string, values: Record<string, string | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value) search.set(key, value)
  }
  return search.size ? `${path}?${search}` : path
}

const encodePath = (path: string) => path.split('/').filter(Boolean).map(encodeURIComponent).join('/')

export const paths = {
  home: '/',
  search: (q: string) => (q ? `/?${new URLSearchParams({ q })}` : '/'),
  mine: ({ status, stack, tool, table, q, row, offset, orderBy, direction }: MineSearch = {}) =>
    withSearch('/mine', { status, stack, tool, table, q, row, offset, orderBy, direction }),
  drafts: () => '/-/drafts',
  directory: '/company',
  directorySearch: (q: string) => withSearch('/company', { q }),
  account: () => '/-/account',
  help: '/help',
  adminPlatform: '/-/admin/platform',
  adminAppManagers: '/-/admin/app-managers',
  new: ({ group, resume, template, intent }: NewAppSearch = {}) => withSearch('/new', { group, resume, template, intent }),
  excel2app: (draft?: string) => withSearch('/-/excel2app', { draft }),
  build: (draftId: string) => `/-/build/${encodeURIComponent(draftId)}`,
  improve: (draftId: string) => `/-/improve/${encodeURIComponent(draftId)}`,
  proposal: (id: string) => `/-/proposals/${encodeURIComponent(id)}`,
  proposals: (applicationId?: string) => withSearch('/-/proposals', { applicationId }),
  group: (path: string, tab: GroupTab = 'front') => `/${encodePath(path)}${tab === 'front' ? '' : `/-/${tab}`}`,
  /** An app page from the app's canonical path (`BusinessApp.path`, `DirectoryEntry.path`), never rebuilt from its group. */
  app: (appPath: string, tab: AppTab = 'overview') => `/${encodePath(appPath)}${tab === 'overview' ? '' : `/-/${tab}`}`,
  appData: (appPath: string, { table, q, row, offset, orderBy, direction }: AppDataSearch = {}) =>
    withSearch(`/${encodePath(appPath)}/-/data`, { table, q, row, offset, orderBy, direction }),
  appById: (appId: string) => `/-/apps/${encodeURIComponent(appId)}`,
  /** A maker's page: who they are and the apps they own. */
  person: (personId: string) => `/-/people/${encodeURIComponent(personId)}`,
  requestAccess: (appName: string, reason?: string): string =>
    withSearch(`/-/request-access/${encodeURIComponent(appName)}`, { reason }),
}
