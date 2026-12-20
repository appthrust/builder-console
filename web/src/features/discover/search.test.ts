import { describe, expect, test } from 'bun:test'
import type { DirectoryEntry } from '../../model/contracts/console'
import { businessAppOf } from '../../api/testing/app-domain'
import { ancestorNames, appSearchTerm, matchesAppSearch, matchesDirectoryEntrySearch } from './search'

describe('appSearchTerm', () => {
  const origin = 'https://console.example.org'
  test('drops the tab, row and fragment from Console links before search navigation', () => {
    for (const link of ['/sales/app/', '/sales/app?as=user#comments', `${origin}/sales/app/-/data?row=123&q=test`]) {
      expect(appSearchTerm(link, origin)).toBe('/sales/app')
    }
    expect(appSearchTerm('/-/personal/123/-/guide#comments', origin)).toBe('/-/personal/123')
  })
  test('strips link details without changing surrounding words or spacing', () => {
    expect(appSearchTerm(`備品　${origin}/sales/app/-/data?table=items&row=12  ＰＤＦ`, origin))
      .toBe('備品　/sales/app  ＰＤＦ')
    expect(appSearchTerm('/-/apps/inventory?as=user#comments 営業1課', origin)).toBe('/-/apps/inventory 営業1課')
    expect(appSearchTerm('備品 https://other.example.org/sales/app#comments', origin)).toBe('備品 https://other.example.org/sales/app#comments')
  })
  test('preserves other origins, malformed links, reserved screens and multiword searches', () => {
    for (const term of ['https://other.example.org/sales/app', '//other.example.org/sales/app', 'http://[', '/bad%zz/', '/help#share', '/sales/app ＰＤＦ', '見積 & #PDF + 50%']) {
      expect(appSearchTerm(term, origin)).toBe(term)
    }
  })
})

const owner = { id: 'owner', subject: 's', pending: false, displayName: 'Storage Proof', email: 'storage@example.com', avatarVersion: null }
const app = businessAppOf({
  id: 'inventory', slug: 'inventory', path: 'sales/team-a/inventory', displayName: '備品棚卸', description: '在庫と発注を確認', icon: '', tags: ['備品'],
  group: { id: 'team-a', path: 'sales/team-a', name: '営業1課' }, owners: [owner], createdBy: owner,
  stackId: null, appName: null, share: { scope: 'company', groupIds: [], extraPersonIds: [] }, createdAt: '', updatedAt: '',
  guide: '月末に集計してください', capabilities: ['PDF で一覧を出す', '注文書を作る'], screenshots: [], contribution: { scope: 'group' },
})

describe('matchesAppSearch', () => {
  test('matches owner names without narrowing the authorized list through server q', () => {
    expect(matchesAppSearch(app, 'Storage')).toBe(true)
    expect(matchesAppSearch(app, 'proof')).toBe(true)
    expect(matchesAppSearch(app, 'ＳＴＯＲＡＧＥ')).toBe(true)
    expect(matchesAppSearch(app, 'storage@example.com')).toBe(true)
  })
  test('preserves app, description, tags, group and URL name search', () => {
    for (const term of ['備品棚卸', '発注', '備品', '営業1課', 'sales/team-a', 'inventory']) expect(matchesAppSearch(app, term)).toBe(true)
  })
  test('matches capabilities without searching the guide', () => {
    expect(matchesAppSearch(app, '注文書')).toBe(true)
    expect(matchesAppSearch(app, 'ｐｄｆ')).toBe(true)
    expect(matchesAppSearch(app, 'Storage PDF')).toBe(true)
    expect(matchesAppSearch(app, '月末')).toBe(false)
  })
  test('combines whitespace separated terms across fields and rejects unmatched terms', () => {
    expect(matchesAppSearch(app, ' Storage  営業1課 ')).toBe(true)
    expect(matchesAppSearch(app, 'Storage 総務')).toBe(false)
    expect(matchesAppSearch(app, 'nobody')).toBe(false)
    expect(matchesAppSearch({ ...app, owners: [] }, 'Storage')).toBe(false)
    expect(matchesAppSearch(app, '   ')).toBe(true)
  })
})

const entry: DirectoryEntry = {
  id: app.id, path: app.path, displayName: app.displayName,
  description: app.description, icon: app.icon, tags: app.tags, capabilities: app.capabilities, screenshots: [],
  group: app.group, owners: app.owners, appName: 'inventory', stackId: 'stack-inventory',
  createdAt: app.createdAt, updatedAt: app.updatedAt, canOpen: false, contribution: app.contribution, permissions: app.permissions,
}

describe('matchesDirectoryEntrySearch', () => {
  test('permanent IDs remain exact alongside normalized search terms', () => {
    expect(matchesDirectoryEntrySearch(entry, '/-/apps/inventory ＰＤＦ')).toBe(true)
    expect(matchesAppSearch(app, '営業１課　/-/apps/inventory')).toBe(true)
    expect(matchesAppSearch(app, '備品 /-/apps/INVENTORY')).toBe(false)
    expect(matchesDirectoryEntrySearch(entry, '/-/apps/inventory 総務')).toBe(false)
  })
  test('permanent links match exact IDs even after an app moves', () => {
    const origin = 'https://console.example.org'
    const term = appSearchTerm(`${origin}/-/apps/%69nventory/?as=user#comments`, origin)
    expect(term).toBe('/-/apps/inventory')
    expect(matchesAppSearch({ ...app, path: 'new/location' }, term)).toBe(true)
    expect(matchesDirectoryEntrySearch(entry, term)).toBe(true)
    expect(matchesAppSearch({ ...app, id: 'inventory-extra', description: term }, term)).toBe(false)
    expect(matchesDirectoryEntrySearch(entry, '/-/apps/INVENTORY')).toBe(false)
    expect(matchesDirectoryEntrySearch(entry, appSearchTerm('https://other.example.org' + term, origin))).toBe(false)
    expect(appSearchTerm('/-/apps/bad%zz', origin)).toBe('/-/apps/bad%zz')
  })
  test('matches exact parent paths, not similarly named siblings or personal apps', () => {
    const ancestors = ancestorNames([
      { path: 'sales/team-a', name: '営業1課' },
      { path: 'sale', name: '特販部' },
      { path: 'sales', name: '営業本部' },
    ])
    expect(matchesAppSearch(app, '営業本部 ＰＤＦ', ancestors)).toBe(true)
    expect(matchesDirectoryEntrySearch(entry, '営業本部　営業１課', ancestors)).toBe(true)
    expect(matchesDirectoryEntrySearch(entry, '特販部', ancestors)).toBe(false)
    expect(matchesAppSearch({ ...app, group: undefined }, '営業本部', ancestors)).toBe(false)
  })
  test('finds the same path with or without its leading slash and preserves personal URL names', () => {
    for (const term of [app.path, `/${app.path}`, '/ＳＡＬＥＳ/team-a/inventory　備品']) {
      expect(matchesAppSearch(app, term)).toBe(true)
      expect(matchesDirectoryEntrySearch(entry, term)).toBe(true)
    }
    const personal = { ...app, group: undefined, path: '-/personal/abc123', slug: 'stock-check' }
    expect(matchesAppSearch(personal, 'stock-check')).toBe(true)
    expect(matchesAppSearch(personal, '/-/personal/abc123')).toBe(true)
    expect(matchesAppSearch(personal, '/sales/team-a/stock-check')).toBe(false)
  })
  test('matches all directory fields without requiring full app metadata', () => {
    for (const term of ['備品棚卸', '発注', '備品', '営業1課', 'sales/team-a', 'inventory', '注文書', 'Storage', 'storage@example.com']) {
      expect(matchesDirectoryEntrySearch(entry, term)).toBe(true)
    }
    expect(matchesDirectoryEntrySearch(entry, 'ＳＴＯＲＡＧＥ ｐｄｆ')).toBe(true)
    expect(matchesDirectoryEntrySearch(entry, '   ')).toBe(true)
  })
  test('rejects absent terms and does not depend on whether the app can be opened', () => {
    expect(matchesDirectoryEntrySearch(entry, 'Storage 総務')).toBe(false)
    expect(matchesDirectoryEntrySearch(entry, '月末')).toBe(false)
    expect(matchesDirectoryEntrySearch({ ...entry, owners: [] }, 'Storage')).toBe(false)
    expect(matchesDirectoryEntrySearch({ ...entry, canOpen: true }, '注文書')).toBe(true)
  })
})
