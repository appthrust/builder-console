import type { Page } from '@playwright/test'
import { captureWrite, expect, seed, test, withExpectedFailures } from '../support/fixtures'

test('removing access hides the open settings and stays hidden on back navigation @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('link', { name: '設定', exact: true }).click()
  const share = page.getByRole('button', { name: '共有', exact: true }).first()
  await expect(share).toBeVisible()
  await page.route(`**${path}`, (route) =>
    route.fulfill({ status: 404, json: { error: 'not_found', message: 'App not found' } }))
  await withExpectedFailures([{ method: 'GET', path, status: 404, count: 2, reason: 'private app access revoked while open and on back navigation' }], async () => {
    const hidden = page.getByRole('heading', { name: 'ページが見つかりません' })
    await expect(hidden).toBeVisible({ timeout: 12_000 })
    await expect(share).toHaveCount(0)
    await Promise.all([page.waitForResponse((response) => response.url().endsWith(path) && response.status() === 404), page.goBack()])
    await expect(hidden).toBeVisible()
    await expect(share).toHaveCount(0)
  })
})

test('changing the recipient clears the previous invitation confirmation @mock @story', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-write', 'clipboard-read'])
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const email = 'another@example.test'
  await dialog.getByLabel('名前やメールアドレスで追加').fill(email)
  await dialog.getByRole('button', { name: 'このメールアドレスで招待' }).click()
  const recipient = dialog.getByRole('combobox', { name: '招待文に使うメールアドレス' })
  await expect(recipient).toHaveText(email)
  const copy = dialog.getByRole('button', { name: '招待文をコピー' })
  await copy.click()
  await expect(dialog.getByText('コピーしました', { exact: true })).toBeVisible()
  await recipient.click()
  await page.getByRole('option', { name: 'yamada@example.com' }).click()
  await expect(copy).toBeVisible({ timeout: 750 })
  await copy.click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('yamada@example.com')
})

test('a rejected clipboard write reports failure instead of confirming a copy @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  const path = `/${app.groupPath}/${app.slug}`
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new DOMException('Clipboard denied', 'NotAllowedError')) },
    })
  })
  await page.goto(path)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('button', { name: 'リンクをコピー' }).click()
  await expect(dialog.getByText('コピーできませんでした', { exact: true })).toBeVisible()
})

test('share by email, change role, remove, and copy the invitation @mock @story', async ({ page, context, mock, request }, testInfo) => {
  void mock
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  const platformWrites: string[] = []
  page.on('request', (request) => { if (request.method() === 'PUT' && request.url().endsWith('/access')) platformWrites.push(request.url()) })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  const trigger = page.getByRole('button', { name: '共有', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await expect(dialog.getByText('営業1課 のメンバー', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: `${seed.me.name} を外す`, exact: true })).toBeDisabled()
  await dialog.getByLabel(`${seed.me.name} の役割`, { exact: true }).click()
  await expect(page.getByRole('option', { name: '閲覧', exact: true })).toHaveAttribute('data-disabled', '')
  await page.keyboard.press('Escape')

  const email = 'invited@example.test'
  const search = dialog.getByLabel('名前やメールアドレスで追加', { exact: true })
  await search.fill('bad@')
  await expect(dialog.getByRole('button', { name: 'このメールアドレスで招待' })).toBeDisabled()
  await search.fill(email)
  const created = await captureWrite(page, 'POST', '/api/console/directory/people', () => dialog.getByRole('button', { name: 'このメールアドレスで招待' }).click())
  expect(created.body).toEqual({ email, displayName: email })
  const row = dialog.locator('li[data-testid^="share-person-"]').filter({ has: page.getByRole('combobox', { name: `${email} の役割`, exact: true }) })
  await expect(row).toContainText('招待中（まだログインしていません）')
  await expect(row.getByRole('combobox')).toHaveText('閲覧')
  const current = await (await request.get(path)).json()
  const invitedId = current.share.extraPersonIds[0]
  expect(invitedId).toBeTruthy()
  await row.getByRole('combobox').click()
  const promote = await captureWrite(page, 'PATCH', path, () => page.getByRole('option', { name: '編集', exact: true }).click())
  expect(promote.body).toEqual({ ownerIds: [seed.me.id, invitedId], share: { scope: 'group', groupIds: [seed.groups.teamA.id], extraPersonIds: [] } })
  await expect(row.getByRole('combobox')).toHaveText('編集')
  await row.getByRole('combobox').click()
  const demote = await captureWrite(page, 'PATCH', path, () => page.getByRole('option', { name: '閲覧', exact: true }).click())
  expect(demote.body).toEqual({ ownerIds: [seed.me.id], share: { scope: 'group', groupIds: [seed.groups.teamA.id], extraPersonIds: [invitedId] } })
  await expect(row.getByRole('combobox')).toHaveText('閲覧')

  await dialog.getByRole('button', { name: '招待文をコピー', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`「${app.name}」を共有しました。\nhttps://mitsumori.commerce.appthrust.test/\n${email} でサインインしてください。`)
  await dialog.getByRole('button', { name: 'リンクをコピー', exact: true }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('https://mitsumori.commerce.appthrust.test/')
  await page.screenshot({ path: testInfo.outputPath('share-invitation.png'), fullPage: true })
  await dialog.getByRole('heading', { name: '共有', exact: true }).scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('share-people.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(row.getByRole('combobox')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('share-people-mobile.png'), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 900 })

  await captureWrite(page, 'PATCH', path, () => row.getByRole('button', { name: `${email} を外す` }).click())
  await expect(row).toHaveCount(0)
  await search.fill('sato')
  await dialog.getByRole('button', { name: '佐藤 花子 を追加', exact: true }).click()
  await expect(dialog.getByTestId('share-person-p-sato')).toBeVisible()
  expect(platformWrites).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await expect(trigger).toBeFocused()
  await page.reload()
  await trigger.click()
  await expect(dialog.getByTestId('share-person-p-sato')).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: `${email} の役割` })).toHaveCount(0)
})

const ACCOUNT_SEARCH = '/api/console/directory/directory-users'
const answerAccounts = (page: Page, status: number, body: unknown) =>
  page.route((url) => url.pathname === ACCOUNT_SEARCH, (route) => route.fulfill({ status, json: body }))

test('a person who may not search accounts adds a registered person from the Directory @mock @story', async ({ page }, testInfo) => {
  const app = seed.apps.mitsumori
  const path = `/api/console/apps/${app.id}`
  const created: string[] = []
  page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/console/directory/people') created.push(request.url()) })
  await answerAccounts(page, 403, { error: 'identity_search_forbidden', message: 'identity search is not permitted for this caller' })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const search = dialog.getByLabel('名前やメールアドレスで追加', { exact: true })

  await withExpectedFailures([{ method: 'GET', path: ACCOUNT_SEARCH, status: 403, count: 1, reason: 'the Directory refuses this caller the realm-account search' }], async () => {
    await search.fill('sato')
    await expect(dialog.getByTestId('person-search-restricted')).toHaveText('検索できるのはディレクトリに登録済みの人だけです。')
    await expect(dialog.getByRole('button', { name: 'このメールアドレスで招待' })).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: '佐藤 花子 を追加', exact: true })).toBeEnabled()
  })
  await expect(dialog).not.toContainText('該当する人が見つかりません。')
  await page.screenshot({ path: testInfo.outputPath('share-restricted-search.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(dialog.getByRole('button', { name: '佐藤 花子 を追加', exact: true })).toBeVisible()
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('share-restricted-search-mobile.png') })
  await page.setViewportSize({ width: 1280, height: 900 })

  // A realm-only account is not offered as registered; later terms never ask for accounts again.
  await search.fill('takahashi')
  await expect(dialog).toContainText('一致する登録者が見つかりません。')
  await expect(dialog).not.toContainText('該当する人が見つかりません。')

  await search.fill('sato@example.com')
  const added = await captureWrite(page, 'PATCH', path, () => dialog.getByRole('button', { name: '佐藤 花子 を追加', exact: true }).click())
  expect(added.body).toEqual({ ownerIds: [seed.me.id], share: { scope: 'group', groupIds: [seed.groups.teamA.id], extraPersonIds: ['p-sato'] } })
  await expect(dialog.getByTestId('share-person-p-sato')).toBeVisible()
  expect(created).toEqual([])
})

test('account search failures are never shown as no match @mock @story', async ({ page }) => {
  const app = seed.apps.mitsumori
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const search = dialog.getByLabel('名前やメールアドレスで追加', { exact: true })

  await answerAccounts(page, 503, { error: 'directory_unavailable', message: 'directory is unavailable' })
  await withExpectedFailures([{ method: 'GET', path: ACCOUNT_SEARCH, status: 503, count: 2, reason: 'the Directory is down (one read and its retry)' }], async () => {
    await search.fill('sato')
    await expect(dialog).toContainText('情報を読み込めませんでした。しばらくしてから再読み込みしてください。')
  })
  await expect(dialog).not.toContainText('該当する人が見つかりません。')
  await expect(dialog.getByTestId('person-search-restricted')).toHaveCount(0)
  await page.unrouteAll()
  await dialog.getByRole('button', { name: '再読み込み', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '佐藤 花子 を追加', exact: true })).toBeVisible()

  await answerAccounts(page, 403, { error: 'forbidden', message: 'forbidden' })
  await withExpectedFailures([{ method: 'GET', path: ACCOUNT_SEARCH, status: 403, count: 1, reason: 'a refusal other than the identity search one' }], async () => {
    await search.fill('suzuki')
    await expect(dialog).toContainText('人を検索する権限がありません。ディレクトリの管理者に依頼してください。')
  })
  await expect(dialog).not.toContainText('該当する人が見つかりません。')
  await expect(dialog.getByTestId('person-search-restricted')).toHaveCount(0)
  await page.unrouteAll()

  await search.fill('nobody-registered')
  await expect(dialog).toContainText('該当する人が見つかりません。')
})
