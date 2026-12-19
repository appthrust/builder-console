import { test, expect, seed, captureWrite } from '../support/fixtures'

test('proposal scope follows the saved audience without reviving another save notice @mock @story', async ({ page, request, mock }) => {
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}/-/settings#contribution`)
  const section = page.getByRole('region', { name: '提案の受け付け' })
  const toggle = section.getByRole('switch', { name: '改善提案を受け付ける', exact: true })
  await expect(toggle).toHaveAccessibleDescription(/営業1課 と上位グループ/)
  await toggle.click()
  await section.getByRole('button', { name: '保存', exact: true }).click()
  const success = section.getByText('保存しました。', { exact: true })
  await expect(success).toBeVisible()
  for (const scope of ['group', 'off']) {
    const response = await request.patch(`/api/console/apps/${app.id}`, { data: { contribution: { scope } } })
    expect(response.ok()).toBe(true)
    await expect(toggle).toHaveAttribute('aria-checked', String(scope === 'group'), { timeout: 10_000 })
    await expect(success).toHaveCount(0)
  }
  await mock.console('caller', { personId: 'p-tanaka' })
  const company = seed.apps.kintai
  await page.goto(`/${company.groupPath}/${company.slug}/-/settings#contribution`)
  await expect(toggle).toHaveAccessibleDescription(/このアプリを使える人のうち、アプリを作れる人/)
  await toggle.click()
  await toggle.click()
  await expect(section.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await expect(toggle).toHaveAccessibleDescription(/このアプリを使える人のうち、アプリを作れる人/)
})

test('equivalent edits do not conflict or send redundant settings @mock @story', async ({ page, request }) => {
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
  const general = page.getByRole('region', { name: '名前と説明', exact: true })
  const tags = general.getByLabel(/^タグ/)
  const description = general.getByLabel('説明', { exact: true })
  const save = general.getByRole('button', { name: '保存', exact: true })
  await general.getByLabel(/^アプリの名前/).fill(`　${app.name} `)
  await description.fill(` ${await description.inputValue()}　`)
  await tags.fill('営業、書類，営業')
  await expect(save).toBeDisabled()
  await tags.fill('営業、企画，営業')
  await expect(save).toBeEnabled()
  expect((await request.patch(path, { data: { tags: ['営業', '企画'] } })).ok()).toBe(true)
  await expect(save).toBeDisabled({ timeout: 10_000 })
  await expect(general.getByText(/同じ項目が別の画面で更新/)).toHaveCount(0)
  await expect(tags).toHaveValue('営業、企画，営業')
  await description.fill('新しい説明')
  const write = await captureWrite(page, 'PATCH', path, () => save.click())
  expect(write.body).toEqual({ description: '新しい説明' })
  await expect(general.getByRole('status')).toHaveText('保存しました。')
  await page.getByRole('link', { name: 'つかいかた', exact: true }).click()
  await page.getByRole('button', { name: '編集', exact: true }).click()
  const capabilities = page.getByRole('textbox', { name: 'できること' })
  await capabilities.fill(`　${await capabilities.inputValue()}\n\n`)
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'キャンセル', exact: true }).click()
  await expect(page.getByRole('button', { name: '編集', exact: true })).toBeVisible()
})

test('guide edits preserve independent changes and block conflicting drafts @mock @story', async ({ page, request }) => {
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  await page.goto(`/${app.groupPath}/${app.slug}/-/guide`)
  const edit = page.getByRole('button', { name: '編集', exact: true })
  const guide = page.getByRole('textbox', { name: 'つかいかた', exact: true })
  const save = page.getByRole('button', { name: '保存', exact: true })
  await edit.click()
  await guide.fill('本文の変更')
  expect((await request.patch(path, { data: { capabilities: ['別の担当者の変更'] } })).ok()).toBe(true)
  const capabilities = page.getByRole('textbox', { name: 'できること' })
  await expect(capabilities).toHaveValue('別の担当者の変更', { timeout: 10_000 })
  await expect(guide).toHaveValue('本文の変更')
  const write = await captureWrite(page, 'PATCH', path, () => save.click())
  expect(write.body).toEqual({ guide: '本文の変更' })
  await expect(page.getByText('別の担当者の変更', { exact: true })).toBeVisible()
  await edit.click()
  await guide.fill('未保存の本文')
  await capabilities.fill('手元の機能')
  expect((await request.patch(path, { data: { guide: '別の担当者の本文' } })).ok()).toBe(true)
  const reload = page.getByRole('button', { name: '競合した項目に最新の値を使う' })
  await expect(reload).toBeVisible({ timeout: 10_000 })
  await expect(guide).toHaveValue('未保存の本文')
  await expect(save).toBeDisabled()
  await reload.click()
  await expect(guide).toHaveValue('別の担当者の本文')
  await expect(capabilities).toHaveValue('手元の機能')
  const second = await captureWrite(page, 'PATCH', path, () => save.click())
  expect(second.body).toEqual({ capabilities: ['手元の機能'] })
  await expect(edit).toBeVisible()
  await expect(page.getByText('手元の機能', { exact: true })).toBeVisible()
  await expect(page.getByText('別の担当者の本文', { exact: true })).toBeVisible()
})

test('general settings keep independent drafts when another editor changes the app @mock @story', async ({ page, request }) => {
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
  const general = page.getByRole('region', { name: '名前と説明', exact: true })
  const name = general.getByLabel(/^アプリの名前/)
  const description = general.getByLabel('説明', { exact: true })
  const tags = general.getByLabel(/^タグ/)
  const save = general.getByRole('button', { name: '保存', exact: true })
  await description.fill('説明の下書き')
  expect((await request.patch(path, { data: { displayName: '改名後' } })).ok()).toBe(true)
  await expect(name).toHaveValue('改名後', { timeout: 10_000 })
  await expect(description).toHaveValue('説明の下書き')
  const first = await captureWrite(page, 'PATCH', path, () => save.click())
  expect(first.body).toEqual({ description: '説明の下書き' })
  await expect(save).toBeDisabled()
  await tags.fill('新規、営業')
  await description.fill('別の説明')
  expect((await request.patch(path, { data: { description: '先に保存した説明' } })).ok()).toBe(true)
  const reload = general.getByRole('button', { name: '競合した項目に最新の値を使う' })
  await expect(reload).toBeVisible({ timeout: 10_000 })
  await expect(save).toBeDisabled()
  await expect(description).toHaveValue('別の説明')
  await reload.click()
  await expect(description).toHaveValue('先に保存した説明')
  await expect(tags).toHaveValue('新規、営業')
  const second = await captureWrite(page, 'PATCH', path, () => save.click())
  expect(second.body).toEqual({ tags: ['新規', '営業'] })
  await expect(general.getByRole('status')).toHaveText('保存しました。')
  await page.reload()
  await expect(name).toHaveValue('改名後')
  await expect(description).toHaveValue('先に保存した説明')
  await expect(tags).toHaveValue('新規, 営業')
})

function expectVariables(body: unknown, featureValue?: string) {
  if (!body || typeof body !== 'object' || !('variables' in body) || !Array.isArray(body.variables)) {
    throw new Error('Environment write must contain a variables array')
  }
  expect(body).toEqual({
    variables: [
      { key: 'APP_TITLE', value: seed.apps.mitsumori.slug, sensitive: false },
      ...(featureValue === undefined ? [] : [{ key: 'FEATURE_FLAG', value: featureValue, sensitive: false }]),
    ],
  })
}

test.describe('App settings update @app', () => {
  test('Back with the mobile menu open lets the user cancel directly into the edited field @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 })
    const app = seed.apps.mitsumori
    const path = `/${app.groupPath}/${app.slug}`
    await page.goto(path)
    await page.getByRole('link', { name: '設定', exact: true }).click()
    const description = page.getByRole('textbox', { name: '説明', exact: true })
    const original = await description.inputValue()
    await description.fill('入力を続けるテスト')
    const back = async () => {
      await page.getByRole('button', { name: 'メニューを開く' }).click()
      await expect(page.getByRole('dialog', { name: 'メインメニュー' })).toBeVisible()
      await page.goBack()
      await expect(page.getByRole('dialog', { name: '保存せずに移動しますか？' })).toBeVisible()
    }
    await back()
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(page).toHaveURL(`${path}/-/settings`)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(description).toBeFocused()
    await expect(description).toHaveValue('入力を続けるテスト')
    await back()
    await page.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page).toHaveURL(path)
    await page.goForward()
    await expect(description).toHaveValue(original)
  })

  test('removing and restoring a setting rechecks a duplicate name without retyping @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const env = page.getByRole('region', { name: '設定値', exact: true })
    const key = env.getByLabel('名前', { exact: true })
    const add = env.getByRole('button', { name: '追加', exact: true })
    const duplicate = env.getByText('同じ名前の設定値がすでにあります。')
    await key.fill(' APP_TITLE ')
    await expect(duplicate).toBeVisible()
    await expect(add).toBeDisabled()
    await env.getByRole('button', { name: 'APP_TITLE を削除' }).click()
    await expect(duplicate).toBeHidden()
    await expect(add).toBeEnabled()
    await env.getByRole('button', { name: 'APP_TITLE の変更を戻す' }).click()
    await expect(duplicate).toBeVisible()
    await expect(add).toBeDisabled()
    await env.getByRole('button', { name: '変更を取り消す' }).click()
    await expect(key).toBeEmpty()
    await expect(duplicate).toBeHidden()
  })

  test('editing or removing another setting never loses the current value @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const env = page.getByRole('region', { name: '設定値', exact: true })
    const add = async (key: string, value: string) => {
      await env.getByLabel('名前', { exact: true }).fill(key)
      await env.getByLabel('値', { exact: true }).fill(value)
      await env.getByRole('button', { name: '追加', exact: true }).click()
    }
    const save = env.getByRole('button', { name: '保存', exact: true })
    await env.getByRole('button', { name: 'APP_TITLE を削除' }).click()
    await add('APP_TITLE', app.slug)
    await expect(save).toBeDisabled()
    await add('TEMP_FLAG', 'on')
    await env.getByRole('button', { name: 'APP_TITLE の値を変える' }).click()
    const title = env.getByRole('textbox', { name: 'APP_TITLE の新しい値', exact: true })
    await title.fill('見積の新版')
    await env.getByRole('button', { name: 'TEMP_FLAG を削除' }).click()
    await expect(title).toHaveValue('見積の新版')
    await add('OTHER_FLAG', 'on')
    await env.getByRole('button', { name: 'OTHER_FLAG の値を変える' }).click()
    await env.getByRole('textbox', { name: 'OTHER_FLAG の新しい値', exact: true }).fill('off')
    await expect(env).toContainText('保存していない変更が 2 件あります。')
    await save.click()
    await expect(env.getByRole('status')).toHaveText('保存しました。')
    await page.reload()
    await expect(env.getByRole('cell', { name: '見積の新版', exact: true })).toBeVisible()
    await expect(env.getByRole('cell', { name: 'off', exact: true })).toBeVisible()
    await expect(env).not.toContainText('TEMP_FLAG')
    await env.getByRole('button', { name: 'APP_TITLE の値を変える' }).click()
    await title.fill('取り消す値')
    await title.press('Enter')
    await env.getByRole('button', { name: 'APP_TITLE の値を変える' }).click()
    await title.fill('見積の新版')
    await expect(save).toBeDisabled()
    await expect(env).not.toContainText('保存していない変更')
  })

  test('manual undo removes only restored sections from the leave prompt @mock @story', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-sato', role: 'Editor' })
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const general = page.getByRole('region', { name: '名前と説明' })
    const description = general.getByLabel('説明', { exact: true })
    const original = await description.inputValue()
    const tags = general.getByLabel(/^タグ/)
    const initialTags = await tags.inputValue()
    await description.fill('変更')
    await tags.fill('別のタグ')
    await description.fill(original)
    const save = general.getByRole('button', { name: '保存', exact: true })
    await expect(save).toBeEnabled()
    await tags.fill(initialTags)
    await expect(save).toBeDisabled()
    const group = page.getByRole('combobox', { name: '所属グループ' })
    for (const name of ['営業2課', '営業1課']) {
      await group.click()
      await page.getByRole('option', { name, exact: true }).click()
    }
    await expect(page.getByRole('button', { name: 'グループを移す' })).toBeDisabled()
    const key = page.getByRole('textbox', { name: '名前', exact: true })
    await key.fill('DRAFT_KEY')
    const guide = page.getByRole('link', { name: 'つかいかた', exact: true })
    await guide.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('「設定値」')
    await expect(dialog).not.toContainText('「名前と説明」')
    await expect(dialog).not.toContainText('「所属グループと担当者」')
    await dialog.getByRole('button', { name: '入力を続ける' }).click()
    await key.clear()
    await guide.click()
    await page.getByRole('button', { name: '編集', exact: true }).click()
    const capabilities = page.getByRole('textbox', { name: 'できること' })
    const initial = await capabilities.inputValue()
    await capabilities.fill('一時変更')
    await capabilities.fill(initial)
    await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(page.getByRole('button', { name: '編集', exact: true })).toBeVisible()
  })

  test('one leave prompt names every unsaved section and drops only the saved section @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const general = page.getByRole('region', { name: '名前と説明', exact: true })
    const description = general.getByRole('textbox', { name: '説明', exact: true })
    const contribution = page.getByRole('region', { name: '提案の受け付け' }).getByRole('switch')
    const key = page.getByRole('textbox', { name: '名前', exact: true })
    const leave = page.getByRole('link', { name: '概要', exact: true })
    const dialog = page.getByRole('dialog')
    await description.fill('保存する説明')
    await contribution.click()
    await key.fill('UNSAVED_FLAG')
    await leave.click()
    await expect(dialog).toContainText('「名前と説明」')
    await expect(dialog).toContainText('「提案の受け付け」')
    await expect(dialog).toContainText('「設定値」')
    await dialog.getByRole('button', { name: '入力を続ける' }).click()
    await expect(key).toHaveValue('UNSAVED_FLAG')
    await general.getByRole('button', { name: '保存', exact: true }).click()
    await expect(general).toContainText('保存しました')
    await leave.click()
    await expect(dialog).toContainText('「提案の受け付け」')
    await expect(dialog).toContainText('「設定値」')
    await expect(dialog).not.toContainText('「名前と説明」')
    await dialog.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page).toHaveURL(`/${app.groupPath}/${app.slug}`)
    await page.goBack()
    await expect(description).toHaveValue('保存する説明')
    await expect(contribution).toBeChecked()
    await expect(key).toHaveValue('')
  })

  test('cancelling mobile navigation returns straight to the unsaved description @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 })
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const description = page.getByRole('textbox', { name: '説明', exact: true })
    const original = await description.inputValue()
    await description.fill('編集中の説明')
    const menu = page.getByRole('button', { name: 'メニューを開く' })
    const leave = async () => {
      await menu.click()
      await page.getByRole('dialog', { name: 'メインメニュー' }).getByRole('link', { name: '自分のアプリ', exact: true }).click()
      await expect(page.getByRole('dialog')).toContainText('「名前と説明」に入力した内容')
    }
    await leave()
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(description).toHaveValue('編集中の説明')
    await expect(description).toBeFocused()
    await leave()
    await page.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page).toHaveURL('/mine')
    await page.goBack()
    await expect(description).toHaveValue(original)
  })

  test('Back from account settings restores saved app details after discarding edits @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const description = page.getByRole('textbox', { name: '説明', exact: true })
    const saved = await description.inputValue()
    await description.fill('保存しない説明')
    await page.getByRole('button', { name: 'ユーザーメニュー' }).click()
    await page.getByRole('menuitem', { name: 'アカウントの設定' }).click()
    await page.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page.getByRole('heading', { name: 'アカウントの設定' })).toBeVisible()
    await page.goBack()
    await expect(description).toHaveValue(saved)
  })

  test('keeps joined emoji intact and normalizes edited Japanese tags @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    const general = page.getByRole('region', { name: '名前と説明', exact: true })
    const icon = general.getByLabel(/^アイコン/)
    const tags = general.getByLabel(/^タグ/)
    const save = general.getByRole('button', { name: '保存', exact: true })
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'
    await icon.fill(`${family}A`)
    await expect(icon).toHaveValue(`${family}A`)
    await expect(general.getByText(/アイコンは1文字/)).toBeVisible()
    await expect(save).toBeDisabled()
    await icon.fill(family)
    await tags.fill('見積、 営業，提案, 見積, ,営業')
    await captureWrite(page, 'PATCH', `/api/console/apps/${app.id}`, () => save.click())
    await expect(general.getByRole('status')).toHaveText('保存しました。')
    await page.reload()
    await expect(icon).toHaveValue(family)
    await expect(tags).toHaveValue('見積, 営業, 提案')
    await icon.fill('')
    await expect(save).toBeEnabled()
  })

  test('updates app details, sharing, environment values, and group with persisted readback @mock @story', async ({ page, mock }) => {
    // Several saves with readback, a group move and two reloads: about 13 s locally, 28–30 s on
    // GitHub runners (27.9 s and 29.5 s passing, 31.6 s timed out on run 43359019553).
    test.setTimeout(60_000)
    const app = seed.apps.mitsumori
    const appPath = `/${app.groupPath}/${app.slug}`
    const settingsPath = `${appPath}/-/settings`
    const consolePath = `/api/console/apps/${app.id}`
    const envPath = `/api/v1/projects/${seed.projectId}/applications/${app.slug}/branches/production/components/${app.slug}-web/env-vars`
    const name = '見積作成 v2'
    const description = '営業の見積書を作成し、承認後に PDF で共有します。'
    const tag = '見積'

    await page.goto(settingsPath)
    await expect(page.getByRole('heading', { level: 1, name: app.name, exact: true })).toBeVisible()

    await test.step('Save the name, description, and additional tag', async () => {
      const general = page.getByRole('region', { name: '名前と説明', exact: true })
      await general.getByLabel(/^アプリの名前/).fill(name)
      await general.getByLabel('説明', { exact: true }).fill(description)
      await general.getByLabel('タグ（カンマ区切り）', { exact: true }).fill(`営業, 書類, ${tag}`)
      const { body } = await captureWrite(page, 'PATCH', consolePath, () => general.getByRole('button', { name: '保存', exact: true }).click())
      if (!body || typeof body !== 'object' || !('displayName' in body) || typeof body.displayName !== 'string') {
        throw new Error('General settings write must contain displayName')
      }
      expect(body).toEqual({ displayName: name, description, tags: ['営業', '書類', tag] })
      await expect(general.getByRole('status')).toHaveText('保存しました。')
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible()

      await page.reload()
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible()
      await expect(general.getByLabel('説明', { exact: true })).toHaveValue(description)
      await expect(general.getByLabel('タグ（カンマ区切り）', { exact: true })).toHaveValue(`営業, 書類, ${tag}`)
      await page.goto(appPath)
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible()
      await expect(page.getByText(description, { exact: true })).toBeVisible()
      await expect(page.getByText(tag, { exact: true })).toBeVisible()
      await page.goto(settingsPath)
    })

    await test.step('Confirm and save company-wide sharing', async () => {
      const sharing = page.getByRole('region', { name: '公開範囲', exact: true })
      await sharing.getByRole('button', { name: '共有', exact: true }).click()
      const shareDialog = page.getByRole('dialog', { name: '共有', exact: true })
      await shareDialog.getByRole('radio', { name: '全社 会社の全員が開けます。', exact: true }).click()
      await shareDialog.getByRole('button', { name: '保存', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '公開範囲を広げますか？', exact: true })
      // Settings previews sharing in this confirmation and the app header; share-preview belongs to the create wizard.
      await expect(dialog).toContainText('変更後は「全社に公開」になります。')
      await dialog.getByLabel(`確認のため「${name}」と入力してください。`, { exact: true }).fill(name)
      const { body } = await captureWrite(page, 'PATCH', consolePath, () => dialog.getByRole('button', { name: '広げて保存する', exact: true }).click())
      if (!body || typeof body !== 'object' || !('share' in body) || !body.share || typeof body.share !== 'object' || !('scope' in body.share)) {
        throw new Error('Sharing write must contain share.scope')
      }
      expect(body.share.scope).toBe('company')
      expect(body).toEqual({ share: { scope: 'company', groupIds: [], extraPersonIds: [] } })
      await expect(dialog).not.toBeVisible()
      await expect(page.getByTestId('share-access-status')).toHaveText('社員のみ', { timeout: 12_000 })
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('app-meta')).toContainText('社員のみ')

      await page.reload()
      await expect(page.getByTestId('settings-access-status')).toHaveText('社員のみ')
      await expect(page.getByTestId('app-meta')).toContainText('社員のみ')
    })

    await test.step('Stage an add, edit, and removal of an environment value, saving each with 保存 while retaining existing values', async () => {
      const env = page.getByRole('region', { name: '設定値', exact: true })
      const adding = env.getByRole('form', { name: '追加する設定値', exact: true })
      const table = page.getByTestId('env-table')
      const feature = table.getByRole('row').filter({ hasText: 'FEATURE_FLAG' })
      const save = env.getByRole('button', { name: '保存', exact: true })
      const envWrites: string[] = []
      page.on('request', (request) => {
        if (request.method() === 'PUT' && new URL(request.url()).pathname === envPath) envWrites.push(request.url())
      })
      await expect(table.getByRole('row').filter({ hasText: 'APP_TITLE' })).toContainText(app.slug)
      await expect(save).toBeDisabled()

      // 追加 only stages the value: marked in the table, nothing written until 保存.
      await adding.getByLabel('名前', { exact: true }).fill('FEATURE_FLAG')
      await adding.getByLabel('値', { exact: true }).fill('on')
      await adding.getByRole('button', { name: '追加', exact: true }).click()
      await expect(feature.getByRole('cell', { name: 'on', exact: true })).toBeVisible()
      await expect(feature).toContainText('追加')
      await expect(adding.getByLabel('名前', { exact: true })).toBeEmpty()
      await expect(env).toContainText('保存していない変更が 1 件あります。')
      expect(envWrites).toHaveLength(0)
      const added = await captureWrite(page, 'PUT', envPath, () => save.click())
      expectVariables(added.body, 'on')
      await expect(env.getByRole('status')).toHaveText('保存しました。')
      await expect(feature).not.toContainText('追加')
      await page.reload()
      await expect(feature.getByRole('cell', { name: 'on', exact: true })).toBeVisible()

      await feature.getByRole('button', { name: 'FEATURE_FLAG の値を変える', exact: true }).click()
      await feature.getByLabel('FEATURE_FLAG の新しい値', { exact: true }).fill('off')
      await feature.getByRole('button', { name: '変更する', exact: true }).click()
      await expect(feature.getByRole('cell', { name: 'off', exact: true })).toBeVisible()
      await expect(feature).toContainText('変更')
      expect(envWrites).toHaveLength(1)
      const edited = await captureWrite(page, 'PUT', envPath, () => save.click())
      expectVariables(edited.body, 'off')
      await expect(env.getByRole('status')).toHaveText('保存しました。')
      await page.reload()
      await expect(feature.getByRole('cell', { name: 'off', exact: true })).toBeVisible()

      // 変更を取り消す discards what is staged without writing.
      await feature.getByRole('button', { name: 'FEATURE_FLAG を削除', exact: true }).click()
      await expect(feature).toContainText('削除')
      await env.getByRole('button', { name: '変更を取り消す', exact: true }).click()
      await expect(feature.getByRole('button', { name: 'FEATURE_FLAG を削除', exact: true })).toBeVisible()
      await expect(save).toBeDisabled()
      expect(envWrites).toHaveLength(2)

      await feature.getByRole('button', { name: 'FEATURE_FLAG を削除', exact: true }).click()
      const removed = await captureWrite(page, 'PUT', envPath, () => save.click())
      expectVariables(removed.body)
      await expect(feature).toHaveCount(0)
      expect(envWrites).toHaveLength(3)
      await page.reload()
      await expect(table.getByRole('row').filter({ hasText: 'APP_TITLE' })).toContainText(app.slug)
      await expect(feature).toHaveCount(0)
    })

    await test.step('Move the app to another group and follow its new URL', async () => {
      const target = seed.groups.planning
      const placement = page.getByRole('region', { name: '所属グループと担当者', exact: true })
      const department = placement.getByRole('combobox', { name: '所属グループ', exact: true })
      // The owner isn't a member of Planning, even as a Console admin.
      await department.click()
      await expect(page.getByRole('option', { name: target.name, exact: true })).toHaveCount(0)
      await page.keyboard.press('Escape')
      // The Sales manager has effective membership in both departments.
      await mock.console('caller', { personId: 'p-sato', role: 'Editor' })
      await page.reload()
      await department.click()
      await page.getByRole('option', { name: target.name, exact: true }).click()
      const { body } = await captureWrite(page, 'PATCH', consolePath, () => placement.getByRole('button', { name: 'グループを移す', exact: true }).click())
      if (!body || typeof body !== 'object' || !('groupId' in body) || typeof body.groupId !== 'string') {
        throw new Error('Placement write must contain groupId')
      }
      expect(body).toEqual({ groupId: target.id })
      await expect(page).toHaveURL(`/${target.path}/${app.slug}/-/settings`)
      await expect(placement.getByRole('combobox', { name: '所属グループ', exact: true })).toHaveText(target.name)
      await page.reload()
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible()
      await expect(placement.getByRole('combobox', { name: '所属グループ', exact: true })).toHaveText(target.name)
      await page.goto(`/${target.path}/${app.slug}`)
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible()
      await expect(page.getByTestId('app-meta').getByRole('link', { name: target.name, exact: true })).toHaveAttribute('href', `/${target.path}`)
      await expect(page.getByTestId('app-meta')).toContainText('社員のみ')
    })
  })
})
