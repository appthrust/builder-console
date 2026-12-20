import { captureWrite, expect, seed, test, withExpectedFailures } from '../support/fixtures'

const accessWrite = '/api/v1/projects/{projectId}/publishes/{publishId}/access'

test('settings share anchor does not inherit the viewer introduction scroll position @mock @story', async ({ page, mock }) => {
  const app = seed.apps.mitsumori
  await page.setViewportSize({ width: 320, height: 640 })
  await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
  await page.goto(`/${app.groupPath}/${app.slug}/-/settings#share`)
  await expect(page.getByRole('link', { name: '使いたい', exact: true })).toBeVisible()
  const share = page.locator('#share').getByRole('button', { name: '共有' })
  await expect(share).toHaveCount(0)
  await page.getByRole('heading', { name: '担当者に伝える' }).scrollIntoViewIfNeeded()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
  await mock.console('caller', { personId: 'p-yamada', role: 'Admin' })
  await page.reload()
  await expect(share).toBeInViewport({ ratio: 1 })
  await page.reload()
  await expect(share).toBeInViewport({ ratio: 1 })
})

test('closing sharing after a resize returns to the visible settings button @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
  const trigger = page.locator('#share').getByRole('button', { name: '共有' })
  const group = page.getByRole('checkbox', { name: '営業2課' })
  for (const edit of [true, false]) {
    await page.setViewportSize({ width: 1280, height: 860 })
    await trigger.click()
    await expect(group).not.toBeChecked()
    if (edit) await group.click()
    await page.setViewportSize({ width: 320, height: 640 })
    await page.keyboard.press('Escape')
    if (edit) await page.getByRole('button', { name: '保存せずに閉じる', exact: true }).click()
    await expect(trigger).toBeFocused()
    await expect(trigger).toBeInViewport({ ratio: 1 })
  }
})

test('Back between app tabs discards sharing edits only after confirmation @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  const path = `/${app.groupPath}/${app.slug}`
  await page.goto(path)
  await page.getByRole('link', { name: '設定', exact: true }).click()
  const settingsShare = page.locator('#share').getByRole('button', { name: '共有' })
  await settingsShare.click()
  const group = page.getByRole('checkbox', { name: '営業2課' })
  await group.click()
  await page.goBack()
  await page.getByRole('button', { name: '入力を続ける' }).click()
  await expect(group).toBeChecked()
  await page.goBack()
  await page.getByRole('button', { name: '保存せずに移動' }).click()
  await expect(page).toHaveURL(path)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.goForward()
  await settingsShare.click()
  await expect(group).not.toBeChecked()
  await page.goBack()
  await expect(page).toHaveURL(path)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  await page.goForward()
  await expect(settingsShare).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('browser Back protects a changed sharing group and leaves once on discard @mock @story', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('link', { name: '見積作成を管理する' }).click()
  const share = page.getByRole('button', { name: '共有', exact: true })
  await share.click()
  const group = page.getByRole('checkbox', { name: '営業2課' })
  await group.click()
  await page.goBack()
  await expect(page.getByText(/「公開範囲」に入力した内容/)).toBeVisible()
  await page.getByRole('button', { name: '入力を続ける' }).click()
  await expect(group).toBeChecked()
  await page.goBack()
  await page.getByRole('button', { name: '保存せずに移動' }).click()
  await expect(page).toHaveURL('/')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.goForward()
  await share.click()
  await expect(group).not.toBeChecked()
  await page.goBack()
  await expect(page).toHaveURL('/')
})

test('closing a changed scope asks once, keeps the draft on cancel and never writes on discard @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  const writes: string[] = []
  page.on('request', req => {
    if (['PUT', 'PATCH'].includes(req.method())) writes.push(new URL(req.url()).pathname)
  })
  await page.setViewportSize({ width: 375, height: 667 })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  const trigger = page.getByRole('button', { name: '共有', exact: true })
  const share = page.getByRole('dialog', { name: '共有', exact: true })
  const group = share.getByRole('checkbox', { name: '営業2課' })
  await trigger.click()
  await group.click()
  await page.keyboard.press('Escape')
  const discard = page.getByRole('dialog', { name: '保存せずに閉じますか？' })
  await expect(discard).toContainText('「公開範囲」')
  await discard.getByRole('button', { name: '入力を続ける' }).click()
  await expect(group).toBeChecked()
  await group.click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await trigger.click()
  await share.getByRole('radio', { name: /^指定した人のみ / }).click()
  await share.getByRole('button', { name: '閉じる', exact: true }).click()
  await discard.getByRole('button', { name: '保存せずに閉じる' }).click()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await expect(share.getByRole('radio', { name: /^グループ / })).toBeChecked()
  await expect(group).not.toBeChecked()
  expect(writes).toEqual([])
})

test('scope writes platform access before console metadata and observes pending then ready @mock @story', async ({ page, mock, request }, testInfo) => {
  void mock
  const app = seed.apps.mitsumori
  const consolePath = `/api/console/apps/${app.id}`
  const accessPath = `/api/v1/projects/${seed.projectId}/publishes/${app.slug}-web/access`
  const order: string[] = []
  page.on('request', (request) => { const path = new URL(request.url()).pathname; if (request.method() === 'PUT' && path === accessPath) order.push('platform'); if (request.method() === 'PATCH' && path === consolePath) order.push('console') })
  await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
  await expect(page.getByTestId('header-access-status')).toHaveText('公開中（誰でも）')
  await page.getByRole('region', { name: '公開範囲', exact: true }).getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('radio', { name: /^指定した人のみ / }).click()
  const first = await captureWrite(page, 'PUT', accessPath, () => dialog.getByRole('button', { name: '保存', exact: true }).click())
  expect(first.body).toEqual({ mode: 'Authenticated', externalAuthorization: { appInstallation: 'builder-console' } })
  expect(first.request.headers()['idempotency-key']).toBeTruthy()
  await expect(page.getByTestId('share-access-status')).toHaveText('反映中')
  await page.screenshot({ path: testInfo.outputPath('share-pending.png'), fullPage: true })
  await expect(page.getByTestId('share-access-status')).toHaveText('限定（1 人）', { timeout: 12_000 })
  expect(order).toEqual(['platform', 'console'])
  expect((await (await request.get(consolePath)).json()).share.scope).toBe('private')

  await dialog.getByRole('radio', { name: /^全社 / }).click()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '公開範囲を広げますか？', exact: true })
  await confirmation.getByLabel(`確認のため「${app.name}」と入力してください。`, { exact: true }).fill(app.name)
  const second = await captureWrite(page, 'PUT', accessPath, () => confirmation.getByRole('button', { name: '広げて保存する', exact: true }).click())
  expect(second.body).toEqual({ mode: 'Authenticated' })
  await expect(confirmation).not.toBeVisible()
  await expect(page.getByTestId('share-access-status')).toHaveText('社員のみ', { timeout: 12_000 })
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-access-status')).toHaveText('社員のみ')
  await page.screenshot({ path: testInfo.outputPath('share-company.png'), fullPage: true })
})

test('platform 403 changes no console metadata and explains Team Editor @mock @story', async ({ page, mock, request }, testInfo) => {
  await mock.platform('access-forbidden', { forbidden: true })
  const app = seed.apps.mitsumori
  const consolePath = `/api/console/apps/${app.id}`
  const before = await (await request.get(consolePath)).json()
  const writes: string[] = []
  page.on('request', (request) => { if (request.method() === 'PATCH' && new URL(request.url()).pathname === consolePath) writes.push(request.url()) })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('radio', { name: /^指定した人のみ / }).click()
  await withExpectedFailures([{ method: 'PUT', path: accessWrite, status: 403, count: 1, reason: 'the Platform refuses the access write without Team Editor' }], async () => {
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog.getByText('基盤の編集権限（Team Editor）が必要です', { exact: true })).toBeVisible()
  })
  await expect(page.getByTestId('share-access-status')).toHaveText('未適用（基盤の権限が必要）')
  expect(writes).toEqual([])
  expect(await (await request.get(consolePath)).json()).toEqual(before)
  await page.screenshot({ path: testInfo.outputPath('share-forbidden.png'), fullPage: true })
})

for (const scope of ['private', 'group'] as const) {
  test(`rejected ${scope} access stays failed outside the dialog and recovers on successful apply @mock @story`, async ({ page, mock, request }) => {
    void mock
    const app = seed.apps.mitsumori
    const consolePath = `/api/console/apps/${app.id}`
    const accessPath = `/api/v1/projects/${seed.projectId}/publishes/${app.slug}-web/access`
    const before = await (await request.get(consolePath)).json()
    await page.route(`**${accessPath}`, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      expect(route.request().postDataJSON()).toEqual({ mode: 'Authenticated', externalAuthorization: { appInstallation: 'builder-console' } })
      await route.fulfill({ status: 400, json: { error: { code: 'invalid_argument', message: 'invalid publish access request' } } })
    })
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    await page.getByRole('region', { name: '公開範囲', exact: true }).getByRole('button', { name: '共有', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '共有', exact: true })
    await dialog.getByRole('radio', { name: scope === 'private' ? /^指定した人のみ / : /^グループ / }).click()
    const failed = '公開範囲の反映に失敗（現在は誰でもアクセスできます）'
    await withExpectedFailures([{ method: 'PUT', path: accessWrite, status: 400, count: 1, reason: 'the Platform rejects the access request' }], async () => {
      await dialog.getByRole('button', { name: /^(保存|公開範囲を反映する)$/ }).click()
      await expect(page.getByTestId('share-access-status')).toHaveText(failed)
    })
    expect(await (await request.get(consolePath)).json()).toEqual(before)
    expect(await (await request.get(accessPath)).json()).toEqual({ mode: 'Public' })
    await page.keyboard.press('Escape')
    if (scope === 'private') await page.getByRole('button', { name: '保存せずに閉じる' }).click()
    await expect(page.getByTestId('header-access-status')).toHaveText(failed)
    await expect(page.getByTestId('settings-access-status')).toHaveText(failed)
    await page.unroute(`**${accessPath}`)
    await page.getByRole('region', { name: '公開範囲', exact: true }).getByRole('button', { name: '共有', exact: true }).click()
    await expect(page.getByTestId('share-access-status')).toHaveText(failed)
    await dialog.getByRole('radio', { name: scope === 'private' ? /^指定した人のみ / : /^グループ / }).click()
    await dialog.getByRole('button', { name: /^(保存|公開範囲を反映する)$/ }).click()
    await expect(page.getByTestId('share-access-status')).toHaveText(/^限定（/, { timeout: 12_000 })
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('header-access-status')).toHaveText(/^限定（/)
    expect((await (await request.get(consolePath)).json()).share.scope).toBe(scope)
  })
}

test('adding and removing a viewer preserves unsaved groups without restoring the viewer on save @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const group = dialog.getByRole('checkbox', { name: '営業2課' })
  await group.click()
  await dialog.getByLabel('名前やメールアドレスで追加').fill('suzuki@example.com')
  await dialog.getByRole('button', { name: '鈴木 一郎 を追加' }).click()
  const remove = dialog.getByRole('button', { name: '鈴木 一郎 を外す' })
  await expect(remove).toBeEnabled()
  await expect(group).toBeChecked()
  await remove.click()
  await expect(remove).toHaveCount(0)
  await expect(group).toBeChecked()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '公開範囲を広げますか？' })
  await expect(confirmation).toContainText('営業2課')
  await confirmation.getByRole('textbox').fill(app.name)
  const saved = await captureWrite(page, 'PATCH', `/api/console/apps/${app.id}`, () =>
    confirmation.getByRole('button', { name: '広げて保存する' }).click())
  expect(saved.body).toEqual({ share: { scope: 'group', groupIds: [seed.groups.teamA.id, 'g-team-b'], extraPersonIds: [] } })
})

test('a refreshed audience invalidates a pending confirmation and never restores a removed viewer @mock @story', async ({ page, request }) => {
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  const setViewers = async (extraPersonIds: string[]) => {
    const response = await request.patch(path, { data: { share: { scope: 'private', groupIds: [], extraPersonIds } } })
    expect(response.ok()).toBe(true)
  }
  await setViewers(['p-suzuki'])
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const choose = async () => {
    await dialog.getByRole('radio', { name: /^全社 / }).click()
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
  }
  await choose()
  const confirmation = page.getByRole('dialog', { name: '公開範囲を広げますか？' })
  const submit = confirmation.getByRole('button', { name: '広げて保存する' })
  await confirmation.getByRole('textbox').fill(app.name)
  await expect(submit).toBeEnabled()
  await setViewers([])
  await expect(confirmation).toHaveCount(0, { timeout: 12000 })
  await expect(dialog.getByRole('radio', { name: /^指定した人のみ / })).toBeChecked()
  await choose()
  await expect(confirmation.getByRole('textbox')).toHaveValue('')
  await expect(submit).toBeDisabled()
  await confirmation.getByRole('textbox').fill(app.name)
  const saved = await captureWrite(page, 'PATCH', path, () => submit.click())
  expect(saved.body).toEqual({ share: { scope: 'company', groupIds: [], extraPersonIds: [] } })
})

test('loss of administrator access dismisses a pending public confirmation @mock @story', async ({ page, mock }) => {
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('radio', { name: /^社外にも / }).click()
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await save.click()
  const confirm = page.getByRole('dialog', { name: '公開範囲を広げますか？', exact: true })
  const name = confirm.getByRole('textbox')
  const widen = confirm.getByRole('button', { name: '広げて保存する', exact: true })
  await name.fill(app.name)
  await expect(widen).toBeEnabled()
  await mock.console('caller', { personId: seed.me.id, role: 'Editor' })
  await expect(confirm).toBeHidden({ timeout: 12_000 })
  await expect(save).toBeDisabled()
  await expect(dialog.getByText(/公開範囲を選び直してください/)).toBeVisible()
  await dialog.getByRole('radio', { name: /^全社 / }).click()
  await save.click()
  await expect(name).toHaveValue('')
  await expect(widen).toBeDisabled()
})

test('public access requires an administrator and name confirmation @mock @story', async ({ page, mock }) => {
  void mock
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('radio', { name: /^社外にも / }).click()
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '公開範囲を広げますか？', exact: true })
  const save = confirmation.getByRole('button', { name: '広げて保存する', exact: true })
  await expect(save).toBeDisabled()
  await confirmation.getByLabel(`確認のため「${app.name}」と入力してください。`, { exact: true }).fill(app.name)
  const result = await captureWrite(page, 'PUT', `/api/v1/projects/${seed.projectId}/publishes/${app.slug}-web/access`, () => save.click())
  expect(result.body).toEqual({ mode: 'Public' })
  await expect(confirmation).not.toBeVisible()
  await expect(dialog.getByText('誰でも', { exact: true })).toBeVisible()
  await expect(page.getByTestId('share-access-status')).toHaveText('公開中（誰でも）', { timeout: 12_000 })
  await page.route('**/api/console/me', async (route) => {
    const response = await route.fetch()
    const me = await response.json()
    await route.fulfill({ response, json: { ...me, isConsoleAdmin: false } })
  })
  await page.reload()
  await page.getByRole('button', { name: '共有', exact: true }).click()
  await expect(dialog.getByRole('radio', { name: /^社外にも / })).toBeDisabled()
})
