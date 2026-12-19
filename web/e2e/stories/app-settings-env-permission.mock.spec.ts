import { captureWrite, expect, seed, test, withExpectedFailures } from '../support/fixtures'

// 設定値 when the Platform refuses the write: maintaining the app in the console does not mean the Platform lets
// this person change the branch configuration. The staged change stays, the reason says what to ask for, nothing
// claims it was saved, and the next save after the grant writes it to the same branch on the revision it was made on.
// A configuration changed elsewhere is read back with the staged change on top instead of being overwritten.
const app = seed.apps.mitsumori
const settingsPath = `/${app.groupPath}/${app.slug}/-/settings`
const envPath = `/api/v1/projects/${seed.projectId}/applications/${app.slug}/branches/production/components/${app.slug}-web/env-vars`

test.describe('App settings environment values @app', () => {
  test('mobile edits keep IME input active and all staged actions inside the card @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(`${settingsPath}#env`)
    const card = page.getByTestId('env-table').getByRole('listitem').filter({ hasText: 'APP_TITLE' })
    await card.getByRole('button', { name: 'APP_TITLE の値を変える' }).click()
    const input = card.getByRole('textbox', { name: 'APP_TITLE の新しい値' })
    await input.fill('見積の新版')
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await input.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 })
    await expect(input).toHaveValue('見積の新版')
    await input.press('Enter')
    const undo = card.getByRole('button', { name: 'APP_TITLE の変更を戻す' })
    await expect(undo).toBeVisible()
    await expect(card.getByRole('button')).toHaveCount(3)
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await undo.click()
    await expect(card).toContainText(app.slug)
    await expect(card).not.toContainText('見積の新版')
  })

  test('a save notice belongs to the written revision and does not return after undo @mock @story', async ({ page, request }) => {
    await page.goto(`${settingsPath}#env`)
    const env = page.getByRole('region', { name: '設定値', exact: true })
    const edit = env.getByRole('button', { name: 'APP_TITLE の値を変える' })
    const input = env.getByRole('textbox', { name: 'APP_TITLE の新しい値' })
    const save = env.getByRole('button', { name: '保存', exact: true })
    const saved = env.getByText('保存しました。', { exact: true })
    await edit.click()
    await input.fill('first')
    await save.click()
    await expect(saved).toBeVisible()
    await edit.click()
    await input.fill('draft')
    await env.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(saved).toHaveCount(0)
    await expect(env.getByRole('cell', { name: 'first', exact: true })).toBeVisible()
    await edit.click()
    await input.fill('second')
    await save.click()
    await expect(saved).toBeVisible()
    const other = await request.put(envPath, { data: { variables: [{ key: 'APP_TITLE', value: 'remote', sensitive: false }] } })
    expect(other.status()).toBe(202)
    await expect(env.getByRole('cell', { name: 'remote', exact: true })).toBeVisible({ timeout: 12_000 })
    await expect(saved).toHaveCount(0)
    await expect(save).toBeDisabled()
  })

  test('a concurrent deletion preserves the typed edit for review before re-adding @mock @story', async ({ page, request }) => {
    await page.goto(`${settingsPath}#env`)
    const env = page.getByRole('region', { name: '設定値', exact: true })
    await env.getByRole('button', { name: 'APP_TITLE の値を変える' }).click()
    const field = env.getByRole('textbox', { name: 'APP_TITLE の新しい値' })
    await field.fill('local title')
    const other = await request.put(envPath, { data: { variables: [{ key: 'OTHER', value: 'x', sensitive: false }] } })
    expect(other.status()).toBe(202)
    const reload = env.getByRole('button', { name: '最新の設定値を読み込む' })
    await expect(reload).toBeVisible({ timeout: 12000 })
    await expect(field).toHaveValue('local title')
    const save = env.getByRole('button', { name: '保存', exact: true })
    await expect(save).toBeDisabled()
    await reload.click()
    const row = env.getByRole('row').filter({ hasText: 'APP_TITLE' })
    await expect(row).toContainText('追加')
    await expect(row).toContainText('local title')
    const written = await captureWrite(page, 'PUT', envPath, () => save.click())
    expect(written.body).toEqual({ variables: [{ key: 'OTHER', value: 'x', sensitive: false }, { key: 'APP_TITLE', value: 'local title', sensitive: false }] })
  })

  test('a refused save keeps the staged value and explains it; the save after the grant lands on the same branch @mock @story', async ({ page, request }, testInfo) => {
    await page.goto(`${settingsPath}#env`)
    const env = page.getByRole('region', { name: '設定値', exact: true })
    const adding = env.getByRole('form', { name: '追加する設定値', exact: true })
    const table = page.getByTestId('env-table')
    const save = env.getByRole('button', { name: '保存', exact: true })
    const revision = (await (await request.get(envPath)).json()).revision as string

    await adding.getByLabel('名前', { exact: true }).fill('FEATURE_FLAG')
    await adding.getByLabel('値', { exact: true }).fill('on')
    await adding.getByRole('button', { name: '追加', exact: true }).click()
    await expect(env).toContainText('保存していない変更が 1 件あります。')

    await page.route((url) => url.pathname === envPath, (route) => route.request().method() === 'PUT'
      ? route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'application.update is required' } } })
      : route.fallback())
    await withExpectedFailures([{ method: 'PUT', path: envPath, status: 403, count: 1, reason: 'the Platform refuses this person the branch configuration write' }], async () => {
      const refused = await captureWrite(page, 'PUT', envPath, () => save.click())
      expect(refused.request.headers()['if-match']).toBe(`"${revision}"`)
      expect(refused.request.headers()['idempotency-key']).toBeTruthy()
      await expect(env.getByRole('alert')).toContainText('設定値を保存する権限がありません')
    })
    await expect(env.getByRole('alert')).toContainText('アプリの管理者に編集権限を依頼してから、もう一度保存してください。')
    await expect(env).not.toContainText('application.update is required')
    await expect(env).not.toContainText('保存しました。')
    await expect(env).toContainText('保存していない変更が 1 件あります。')
    await expect(table.getByRole('row').filter({ hasText: 'FEATURE_FLAG' })).toBeVisible()
    await expect(save).toBeEnabled()
    await env.screenshot({ path: testInfo.outputPath('env-save-refused.png') })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(env.getByRole('alert')).toBeVisible()
    const card = table.getByRole('listitem').filter({ hasText: 'FEATURE_FLAG' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('on')
    expect(await env.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await env.screenshot({ path: testInfo.outputPath('env-save-refused-mobile.png') })
    await page.setViewportSize({ width: 1280, height: 900 })

    await page.unrouteAll()
    const granted = await captureWrite(page, 'PUT', envPath, () => save.click())
    expect(granted.request.headers()['if-match']).toBe(`"${revision}"`)
    expect(granted.body).toEqual({ variables: [{ key: 'APP_TITLE', value: app.slug, sensitive: false }, { key: 'FEATURE_FLAG', value: 'on', sensitive: false }] })
    await expect(env.getByRole('status')).toHaveText('保存しました。')
    await expect(env.getByRole('alert')).toHaveCount(0)
    await page.reload()
    await expect(table.getByRole('row').filter({ hasText: 'FEATURE_FLAG' })).toBeVisible()
  })

  test('a configuration changed elsewhere is read back with the staged value on top before saving @mock @story', async ({ page, request }) => {
    await page.goto(`${settingsPath}#env`)
    const env = page.getByRole('region', { name: '設定値', exact: true })
    const adding = env.getByRole('form', { name: '追加する設定値', exact: true })
    const table = page.getByTestId('env-table')
    const save = env.getByRole('button', { name: '保存', exact: true })
    await expect(table.getByRole('row').filter({ hasText: 'APP_TITLE' })).toBeVisible()

    await adding.getByLabel('名前', { exact: true }).fill('FEATURE_FLAG')
    await adding.getByLabel('値', { exact: true }).fill('on')
    await adding.getByRole('button', { name: '追加', exact: true }).click()
    // Another session adds a value after this page read the list; until the page reads again (the 5 s poll could
    // otherwise get there first), its reads keep answering the list it had.
    const seen: unknown = await (await request.get(envPath)).json()
    await page.route((url) => url.pathname === envPath, (route) => route.request().method() === 'GET' ? route.fulfill({ json: seen }) : route.fallback())
    const other = await request.put(envPath, { data: { variables: [{ key: 'APP_TITLE', value: app.slug, sensitive: false }, { key: 'OTHER', value: 'x', sensitive: false }] } })
    expect(other.status()).toBe(202)

    await withExpectedFailures([{ method: 'PUT', path: envPath, status: 412, count: 1, reason: 'the configuration changed since this page read it' }], async () => {
      await save.click()
      await expect(env).toContainText('ほかの人が先に設定値を変えました')
    })
    await expect(save).toBeDisabled()
    await expect(table.getByRole('row').filter({ hasText: 'OTHER' })).toHaveCount(0)
    await page.unrouteAll()
    await env.getByRole('button', { name: '最新の設定値を読み込む', exact: true }).click()
    await expect(table.getByRole('row').filter({ hasText: 'OTHER' })).toBeVisible()
    await expect(table.getByRole('row').filter({ hasText: 'FEATURE_FLAG' })).toBeVisible()
    await expect(env).toContainText('保存していない変更が 1 件あります。')

    const written = await captureWrite(page, 'PUT', envPath, () => save.click())
    expect(written.body).toEqual({ variables: [{ key: 'APP_TITLE', value: app.slug, sensitive: false }, { key: 'OTHER', value: 'x', sensitive: false }, { key: 'FEATURE_FLAG', value: 'on', sensitive: false }] })
    await expect(env.getByRole('status')).toHaveText('保存しました。')
  })
})
