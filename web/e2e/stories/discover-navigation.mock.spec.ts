import { test, expect, seed } from '../support/fixtures'

test.describe('Discover navigation @discover', () => {
  test('See all retains directory-only apps without granting access @mock @story', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    await page.goto(`/${seed.groups.teamA.path}`)
    await page.getByRole('link', { name: 'すべて →' }).click()
    await expect(page.getByRole('main')).not.toContainText('このグループのアプリはまだありません。')
    await expect(page.getByRole('link', { name: '見積作成を開く' })).toHaveCount(0)
    await page.getByRole('link', { name: '見積作成を使いたい' }).click()
    await expect(page).toHaveURL(/request-access\/mitsumori/)
  })

  test('a viewer keeps normalized multi-field matches from home to the directory and back @mock @story', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    await page.goto('/?q=%20%20')
    const search = page.getByRole('searchbox')
    await expect(search).toHaveValue('')
    const query = '見積　ＰＤＦ'
    await search.fill(`　${query}　`)
    await search.press('Enter')
    await expect(page.getByRole('link', { name: '見積作成を使いたい' })).toBeVisible()
    await page.getByRole('link', { name: /ディレクトリで探す/ }).click()
    await expect(page).toHaveURL(url => url.pathname === '/company' && url.searchParams.get('q') === query)
    await expect(search).toHaveValue(query)
    await expect(page.getByRole('main')).toContainText('見積作成')
    await search.fill('見積 営業1課')
    await search.press('Enter')
    await expect(page.getByRole('heading', { name: '「見積 営業1課」の検索結果' })).toBeVisible()
    await expect(page.getByRole('main')).toContainText('見積作成')
    await page.goBack()
    await expect(search).toHaveValue(query)
    await page.getByRole('link', { name: '検索をやめる' }).click()
    await expect(search).toHaveValue('')
    await expect(page).toHaveURL('/company')
  })

  test('an account switch discards unsent guide and comment text even for another administrator @mock @story', async ({ page, mock }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/guide`)
    await page.getByRole('button', { name: '編集', exact: true }).click()
    await page.getByRole('textbox', { name: 'つかいかた', exact: true }).fill('未保存ガイド')
    await page.getByRole('textbox', { name: 'コメントの本文' }).fill('未送信コメント')
    await mock.console('caller', { personId: 'p-suzuki', role: 'Admin' })
    await expect(page.getByRole('banner')).toContainText('鈴木 一郎', { timeout: 15_000 })
    await expect(page.getByRole('textbox', { name: 'コメントの本文' })).toHaveValue('')
    await page.getByRole('button', { name: '編集', exact: true }).click()
    await expect(page.getByRole('textbox', { name: 'つかいかた', exact: true })).not.toHaveValue('未保存ガイド')
  })

  test('moved and permanent links preserve the requested view and section @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    const canonical = `/${app.groupPath}/${app.slug}`
    await page.goto(`/sales/tokyo/team-a/${app.slug}/-/settings#share`)
    await expect(page).toHaveURL(`${canonical}/-/settings#share`)
    await expect(page.locator('#share')).toBeInViewport()

    await page.goto(`/-/apps/${app.id}?as=user#comments`)
    await expect(page).toHaveURL(`${canonical}?as=user#comments`)
    await expect(page.getByTestId('user-preview-banner')).toBeVisible()
    await expect(page.locator('#comments')).toBeInViewport()
  })

  test('help follows the current view and keeps a linked article open @mock @story', async ({ page, mock }) => {
    await page.setViewportSize({ width: 375, height: 640 })
    await page.goto('/help')
    const publish = page.getByRole('button', { name: 'アプリを出すまで' })
    const find = page.getByRole('button', { name: 'アプリを探す・開く' })
    const share = page.getByRole('button', { name: '公開範囲とは' })
    await expect(publish).toHaveAttribute('aria-expanded', 'true')
    await mock.console('role', { role: 'Viewer' })
    await expect(find).toHaveAttribute('aria-expanded', 'true', { timeout: 12_000 })
    await page.goto('/help#share')
    await expect(share).toHaveAttribute('aria-expanded', 'true')
    await mock.console('role', { role: 'Admin' })
    await expect(publish).toHaveAttribute('aria-expanded', 'false', { timeout: 12_000 })
    await expect(share).toHaveAttribute('aria-expanded', 'true')
    await expect(share).toBeInViewport()
  })

  test('keyboard focus stays with the selected language across both switches @mock @story', async ({ page }) => {
    await page.goto('/-/account')
    const japanese = page.getByRole('radio', { name: '日本語' })
    const english = page.getByRole('radio', { name: 'English' })
    await japanese.focus()
    await page.keyboard.press('ArrowRight')
    await expect(english).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.getByRole('heading', { name: 'Account settings' })).toBeVisible()
    await expect(english).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(japanese).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.getByRole('heading', { name: 'アカウントの設定' })).toBeVisible()
    await expect(japanese).toBeFocused()
  })

  test('guide validation follows a language change without reloading @mock @story', async ({ page }) => {
    await page.goto('/-/account')
    await expect(page.getByRole('radio', { name: '日本語' })).toBeChecked()
    await page.getByRole('radio', { name: 'English' }).click()
    await page.getByRole('link', { name: /^Home/ }).first().click()
    await page.getByRole('link', { name: `Manage ${seed.apps.mitsumori.name}`, exact: true }).click()
    await page.getByRole('link', { name: 'How to use', exact: true }).click()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const guide = page.getByRole('textbox', { name: 'How to use', exact: true })
    const save = page.getByRole('button', { name: 'Save', exact: true })
    const limit = 'a'.repeat(4000)
    await guide.fill(`${limit}b`)
    const warning = page.getByText('Keep the guide within 4,000 characters.', { exact: true })
    await expect(warning).toBeVisible()
    await expect(save).toBeDisabled()
    await guide.fill(limit)
    await expect(warning).toBeHidden()
    await expect(save).toBeEnabled()
  })

  test('preview exit does not duplicate history or leave the app on a direct link @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    const path = `/${app.groupPath}/${app.slug}`
    const settings = `${path}/-/settings`
    const exit = page.getByRole('button', { name: 'もとに戻る' })
    await page.goto(path)
    await page.getByRole('link', { name: '設定', exact: true }).click()
    await expect(page).toHaveURL(settings)
    await page.getByTestId('user-view-link').click()
    await exit.click()
    await expect(page).toHaveURL(settings)
    await page.goBack()
    await expect(page).toHaveURL(path)
    await page.goForward()
    await expect(page).toHaveURL(settings)
    await page.goto(`${path}/-/guide?as=user#comments`)
    await exit.click()
    await expect(page).toHaveURL(`${path}/-/guide#comments`)
    await expect(page.locator('#comments')).toBeInViewport()
  })

  test('leaving user preview restores the original section and sorted data view @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    const base = `/${app.groupPath}/${app.slug}/-`
    const preview = page.getByRole('link', { name: /利用者にはこう見えます/ })
    const exit = page.getByRole('button', { name: 'もとに戻る' })
    for (const section of ['guide#comments', 'settings#share']) {
      await page.goto(`${base}/${section}`)
      await preview.click()
      await exit.click()
      await expect(page).toHaveURL(`${base}/${section}`)
      await expect(page.locator(`#${section.split('#')[1]}`)).toBeInViewport()
    }
    const data = `${base}/data?table=public.products&orderBy=id&direction=desc`
    await page.goto(data)
    await expect(page.getByText('ノートPC', { exact: true }).first()).toBeVisible()
    await preview.click()
    await expect(page.getByText('ノートPC', { exact: true })).toHaveCount(0)
    await exit.click()
    await expect(page).toHaveURL(data)
    await expect(page.getByText('ノートPC', { exact: true }).first()).toBeVisible()
  })

  test('a preview comment survives cancelling departure and is discarded only on confirmation @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    const path = `/${app.groupPath}/${app.slug}`
    await page.goto(`${path}?as=user`)
    const composer = page.getByRole('textbox', { name: 'コメントの本文' })
    const exit = page.getByRole('button', { name: 'もとに戻る' })
    await composer.fill('未送信のテスト')
    await exit.click()
    await expect(page.getByText(/入力中のコメントは送信されていません/)).toBeVisible()
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(composer).toHaveValue('未送信のテスト')
    await exit.click()
    await page.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page).not.toHaveURL(/as=user/)
    await page.getByRole('link', { name: /利用者にはこう見えます/ }).click()
    await expect(composer).toHaveValue('')
    await composer.fill('  　')
    await exit.click()
    await expect(page).not.toHaveURL(/as=user/)
  })

  test('finds seeded apps by search, ownership, company, and group, tells 作りかけ from 問題あり, and follows stable links @mock @story', async ({ page, mock }) => {
    // An abandoned draft (25 minutes idle): it reads 作りかけ, not 問題あり, and never feeds the problem badge.
    await mock.console('app-draft', {})
    const draftName = '備品予約'
    const nav = page.getByRole('navigation', { name: 'メインメニュー' })
    const main = page.getByRole('main')

    // Home: every usable app as a card under 「使えるアプリ」, narrowed by membership chips (the draft is not usable yet).
    const details = (name: string) => `${name}をくわしく見る`
    await page.goto('/')
    await expect(main.getByRole('heading', { name: /^使えるアプリ/, level: 2 })).toBeVisible()
    const usable = main.getByRole('list', { name: '使えるアプリ', exact: true })
    await expect(usable.getByRole('listitem')).toHaveCount(6)
    for (const name of [seed.apps.mitsumori.name, seed.apps.nippo.name, seed.apps.keihi.name, '引っ越し見積', seed.apps.kintai.name, '会議室予約']) {
      await expect(usable.getByRole('link', { name: details(name), exact: true })).toBeVisible()
    }
    await expect(usable.getByRole('listitem').filter({ hasText: draftName })).toHaveCount(0)
    const chips = main.getByRole('group', { name: '使えるアプリの絞り込み', exact: true })
    await chips.getByRole('button', { name: seed.groups.teamA.name, exact: true }).click()
    await expect(chips.getByRole('button', { name: seed.groups.teamA.name, exact: true })).toHaveAttribute('aria-pressed', 'true')
    const teamCards = main.getByRole('list', { name: `使えるアプリ: ${seed.groups.teamA.name}`, exact: true })
    await expect(teamCards.getByRole('listitem')).toHaveCount(3)
    for (const app of [seed.apps.mitsumori, seed.apps.nippo, seed.apps.keihi]) {
      await expect(teamCards.getByRole('link', { name: details(app.name), exact: true })).toBeVisible()
    }
    await chips.getByRole('button', { name: 'すべて', exact: true }).click()
    await expect(usable.getByRole('listitem')).toHaveCount(6)

    await page.getByRole('searchbox', { name: 'アプリを探す', exact: true }).fill('見積')
    await page.getByRole('button', { name: '探す', exact: true }).click()
    await expect(page).toHaveURL((url) => url.pathname === '/' && url.searchParams.get('q') === '見積')
    const results = main.getByRole('list', { name: '「見積」の検索結果', exact: true })
    await expect(results.getByRole('listitem')).toHaveCount(2)
    await expect(results.getByRole('link', { name: details('見積作成'), exact: true })).toBeVisible()
    await expect(results.getByRole('link', { name: details('引っ越し見積'), exact: true })).toBeVisible()
    await expect(results.getByRole('link', { name: details('経費精算'), exact: true })).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('searchbox', { name: 'アプリを探す', exact: true })).toHaveValue('見積')
    await expect(results.getByRole('listitem')).toHaveCount(2)

    // 自分のアプリ lists apps that exist; the half-made wizard app is under 作りかけ.
    await nav.getByRole('link', { name: '自分のアプリ', exact: true }).click()
    await expect(page).toHaveURL('/mine')
    const mine = page.getByRole('table', { name: '自分のアプリ', exact: true })
    await expect(mine.getByRole('row')).toHaveCount(3)
    await expect(mine.getByRole('row').filter({ hasText: seed.apps.mitsumori.name })).toContainText(seed.me.name)
    await expect(mine.getByRole('row').filter({ hasText: seed.apps.keihi.name })).toContainText(seed.me.name)
    await expect(mine.getByRole('link', { name: /^日報/ })).toHaveCount(0)
    await expect(mine.getByRole('row').filter({ hasText: draftName })).toHaveCount(0)
    await nav.getByRole('link', { name: /^作りかけ（1 件）$/ }).click()
    await expect(page).toHaveURL('/-/drafts')
    await expect(main.getByRole('heading', { name: '作りかけ', exact: true, level: 1 })).toBeVisible()
    const drafts = main.getByRole('list', { name: '作りかけ', exact: true })
    const draftRow = drafts.getByRole('listitem').filter({ hasText: draftName })
    await expect(draftRow).toContainText('作りかけ')
    await expect(draftRow).not.toContainText('問題あり')
    await expect(draftRow.getByRole('link', { name: '続きから作る', exact: true })).toHaveAttribute('href', /^\/new\?resume=/)
    await nav.getByRole('link', { name: '問題ありのアプリが 1 件あります', exact: true }).click()
    await expect(page).toHaveURL('/mine?status=problem')
    await expect(mine.getByRole('row')).toHaveCount(2)
    await expect(mine.getByRole('row').filter({ hasText: seed.apps.keihi.name })).toContainText('問題あり')
    await expect(mine.getByRole('link', { name: /^見積作成/ })).toHaveCount(0)
    await page.reload()
    await expect(mine.getByRole('row')).toHaveCount(2)
    await expect(mine.getByRole('link', { name: /^経費精算/ })).toBeVisible()

    // 「削除」 drops the draft after a light confirmation (no name typing) and stays on the list.
    await page.goto('/-/drafts')
    await draftRow.getByRole('button', { name: `「${draftName}」を削除する`, exact: true }).click()
    const discard = page.getByRole('dialog', { name: `「${draftName}」を削除しますか？`, exact: true })
    await expect(discard).toContainText('作りかけのアプリを一覧から消します。元に戻せません。')
    await expect(discard.getByRole('textbox')).toHaveCount(0)
    await discard.getByRole('button', { name: '削除する', exact: true }).click()
    await expect(discard).toHaveCount(0)
    await expect(page).toHaveURL('/-/drafts')
    await expect(main.getByText('作りかけのアプリはありません', { exact: true })).toBeVisible()
    await expect(nav.getByRole('link', { name: '作りかけ', exact: true })).toBeVisible()
    await expect(nav.getByRole('link', { name: '問題ありのアプリが 1 件あります', exact: true })).toBeVisible()

    await nav.getByRole('link', { name: 'ディレクトリ', exact: true }).click()
    await expect(page).toHaveURL('/company')
    await expect(main.getByRole('heading', { name: 'ディレクトリ', exact: true, level: 1 })).toBeVisible()
    const soumu = main.getByRole('listitem').filter({ has: page.getByRole('heading', { level: 2, name: seed.groups.soumu.name, exact: true }) })
    await expect(soumu).toContainText('アプリ 2')
    await expect(soumu.getByRole('link', { name: /^勤怠申請/ })).toBeVisible()
    await expect(soumu.getByRole('link', { name: /^会議室予約/ })).toBeVisible()

    // Directory → group → app → back to the group.
    await soumu.getByRole('link', { name: seed.groups.soumu.name, exact: true }).click()
    await expect(page).toHaveURL(`/${seed.groups.soumu.path}`)
    await expect(main.getByRole('heading', { name: seed.groups.soumu.name, exact: true, level: 1 })).toBeVisible()
    await main.getByRole('link', { name: seed.apps.kintai.name, exact: true }).click()
    await expect(page).toHaveURL(`/${seed.apps.kintai.groupPath}/${seed.apps.kintai.slug}`)
    await expect(main.getByRole('heading', { name: seed.apps.kintai.name, exact: true, level: 1 })).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(`/${seed.groups.soumu.path}`)
    await expect(main.getByRole('heading', { name: seed.groups.soumu.name, exact: true, level: 1 })).toBeVisible()

    // Arriving at a group page reveals its ancestors even after manual collapse.
    await nav.getByRole('button', { name: `${seed.groups.salesEast.name} を閉じる`, exact: true }).click()
    await nav.getByRole('button', { name: `${seed.groups.sales.name} を閉じる`, exact: true }).click()
    await expect(nav.getByRole('link', { name: seed.groups.teamA.name, exact: true })).not.toBeVisible()
    // The maker's home link carries the inbox count in its name (「ホーム（あなたの対応待ち N 件）」).
    await nav.getByRole('link', { name: /^ホーム/ }).click()
    await expect(page).toHaveURL('/')
    await main.getByRole('list', { name: '使えるアプリ', exact: true }).getByRole('link', { name: details(seed.apps.mitsumori.name), exact: true }).click()
    await expect(main.getByRole('heading', { name: seed.apps.mitsumori.name, exact: true, level: 1 })).toBeVisible()
    await main.getByRole('link', { name: `${seed.groups.teamA.name} のアプリ`, exact: true }).click()
    await expect(page).toHaveURL(`/${seed.groups.teamA.path}`)
    await expect(main.getByRole('heading', { name: seed.groups.teamA.name, exact: true, level: 1 })).toBeVisible()
    await page.getByRole('navigation', { name: 'グループのページ', exact: true }).getByRole('link', { name: 'アプリ', exact: true }).click()
    await expect(page).toHaveURL(`/${seed.groups.teamA.path}/-/apps`)
    const team = page.getByRole('table', { name: seed.groups.teamA.name, exact: true })
    await expect(team.getByRole('row')).toHaveCount(4)
    for (const app of [seed.apps.mitsumori, seed.apps.nippo, seed.apps.keihi]) {
      await expect(team.getByRole('link', { name: new RegExp(`^${app.name}`) })).toBeVisible()
    }
    await expect(nav.getByRole('button', { name: `${seed.groups.sales.name} を閉じる`, exact: true })).toHaveAttribute('aria-expanded', 'true')
    await expect(nav.getByRole('button', { name: `${seed.groups.salesEast.name} を閉じる`, exact: true })).toHaveAttribute('aria-expanded', 'true')
    await expect(nav.getByRole('link', { name: seed.groups.teamA.name, exact: true })).toHaveAttribute('href', `/${seed.groups.teamA.path}`)
    await expect(nav.getByRole('link', { name: seed.groups.teamA.name, exact: true })).toBeVisible()

    await page.goto(`/-/apps/${seed.apps.mitsumori.id}`)
    await expect(page).toHaveURL(`/${seed.apps.mitsumori.groupPath}/${seed.apps.mitsumori.slug}`)
    await expect(main.getByRole('heading', { name: seed.apps.mitsumori.name, exact: true, level: 1 })).toBeVisible()
    await page.goto('/sales/tokyo')
    await expect(page).toHaveURL(`/${seed.groups.salesEast.path}`)
    await expect(main.getByRole('heading', { name: seed.groups.salesEast.name, exact: true, level: 1 })).toBeVisible()
    await expect(main.getByRole('link', { name: seed.apps.mitsumori.name, exact: true })).toBeVisible()
  })
})
