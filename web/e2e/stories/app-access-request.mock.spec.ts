import { captureWrite, expect, seed, test } from '../support/fixtures'

const badge = 'access-request-pending-badge'

for (const platform of [false, true]) {
  test(`request message overflow counts Unicode characters for ${platform ? 'Platform' : 'Console'} @mock @story`, async ({ page, mock }) => {
    const app = seed.apps.mitsumori
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    if (platform) {
      await mock.console('application-iam', { appId: app.id, mode: 'platform' })
      await page.context().addCookies([{ name: 'appthrust-language', value: 'en', url: new URL('/', test.info().project.use.baseURL).href }])
    }
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(`/-/request-access/${app.slug}?reason=not_visible`)
    const input = page.getByRole('textbox')
    const send = page.getByRole('button', { name: platform ? 'Request access' : 'アクセスをリクエスト', exact: true })
    const limit = '字'.repeat(498) + '\n𠮷'
    await input.fill(limit + 'ab')
    await expect(input).toHaveAccessibleDescription(platform ? /Remove 2 characters/ : /あと 2 字/)
    await expect(send).toBeDisabled()
    await input.press('Backspace')
    await expect(input).toHaveAccessibleDescription(platform ? /Remove 1 character to/ : /あと 1 字/)
    await expect(send).toBeDisabled()
    await input.press('Backspace')
    await expect(input).toHaveValue(limit)
    await expect(input).toHaveAccessibleDescription(platform ? '0 characters left' : '残り 0 字')
    await expect(send).toBeEnabled()
    await send.press('Enter')
    await expect(page.getByRole('heading', { name: platform ? 'Request sent' : 'リクエストを送りました' })).toBeFocused()
  })
}

test('request retry follows a Platform lookup into the Console form @mock @story', async ({ page, mock }) => {
  await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
  const path = '**/api/v1/application-access-requests?*'
  await page.route(path, route => route.fulfill({ json: { unexpected: true } }))
  await page.goto('/-/request-access/mitsumori?reason=not_visible')
  const retry = page.getByRole('button', { name: '再読み込み' })
  await expect(retry).toBeVisible({ timeout: 12_000 })
  await page.unroute(path)
  await retry.click()
  await expect(page.getByRole('textbox', { name: /メッセージ/ })).toBeFocused()
})

test('request retry restores the editable message or the pending result @mock @story', async ({ page, mock }) => {
  await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
  const path = '**/api/console/access-requests/mine?*'
  const fail = () => page.route(path, route => route.fulfill({ json: { unexpected: true } }))
  const retry = page.getByRole('button', { name: '再読み込み' })
  const message = page.getByRole('textbox', { name: /メッセージ/ })
  const recover = async () => {
    await expect(retry).toBeVisible({ timeout: 12_000 })
    await page.unroute(path)
    await retry.press('Enter')
  }
  await fail()
  await page.goto('/-/request-access/mitsumori?reason=not_visible')
  await recover()
  await expect(message).toBeFocused()
  await message.fill('営業資料を作成します')
  await fail()
  await recover()
  await expect(message).toBeFocused()
  await expect(message).toHaveValue('営業資料を作成します')
  await page.getByRole('button', { name: 'アクセスをリクエスト' }).click()
  const sent = page.getByRole('heading', { name: 'リクエストを送りました' })
  await expect(sent).toBeVisible()
  await fail()
  await recover()
  await expect(sent).toBeFocused()
})

test('inbox retry preserves keyboard navigation on another failure and on empty recovery @mock @story', async ({ page, mock }) => {
  await mock.console('caller', { personId: 'p-tanaka', role: 'Admin' })
  await page.setViewportSize({ width: 320, height: 640 })
  let recovered = false
  let pending: Promise<void> | undefined
  await page.route('**/api/console/inbox', async route => {
    await pending
    await route.fulfill({ json: recovered ? { items: [] } : { unexpected: true } })
  })
  for (const path of ['/', '/mine']) {
    recovered = false
    await page.goto(path)
    const retry = page.getByRole('button', { name: '再読み込み', exact: true })
    await expect(retry).toBeVisible()
    // Do not mistake the click's focus on the old button for focus restored after failure.
    let release!: () => void
    pending = new Promise<void>(resolve => { release = resolve })
    try {
      await retry.click()
      await expect(retry).toHaveCount(0)
    } finally {
      release()
      pending = undefined
    }
    await expect(retry).toBeFocused()
    recovered = true
    await page.keyboard.press('Enter')
    const result = page.getByRole('heading', { name: 'あなたの対応待ち 0 件' })
    await expect(result).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(result).toHaveCount(0)
    await expect(page.locator('main :focus')).toHaveCount(1)
    await page.reload()
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.getByRole('heading', { name: /あなたの対応待ち/ })).toHaveCount(0)
  }
})

test('one inbox retry recovers failed sources without duplicating the My Apps retry @mock @story', async ({ page }) => {
  const mine = (url: URL) => url.pathname === '/api/console/apps' && url.searchParams.get('scope') === 'mine'
  const inbox = '**/api/console/inbox'
  await page.route(mine, route => route.fulfill({ json: { unexpected: true } }))
  await page.goto('/mine')
  const retry = page.getByRole('button', { name: '再読み込み', exact: true })
  await expect(retry).toHaveCount(1)
  await expect(page.getByRole('link', { name: /経費精算: 申請を見る/ })).toBeVisible()
  await page.goto('/')
  const panel = page.getByRole('region', { name: /^あなたの対応待ち/ })
  await expect(panel.getByRole('button', { name: '再読み込み' })).toBeVisible()
  await page.route(inbox, route => route.fulfill({ json: { unexpected: true } }))
  await page.reload()
  await expect(retry).toHaveCount(1)
  await expect(panel).toHaveAccessibleName('あなたの対応待ち')
  await page.unroute(inbox)
  await page.unroute(mine)
  const restored = [page.waitForResponse(response => mine(new URL(response.url()))),
    page.waitForResponse(response => response.url().endsWith('/api/console/inbox'))]
  await retry.click()
  await Promise.all(restored)
  await expect(panel).toHaveAccessibleName('あなたの対応待ち 3 件')
  await expect(panel.getByRole('heading')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(panel.getByRole('link', { name: /状況を確認する/ })).toBeFocused()
  await expect(retry).toHaveCount(0)
})

test('a partial inbox keeps available actions without claiming a complete count @mock @story', async ({ page }) => {
  const path = '**/api/console/inbox'
  const fail = () => page.route(path, route => route.fulfill({ json: { unexpected: true } }))
  await fail()
  await page.goto('/')
  const panel = page.getByRole('region', { name: /^あなたの対応待ち/ })
  const retry = panel.getByRole('button', { name: '再読み込み' })
  const home = page.getByRole('navigation', { name: 'メインメニュー' }).getByRole('link', { name: /^ホーム/ })
  await expect(retry).toBeVisible()
  await expect(panel.getByRole('link', { name: /状況を確認する/ })).toBeVisible()
  await expect(panel).toHaveAccessibleName('あなたの対応待ち')
  await expect(home).toHaveAccessibleName('ホーム')
  await page.unroute(path)
  await retry.click()
  await expect(panel).toHaveAccessibleName('あなたの対応待ち 3 件')
  await expect(home).toHaveAccessibleName('ホーム（あなたの対応待ち 3 件）')
  await expect(panel.getByRole('heading')).toBeFocused()
  await page.goto('/mine')
  const request = panel.getByRole('link', { name: /申請を見る/ })
  await expect(request).toBeVisible()
  await fail()
  await expect(retry).toBeVisible({ timeout: 12_000 })
  await expect(panel).toContainText('更新できませんでした')
  await expect(panel).toHaveAccessibleName('あなたの対応待ち')
  await expect(request).toBeVisible()
  await page.unroute(path)
  await retry.click()
  await expect(panel).toHaveAccessibleName('あなたの対応待ち 3 件')
  await expect(panel.getByRole('heading')).toBeFocused()
})

test('resizing a comment transfers focus only when its toggle disappears under the keyboard @mock @story', async ({ page, request }) => {
  const app = seed.apps.keihi
  const body = '経費の明細を確認してください。申請を更新したので、担当者の欄もあわせて確認してください。以上です'
  expect((await request.post(`/api/console/apps/${app.id}/comments`, { data: { body } })).ok()).toBe(true)
  const narrow = { width: 320, height: 640 }
  const wide = { width: 1280, height: 860 }
  await page.setViewportSize(narrow)
  await page.goto(`/${app.groupPath}/${app.slug}#voices`)
  const panel = page.getByTestId('voices-panel')
  const message = panel.getByText(body, { exact: true })
  const expand = panel.getByRole('button', { name: '全文を表示' })
  const collapse = panel.getByRole('button', { name: '折りたたむ' })
  await expand.press('Enter')
  await expect(collapse).toBeFocused()
  for (const viewport of [{ width: 768, height: 800 }, wide]) {
    await page.setViewportSize(viewport)
    await expect(collapse).toHaveCount(0)
    await expect(message).toBeFocused()
    await expect(message).toBeInViewport({ ratio: 1 })
  }
  await page.setViewportSize(narrow)
  await collapse.press('Space')
  await expect(expand).toBeFocused()
  const all = panel.getByRole('link', { name: 'すべて見る' })
  await all.focus()
  await page.setViewportSize(wide)
  await expect(expand).toHaveCount(0)
  await expect(all).toBeFocused()
})

test('a clipped comment stays unread until keyboard expansion @mock @story', async ({ page }) => {
  const app = seed.apps.keihi
  const path = `/api/console/apps/${app.id}/comments`
  const body = '経費の明細を確認してください。'.repeat(24) + '\n以上です'
  await page.route(`**${path}`, async route => {
    const response = await route.fetch()
    const comments = await response.json()
    comments[0].body = body
    await route.fulfill({ response, json: comments })
  })
  let seen = 0
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `${path}/seen`) seen++
  })
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/${app.groupPath}/${app.slug}#voices`)
  const panel = page.getByTestId('voices-panel')
  const expand = panel.getByRole('button', { name: '全文を表示' })
  const message = panel.getByText(/以上です/)
  await expect(expand).toBeInViewport()
  expect(await message.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
  await page.reload()
  await expect(expand).toBeInViewport()
  expect(seen).toBe(0)
  await expand.press('Enter')
  const collapse = panel.getByRole('button', { name: '折りたたむ' })
  await expect(collapse).toBeFocused()
  expect(await message.evaluate(el => el.scrollHeight === el.clientHeight)).toBe(true)
  await expect.poll(() => seen).toBe(1)
  await collapse.press('Space')
  await expect(expand).toBeFocused()
  await expand.click()
  await expect(collapse).toBeVisible()
  expect(seen).toBe(1)
})

test('a comment notification still shows feedback behind two replies by the maintainer @mock @story', async ({ page, request }) => {
  const app = seed.apps.keihi
  await page.setViewportSize({ width: 320, height: 640 })
  for (const body of ['担当者の追記1', '担当者の追記2']) {
    const result = await request.post(`/api/console/apps/${app.id}/comments`, { data: { body } })
    expect(result.ok()).toBe(true)
  }
  await page.goto('/')
  const notification = page.getByRole('link', { name: `${app.name}: コメントを見る` })
  const panel = page.getByTestId('voices-panel')
  await page.getByRole('link', { name: `${app.name}: 状況を確認する` }).click()
  await expect(panel.getByText('担当者の追記1')).toBeVisible()
  await expect(panel.getByText('担当者の追記2')).toBeVisible()
  await page.goBack()
  await expect(notification).toBeVisible()
  const seen = page.waitForResponse(response => new URL(response.url()).pathname === `/api/console/apps/${app.id}/comments/seen`)
  await notification.click()
  const message = panel.getByText(/総務でも使いたいです/)
  await expect(message).toBeInViewport()
  expect((await seen).status()).toBe(204)
  await expect(panel.getByRole('listitem')).toHaveCount(2)
  await expect(panel.getByText('担当者の追記2')).toBeVisible()
  await panel.getByRole('link', { name: 'すべて見る' }).click()
  await expect(page.getByText('担当者の追記1')).toBeVisible()
  await page.goBack()
  await expect(message).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('link', { name: `${app.name}: 申請を見る` })).toBeVisible()
  await expect(notification).toHaveCount(0)
})

test('a mobile comment link reveals feedback after a cold load and reload @mock @story', async ({ page }) => {
  const app = seed.apps.keihi
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/${app.groupPath}/${app.slug}#voices`)
  const body = page.getByTestId('voices-panel').getByText(/総務でも使いたいです/)
  await expect(body).toBeInViewport()
  await page.reload()
  await expect(body).toBeInViewport()
})

test('checking a request leaves feedback unread until the overview message is visible @mock @story', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const app = seed.apps.keihi
  const seen: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/console/apps/${app.id}/comments/seen`) {
      seen.push(request.url())
    }
  })
  await page.goto('/')
  const feedback = page.getByRole('link', { name: `${app.name}: コメントを見る` })
  await expect(feedback).toBeVisible()
  await page.getByRole('link', { name: `${app.name}: 申請を見る` }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await expect(dialog).toContainText('経費の確認で使います')
  await expect(page.getByTestId('voices-panel')).toContainText('総務でも使いたいです')
  await page.goBack()
  await expect(feedback).toBeVisible()
  expect(seen).toHaveLength(0)
  await page.goForward()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('voices-new')).toHaveText('新着 1')
  const message = page.getByTestId('voices-panel').getByText(/総務でも使いたいです/)
  await expect(message).not.toBeInViewport()
  await page.goBack()
  await expect(feedback).toBeVisible()
  expect(seen).toHaveLength(0)
  await feedback.click()
  await expect(message).toBeInViewport()
  await expect.poll(() => seen.length).toBe(1)
  await expect(page.getByTestId('voices-new')).toHaveText('新着 1')
  await page.goBack()
  await expect(page.getByRole('link', { name: `${app.name}: 申請を見る` })).toBeVisible()
  await expect(feedback).toHaveCount(0)
})

test('Back protects an unsent request but not whitespace or a submitted message @mock @story', async ({ page, mock }) => {
  await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
  const app = seed.apps.mitsumori
  const path = `/${app.groupPath}/${app.slug}`
  await page.goto(path)
  await page.getByRole('link', { name: '使いたい', exact: true }).click()
  const message = page.getByRole('textbox', { name: /メッセージ/ })
  await message.fill('　 ')
  await page.goBack()
  await expect(page).toHaveURL(path)
  await page.goForward()
  await message.fill('見積内容を確認します')
  await page.goBack()
  const prompt = page.getByRole('dialog')
  await expect(prompt).toContainText('アクセス申請のメッセージは未送信です')
  await prompt.getByRole('button', { name: '入力を続ける' }).click()
  await expect(message).toBeFocused()
  await expect(message).toHaveValue('見積内容を確認します')
  await page.getByRole('button', { name: 'アクセスをリクエスト' }).click()
  await expect(page.getByRole('heading', { name: 'リクエストを送りました' })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(path)
  await expect(prompt).toHaveCount(0)
})

test('switching people clears the unsent request and reads the new person’s status @mock @story', async ({ page, mock }) => {
  await mock.console('caller', { personId: 'p-kobayashi' })
  await page.goto('/-/request-access/keihi?reason=not_visible')
  const message = page.getByRole('textbox', { name: /メッセージ/ })
  await message.fill('本人だけの下書き')
  await mock.console('caller', { personId: 'p-tanaka' })
  await expect(page.getByText(/tanaka@example.com/)).toBeVisible({ timeout: 12_000 })
  await expect(message).toHaveValue('')
  await mock.console('caller', { personId: 'p-suzuki' })
  await expect(page.getByRole('heading', { name: 'リクエストを送りました' })).toBeVisible({ timeout: 12_000 })
  await expect(message).toHaveCount(0)
})

test('an owner approves a request as a viewer and pending badges disappear @mock @story', async ({ page, mock }, testInfo) => {
  const app = seed.apps.keihi
  await mock.console('caller', { personId: seed.me.id })
  await page.goto('/')
  const pending = page.getByRole('list', { name: '対応待ちの一覧', exact: true })
    .getByRole('listitem').filter({ has: page.getByRole('link', { name: `${app.name}: 申請を見る`, exact: true }) })
  await expect(pending).toContainText('利用申請 1 件')
  await pending.getByRole('link').click()
  const inboxDialog = page.getByRole('dialog', { name: '共有', exact: true })
  await expect(inboxDialog.getByText('経費の確認で使います', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(inboxDialog).toBeHidden()
  await expect(page.getByRole('button', { name: '共有', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(inboxDialog).toBeVisible()
  await inboxDialog.getByRole('button', { name: '閉じる', exact: true }).click()
  await expect(inboxDialog).toBeHidden()
  await expect(page).toHaveURL(`/${app.groupPath}/${app.slug}`)
  await page.goBack()
  await expect(pending).toBeVisible()
  await page.goto('/mine')
  const row = page.getByRole('row').filter({ hasText: app.name })
  await expect(row.getByTestId(badge)).toHaveText('1')
  await page.goto(`/${app.groupPath}/${app.slug}`)
  const share = page.getByRole('button', { name: '共有', exact: true })
  await expect(share.getByTestId(badge)).toHaveText('1')
  await share.click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const requests = dialog.getByRole('region', { name: 'アクセスのリクエスト', exact: true })
  await expect(requests.getByText('鈴木 一郎', { exact: true })).toBeVisible()
  await expect(requests.getByText('suzuki@example.com', { exact: true })).toBeVisible()
  await expect(requests.getByText('経費の確認で使います', { exact: true })).toBeVisible()
  await expect(requests.locator('time')).toHaveAttribute('datetime', '2026-10-10T09:00:00.000Z')
  const [approved] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/console/apps/${app.id}/access-requests/aar-keihi-suzuki/approve`),
    requests.getByRole('button', { name: '閲覧で承認', exact: true }).click(),
  ])
  expect(approved.status()).toBe(200)
  expect(await approved.json()).toMatchObject({ request: { status: 'approved' }, app: { share: { extraPersonIds: ['p-suzuki'] } } })
  const people = dialog.getByRole('region', { name: 'アクセスできる人', exact: true })
  const viewer = people.getByTestId('share-person-p-suzuki')
  await expect(viewer.getByText('鈴木 一郎', { exact: true })).toBeVisible()
  await expect(viewer.getByRole('combobox', { name: '鈴木 一郎 の役割', exact: true })).toHaveText('閲覧')
  await expect(requests).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '以前のリクエスト', exact: true })).toHaveAttribute('aria-expanded', 'false')
  await page.screenshot({ path: testInfo.outputPath('access-request-approved.png'), fullPage: true })
  await page.keyboard.press('Escape')
  await expect(share.getByTestId(badge)).toHaveCount(0)
  await page.goto('/mine')
  await expect(page.getByRole('row').filter({ hasText: app.name })).toBeVisible()
  await expect(page.getByTestId(badge)).toHaveCount(0)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: /^使えるアプリ/, level: 2 })).toBeVisible()
  await expect(pending).toHaveCount(0)
})

test('a non-owner submits an access request and sees the pending view @mock @story', async ({ page, mock }, testInfo) => {
  await mock.console('caller', { personId: 'p-tanaka' })
  await page.goto('/-/request-access/keihi?reason=not_visible')
  await expect(page.getByRole('heading', { name: 'アクセス権が必要です', exact: true })).toBeVisible()
  await expect(page.getByText('keihi はあなたに共有されていません。担当者にアクセスをリクエストできます。', { exact: true })).toBeVisible()
  await page.getByRole('textbox', { name: 'メッセージ（任意、500 字まで）', exact: true }).fill('経費の確認をお願いします')
  const submitted = await captureWrite(page, 'POST', '/api/console/access-requests', () => page.getByRole('button', { name: 'アクセスをリクエスト', exact: true }).click())
  expect(submitted.body).toEqual({ appName: 'keihi', message: '経費の確認をお願いします' })
  await expect(page.getByRole('heading', { name: 'リクエストを送りました', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'リクエストを送りました', exact: true })).toBeFocused()
  await expect(page.getByText(/担当者の承認待ちです/)).toBeVisible()
  await expect(page.getByRole('button', { name: '依頼文をコピー', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'メッセージ（任意、500 字まで）', exact: true })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('access-request-pending.png'), fullPage: true })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'リクエストを送りました', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'リクエストを送りました', exact: true })).not.toBeFocused()
})
