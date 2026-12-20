import { captureWrite, expect, seed, test } from '../support/fixtures'

test.describe('Directory cutover @directory', () => {
  for (const scope of ['all', 'directory']) {
    test(`department app totals wait for a successful ${scope} refresh @mock @story`, async ({ page, mock }) => {
      await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
      const group = seed.groups.sales
      await page.goto(`/${group.path}/-/apps`)
      const children = page.getByRole('region', { name: 'サブグループ' })
      const east = children.getByRole('link', { name: /^営業1部/ })
      const request = page.getByRole('link', { name: '見積作成を使いたい' })
      await expect(east).toHaveAccessibleName('営業1部 3')
      const match = (url: URL) => url.pathname === '/api/console/apps' && url.searchParams.get('scope') === scope && url.searchParams.get('group') === group.id
      await page.route(match, route => route.fulfill({ json: { unexpected: true } }))
      const retry = page.getByRole('button', { name: '再読み込み', exact: true })
      await expect(retry).toBeVisible({ timeout: 12_000 })
      await expect(east).toHaveAccessibleName('営業1部')
      await expect(request).toBeVisible()
      await page.unroute(match)
      await retry.click()
      await expect(east).toHaveAccessibleName('営業1部 3')
    })
  }

  test('an unavailable status does not confirm an empty department app tab @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    const stacks = `**/api/v1/projects/${seed.projectId}/application-stacks`
    await page.route(stacks, route => route.fulfill({ json: { unexpected: true } }))
    await page.goto('/sales/east/team-b/-/apps')
    const empty = page.getByText('このグループのアプリはまだありません。', { exact: true })
    const retry = page.getByRole('button', { name: '再読み込み', exact: true })
    await expect(retry).toBeVisible()
    await expect(empty).toHaveCount(0)
    await page.unroute(stacks)
    await retry.click()
    await expect(empty).toBeVisible()
  })

  test('department contacts show a failed refresh without losing the last known contact @mock @story', async ({ page }) => {
    const group = seed.groups.soumu
    await page.goto(`/${group.path}`)
    const contact = page.getByText('窓口: 田中 美咲', { exact: true })
    const count = page.getByText('メンバー 1 人', { exact: true })
    await expect(contact).toBeVisible()
    await expect(count).toBeVisible()
    const path = `**/api/console/directory/groups/${group.id}/members`
    await page.route(path, route => route.fulfill({ json: { unexpected: true } }))
    const retry = page.getByRole('region', { name: '部署の紹介' }).getByRole('button', { name: '再読み込み' })
    await expect(retry).toBeVisible({ timeout: 12_000 })
    await expect(contact).toBeVisible()
    await expect(count).toHaveCount(0)
    await page.unroute(path)
    await retry.click()
    await expect(count).toBeVisible()
    await expect(retry).toHaveCount(0)
  })

  test('a stale department directory does not claim zero finished apps @mock @story', async ({ page }) => {
    const group = seed.groups.planning
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(`/${group.path}`)
    const empty = page.getByText('まだアプリがありません。', { exact: true })
    const zero = page.getByRole('heading', { name: 'この部署のアプリ（0 件）' })
    await expect(empty).toBeVisible()
    await expect(zero).toBeVisible()
    const match = (url: URL) => url.pathname === '/api/console/apps' && url.searchParams.get('group') === group.id && url.searchParams.get('scope') === 'directory'
    await page.route(match, route => route.fulfill({ json: { unexpected: true } }))
    const retry = page.getByRole('button', { name: '再読み込み', exact: true })
    await expect(retry).toBeVisible({ timeout: 12_000 })
    await expect(empty).toHaveCount(0)
    await expect(zero).toHaveCount(0)
    await page.unroute(match)
    await retry.click()
    await expect(empty).toBeVisible()
    await expect(zero).toBeVisible()
  })

  test('department trials stay expanded on Back and reload only for the same account @mock @story', async ({ page, mock }) => {
    const path = `/${seed.groups.teamA.path}`
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto('/')
    await page.goto(path)
    const trials = page.getByRole('button', { name: /^試用・準備中/ })
    const report = page.getByRole('link', { name: '日報', exact: true })
    await expect(trials).toHaveAttribute('aria-expanded', 'false')
    await trials.click()
    await report.press('Enter')
    await expect(page).toHaveURL(`${path}/nippo`)
    await page.goBack()
    await expect(report).toBeVisible()
    await page.reload()
    await expect(report).toBeVisible()
    await trials.click()
    await page.reload()
    await expect(trials).toHaveAttribute('aria-expanded', 'false')
    await trials.click()
    await expect(report).toBeVisible()
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    await page.reload()
    await expect(trials).toHaveAttribute('aria-expanded', 'false')
    await expect(report).toHaveCount(0)
    await page.goBack()
    await expect(page).toHaveURL('/')
  })

  test('member lists keep independent sorting and disclosure on Back and reload @mock @story', async ({ page }) => {
    const team = seed.groups.teamA
    await page.goto(`/${team.path}`)
    const tabs = page.getByRole('navigation', { name: 'グループのページ' })
    await tabs.getByRole('link', { name: 'メンバー' }).click()
    const direct = page.getByRole('table', { name: 'メンバー', exact: true })
    const inherited = page.getByRole('table', { name: /^上位グループ/ })
    const toggle = page.getByRole('button', { name: /^上位グループ/ })
    await direct.getByRole('button', { name: 'メールアドレス' }).click()
    await toggle.click()
    await inherited.getByRole('button', { name: '継承元' }).click()
    await tabs.getByRole('link', { name: 'アプリ' }).click()
    await page.goBack()
    await expect(direct.getByRole('row').nth(1)).toContainText('鈴木 一郎')
    await expect(inherited.getByRole('columnheader', { name: '継承元' })).toHaveAttribute('aria-sort', 'ascending')
    await page.reload()
    await expect(direct.getByRole('columnheader', { name: 'メールアドレス' })).toHaveAttribute('aria-sort', 'ascending')
    await expect(inherited.getByText('佐藤 花子')).toBeVisible()
    await toggle.click()
    await page.reload()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(inherited.getByRole('columnheader', { name: '継承元' })).toHaveAttribute('aria-sort', 'ascending')
    await page.goBack()
    await expect(page).toHaveURL(`/${team.path}`)
  })

  test('groups and members are read-only with links into the Directory; profiles redirect there @mock @story', async ({ page, mock }) => {
    void mock
    const main = page.getByRole('main')
    const team = seed.groups.teamA

    await page.goto(`/${team.path}`)
    await expect(main.getByRole('heading', { name: team.name, exact: true, level: 1 })).toBeVisible()
    // The headline counts the team's own members; people reached through 営業本部 are secondary.
    await expect(main.getByText('メンバー 2 人・ほか継承 1 人', { exact: true })).toBeVisible()
    const tabs = main.getByRole('navigation', { name: 'グループのページ', exact: true })
    await expect(tabs.getByRole('link')).toHaveText(['フロント', 'アプリ', 'メンバー'])
    const manage = main.getByRole('link', { name: 'ディレクトリで管理', exact: true })
    await expect(manage).toHaveAttribute('href', new RegExp(`/groups/${team.id}$`))
    await expect(manage).toHaveAttribute('target', '_blank')
    await expect(main.getByRole('button', { name: '書く', exact: true })).toHaveCount(0)
    await expect(main.getByRole('button', { name: '編集', exact: true })).toHaveCount(0)
    // People live in the Directory: a maker chip leaves the console, so it opens a new tab and this page stays.
    const maker = main.getByRole('region', { name: 'この部署で作っている人', exact: true }).getByRole('link').first()
    await expect(maker).toHaveAttribute('href', /\/people\/[^/]+$/)
    await expect(maker).toHaveAttribute('target', '_blank')
    await expect(maker).toHaveAttribute('rel', /noopener/)

    await tabs.getByRole('link', { name: 'メンバー', exact: true }).click()
    await expect(page).toHaveURL(`/${team.path}/-/members`)
    const members = main.getByRole('table', { name: 'メンバー', exact: true })
    await expect(members.getByRole('row').filter({ hasText: seed.me.name })).toBeVisible()
    await expect(members.getByRole('row').filter({ hasText: '佐藤 花子' })).toHaveCount(0)
    const inheritedToggle = main.getByRole('button', { name: '上位グループから引き継いだメンバー（1 人）', exact: true })
    await expect(inheritedToggle).toHaveAttribute('aria-expanded', 'false')
    await inheritedToggle.click()
    const inherited = main.getByRole('table', { name: '上位グループから引き継いだメンバー（1 人）', exact: true })
    await expect(inherited.getByRole('row').filter({ hasText: '佐藤 花子' })).toContainText('営業本部 から')
    await expect(main.getByRole('button', { name: '人を追加' })).toHaveCount(0)
    await expect(main.getByRole('combobox')).toHaveCount(0)
    await expect(main.getByText('メンバーの追加や役割の変更は、ディレクトリで行います。', { exact: true })).toBeVisible()

    await page.goto(`/${team.path}/-/settings`)
    await expect(main.getByRole('heading', { name: 'ページが見つかりません', exact: true })).toBeVisible()
    await page.goto('/-/admin/groups')
    await expect(main.getByRole('heading', { name: 'ページが見つかりません', exact: true })).toBeVisible()

    await page.goto('/-/account')
    await expect(main.getByRole('link', { name: 'ディレクトリで変更する', exact: true })).toHaveAttribute('href', /\/people\/me$/)

    // The Directory app serves the profile; the mock has no Directory UI, so stand in for its page.
    await page.route((url) => url.pathname === '/people/p-sato', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Directory profile</h1>' }))
    await page.goto('/-/people/p-sato')
    await page.waitForURL((url) => url.pathname === '/people/p-sato')
    await expect(page.getByRole('heading', { name: 'Directory profile', exact: true })).toBeVisible()
  })

  test('a console admin moves people and groups into the Directory once and sees the result @mock @story', async ({ page, mock }) => {
    await mock.console('migration', {})
    await page.goto('/-/admin/platform')
    const main = page.getByRole('main')
    const banner = main.getByRole('status').filter({ hasText: '人とグループをディレクトリへ移す' })
    await expect(banner).toContainText('人 5 人・グループ 6 件・所属 6 件')
    await banner.getByRole('button', { name: 'ディレクトリへ移す', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '人とグループをディレクトリへ移しますか？', exact: true })
    const migrate = await captureWrite(page, 'POST', '/api/console/admin/directory-migrate', () => dialog.getByRole('button', { name: '移す', exact: true }).click())
    expect(migrate.request.method()).toBe('POST')
    const done = main.getByRole('status').filter({ hasText: 'ディレクトリへ移しました' })
    await expect(done).toContainText('移した数: 人 5 人・グループ 6 件・所属 6 件')
    await expect(main.getByRole('button', { name: 'ディレクトリへ移す', exact: true })).toHaveCount(0)

    await page.reload()
    await expect(main.getByRole('heading', { name: '基盤の設定', exact: true, level: 1 })).toBeVisible()
    await expect(main.getByText('人とグループをディレクトリへ移す', { exact: true })).toHaveCount(0)
  })
})
