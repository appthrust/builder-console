import { captureWrite, expect, seed, test, withExpectedFailures, type ExpectedFailure } from '../support/fixtures'

// Apps whose users the Platform governs (Application IAM): the console shows the Platform's
// audience policy, users, requests and guest invitations and sends every write to it; the
// legacy share, people and request writes never leave the browser for these apps.
const app = seed.apps.mitsumori
const A = `/api/v1/projects/${seed.projectId}/applications/${app.slug}/access`
const ANY_A = '/api/v1/projects/{projectId}/applications/{app}/access'

test('closing a mobile request link returns focus to Share @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/${app.groupPath}/${app.slug}#requests`)
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('button', { name: '閉じる', exact: true }).click()
  await expect(dialog).toBeHidden()
  const share = page.getByRole('button', { name: '共有', exact: true })
  await expect(share).toBeFocused()
  await expect(share).toBeInViewport()
})

async function governByPlatform(mock: { console(name: string, body?: unknown): Promise<void> }, mode: 'platform' | 'frozen' = 'platform') {
  await mock.console('application-iam', { appId: app.id, mode })
}

for (const timing of ['during review', 'during submission']) test(`a concurrent policy save ${timing} preserves the draft without reopening requests @mock @story`, async ({ page, mock, request }) => {
  await governByPlatform(mock)
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const guests = page.getByRole('radio', { name: /^招待したゲストも可/ })
  await guests.click()
  const limit = page.getByRole('spinbutton', { name: /上限/ })
  await limit.fill('15')
  const save = page.getByRole('button', { name: '利用できる人を保存' })
  await save.click()
  const review = page.getByRole('dialog', { name: '利用できる人を変更しますか？' })
  await expect(review).toBeVisible()
  const path = `${A}/audience-policy`
  const { etag } = await (await request.get(path)).json()
  const stopRequests = async () => {
    const result = await request.put(path, {
      headers: { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${etag}"` },
      data: { allowGuests: false, acceptRequests: false, guestMaxDays: 30 },
    })
    expect(result.status()).toBe(200)
  }
  if (timing === 'during review') {
    await stopRequests()
  } else {
    await page.route(`**${path}`, async route => {
      if (route.request().method() === 'PUT') await stopRequests()
      await route.continue()
    })
    await withExpectedFailures([{ method: 'PUT', path: `${ANY_A}/audience-policy`, status: 412, count: 1, reason: 'another editor saved before this write' }], async () => {
      await review.getByRole('button', { name: '変更する' }).click()
      await expect(page.getByText(/編集中に設定が変更されました/)).toBeVisible()
    })
    await page.unroute(`**${path}`)
  }
  await expect(review).toHaveCount(0, { timeout: 10_000 })
  await expect(limit).toHaveValue('15')
  await expect(save).toBeDisabled()
  await page.getByRole('button', { name: '入力を破棄して最新の設定を表示' }).click()
  await expect(page.getByRole('radio', { name: /^受け付けない/ })).toBeChecked()
  await guests.click()
  await limit.fill('15')
  await save.click()
  const saved = await captureWrite(page, 'PUT', path, () => review.getByRole('button', { name: '変更する' }).click())
  expect(saved.body).toEqual({ allowGuests: true, acceptRequests: false, guestMaxDays: 15 })
  await expect(save).toBeDisabled()
})

test('a history-only first page does not imply there are no pending requests @mock @story', async ({ page, mock, request }) => {
  await governByPlatform(mock)
  const path = `${A}/requests`
  const { data: [pending] } = await (await request.get(path)).json()
  await page.route(url => url.pathname === path, route => route.fulfill({
    json: new URL(route.request().url()).searchParams.has('cursor')
      ? { data: [pending] }
      : { data: [{ ...pending, id: 'old', state: 'withdrawn' }], nextCursor: 'next' },
  }))
  await page.goto(`/${app.groupPath}/${app.slug}`)
  const share = page.getByRole('button', { name: '共有', exact: true })
  const badge = share.getByTestId('access-request-pending-badge')
  await expect(badge).toHaveText('未集計')
  await share.click()
  const requests = page.getByRole('region', { name: 'アクセスのリクエスト', exact: true })
  await expect(requests.getByText(/未取得の申請があります/)).toBeVisible()
  await requests.getByRole('button', { name: 'さらに表示' }).click()
  await expect(requests.getByRole('button', { name: '利用を承認' })).toBeVisible()
  await expect(requests.getByTestId('access-request-pending-badge')).toHaveText('1')
  await expect(requests.getByText(/未取得の申請があります/)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(badge).toHaveText('1')
})

test('request history shows every loaded page without mixing in pending decisions @mock @story', async ({ page, mock, request }) => {
  await governByPlatform(mock)
  const path = `${A}/requests`
  const { data: [pending] } = await (await request.get(path)).json()
  const history = Array.from({ length: 51 }, (_, i) => ({
    ...pending, id: `closed-${i}`, subject: `former-${i}`, state: 'withdrawn',
  }))
  await page.route(url => url.pathname === path, route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor')
    return route.fulfill({ json: cursor === 'next'
      ? { data: history.slice(49) }
      : { data: [pending, ...history.slice(0, 49)], nextCursor: 'next' } })
  })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const requests = page.getByRole('region', { name: 'アクセスのリクエスト', exact: true })
  await requests.getByRole('button', { name: '以前のリクエスト' }).click()
  await expect(requests.getByText('former-48', { exact: true })).toBeVisible()
  await expect(requests.getByTestId('access-request-pending-badge')).toHaveText('1件以上')
  const more = requests.getByRole('button', { name: 'さらに表示' })
  await more.click()
  await expect(requests.getByText('former-50', { exact: true })).toBeVisible()
  await expect(requests.getByText('取り下げ', { exact: true })).toHaveCount(51)
  await expect(requests.getByRole('button', { name: '利用を承認' })).toHaveCount(1)
  await expect(more).toHaveCount(0)
})

test('mobile guest invitations reject malformed domains and wrap long addresses @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const sharing = page.getByRole('dialog', { name: '共有', exact: true })
  await sharing.getByRole('radio', { name: /^招待したゲストも可/ }).click()
  await sharing.getByRole('button', { name: '利用できる人を保存' }).click()
  await page.getByRole('button', { name: '変更する', exact: true }).click()
  const email = sharing.getByRole('textbox', { name: '招待先のメールアドレス' })
  const preview = sharing.getByRole('button', { name: '招待を確認' })
  await email.fill('guest@example..org')
  await expect(preview).toBeDisabled()
  await expect(sharing.getByText('メールアドレスを正しく入力してください。')).toBeVisible()
  const address = `${'w'.repeat(57)}+qa@example.org`
  await email.fill(address)
  await preview.click()
  const review = page.getByRole('dialog', { name: 'ゲストを招待しますか？' })
  await expect(review).toContainText(address)
  const fits = (element: Element) => element.scrollWidth <= element.clientWidth
  expect(await review.evaluate(fits)).toBe(true)
  const sent = await captureWrite(page, 'POST', `${A}/invitations`, () => review.getByRole('button', { name: '招待を送る' }).click())
  expect(sent.body).toEqual({ email: address, days: 30 })
  await expect(sharing.getByText(`${address} に招待を送りました。`)).toBeVisible()
  expect(await sharing.evaluate(fits)).toBe(true)
})

test('a refreshed guest limit or suspension invalidates an obsolete invitation review @mock @story', async ({ page, mock, request }) => {
  await governByPlatform(mock)
  const changeLimit = async (days: number) => {
    const path = `${A}/audience-policy`
    const { etag } = await (await request.get(path)).json()
    const result = await request.put(path, {
      headers: { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${etag}"` },
      data: { allowGuests: true, acceptRequests: true, guestMaxDays: days },
    })
    expect(result.status()).toBe(200)
  }
  await changeLimit(30)
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const email = page.getByRole('textbox', { name: '招待先のメールアドレス' })
  const days = page.getByRole('spinbutton', { name: '利用期間（日）', exact: true })
  const preview = page.getByRole('button', { name: '招待を確認' })
  const review = page.getByRole('dialog', { name: 'ゲストを招待しますか？' })
  await email.fill('partner@example.org')
  await preview.click()
  await expect(review).toContainText('30 日間')
  await changeLimit(7)
  await expect(review).toHaveCount(0, { timeout: 10_000 })
  await expect(email).toHaveValue('partner@example.org')
  await expect(days).toHaveValue('7')
  await days.fill('5')
  await preview.click()
  await expect(review).toContainText('5 日間')
  await mock.platform('application-iam', { organizationAllowsGuests: false, reason: 'GuestIsolationUnverified' })
  await expect(review).toHaveCount(0, { timeout: 10_000 })
  await expect(preview).toHaveCount(0)
  await mock.platform('application-iam', { organizationAllowsGuests: true })
  await expect(preview).toBeEnabled({ timeout: 10_000 })
  await expect(review).toHaveCount(0)
  await expect(days).toHaveValue('5')
  await preview.click()
  const invitation = await captureWrite(page, 'POST', `${A}/invitations`, () => review.getByRole('button', { name: '招待を送る' }).click())
  expect(invitation.body).toEqual({ email: 'partner@example.org', days: 5 })
})

test('Back keeps the guest invitation and policy draft together on cancellation @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await page.goto('/')
  await page.getByRole('link', { name: '見積作成を管理する' }).click()
  await page.getByRole('button', { name: '共有', exact: true }).click()
  await page.getByRole('radio', { name: /^招待したゲストも可/ }).click()
  await page.getByRole('button', { name: '利用できる人を保存' }).click()
  await page.getByRole('button', { name: '変更する', exact: true }).click()
  const email = page.getByRole('textbox', { name: '招待先のメールアドレス' })
  await email.fill('guest@example.org')
  const limit = page.getByRole('spinbutton', { name: /上限/ })
  await limit.fill('7')
  await page.goBack()
  const prompt = page.getByRole('dialog', { name: '保存せずに移動しますか？' })
  await expect(prompt).toContainText('「利用できる人」')
  await expect(prompt).toContainText('「ゲストを招待」')
  await prompt.getByRole('button', { name: '入力を続ける' }).click()
  await expect(email).toHaveValue('guest@example.org')
  await expect(limit).toHaveValue('7')
  await page.goBack()
  await prompt.getByRole('button', { name: '保存せずに移動' }).click()
  await expect(page).toHaveURL('/')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('closing sharing protects both policy edits and unsent invitations @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await page.goto(`/${app.groupPath}/${app.slug}`)
  const share = page.getByRole('button', { name: '共有', exact: true })
  await share.click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await dialog.getByRole('radio', { name: /^招待したゲストも可/ }).click()
  const limit = dialog.getByRole('spinbutton', { name: /上限/ })
  await limit.fill('7')
  await page.keyboard.press('Escape')
  const discard = page.getByRole('dialog', { name: '保存せずに閉じますか？' })
  await expect(discard).toContainText('「利用できる人」')
  await discard.getByRole('button', { name: '入力を続ける' }).click()
  await expect(limit).toHaveValue('7')
  await dialog.getByRole('button', { name: '利用できる人を保存' }).click()
  await page.getByRole('button', { name: '変更する', exact: true }).click()
  const email = dialog.getByRole('textbox', { name: '招待先のメールアドレス' })
  await email.fill('partner@example.org')
  await dialog.getByRole('button', { name: '閉じる', exact: true }).click()
  await expect(discard).toContainText('「ゲストを招待」')
  await expect(discard).not.toContainText('「利用できる人」')
  await page.keyboard.press('Escape')
  await expect(email).toHaveValue('partner@example.org')
  await dialog.getByRole('radio', { name: /^受け付けない/ }).click()
  await page.keyboard.press('Escape')
  await expect(discard).toContainText('「利用できる人」')
  await expect(discard).toContainText('「ゲストを招待」')
  await discard.getByRole('button', { name: '保存せずに閉じる' }).click()
  await expect(dialog).not.toBeVisible()
  await share.click()
  await expect(email).toHaveValue('')
  await expect(limit).toHaveValue('7')
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
})

test('an owner approves a request, widens the policy and invites a guest through the Platform only @mock @story', async ({ page, mock }, testInfo) => {
  await governByPlatform(mock)
  const legacyWrites: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    const method = request.method()
    const shareWrite = method === 'PATCH' && path === `/api/console/apps/${app.id}`
    const requestWrite = method === 'POST' && (path.startsWith('/api/console/access-requests') || path.startsWith(`/api/console/apps/${app.id}/access-requests`))
    const accessWrite = method === 'PUT' && path.includes('/publishes/')
    if (shareWrite || requestWrite || accessWrite) legacyWrites.push(`${method} ${path}`)
  })
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await expect(page.getByTestId('header-access-status')).toHaveText('利用者をアプリごとに管理')
  const share = page.getByRole('button', { name: '共有', exact: true })
  await expect(share.getByTestId('access-request-pending-badge')).toHaveText('1')
  await share.click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await expect(dialog.getByTestId('share-access-status')).toHaveText('利用者をアプリごとに管理')
  // The console's own scope and people controls are not offered.
  await expect(dialog.getByRole('radio', { name: /^指定した人のみ/ })).toHaveCount(0)
  await expect(dialog.getByRole('textbox', { name: '名前やメールアドレスで追加' })).toHaveCount(0)

  const requests = dialog.getByRole('region', { name: 'アクセスのリクエスト', exact: true })
  await expect(requests.getByText('sub-tanaka', { exact: true })).toBeVisible()
  await expect(requests.getByText('発行元 https://id.appthrust.test/realms/commerce', { exact: true })).toBeVisible()
  await expect(requests.getByText('田中 美咲', { exact: true })).toHaveCount(0)
  await expect(requests.getByText('総務でも見積を確認したいです', { exact: true })).toBeVisible()
  await expect(requests.getByText('承認するのはアプリの利用だけです。管理権や業務上の編集権は付きません。', { exact: true })).toBeVisible()
  const approved = await captureWrite(page, 'POST', new RegExp(`^${A}/requests/[^/]+/approve$`), () => requests.getByRole('button', { name: '利用を承認', exact: true }).click())
  expect(approved.body).toEqual({})
  expect(approved.request.headers()['idempotency-key']).toBeTruthy()
  await expect(requests.getByRole('button', { name: '利用を承認', exact: true })).toHaveCount(0)
  await expect(requests.getByRole('button', { name: '以前のリクエスト', exact: true })).toBeVisible()
  const users = dialog.getByRole('region', { name: 'アプリの利用権限', exact: true })
  await expect(users.getByText('sub-tanaka', { exact: true })).toBeVisible()
  await expect(users.getByText('sub-yamada', { exact: true })).toBeVisible()

  const policy = dialog.getByRole('region', { name: '利用できる人', exact: true })
  await policy.getByRole('radio', { name: /^招待したゲストも可/ }).click()
  await policy.getByRole('button', { name: '利用できる人を保存', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '利用できる人を変更しますか？', exact: true })
  await expect(confirm.getByTestId('audience-policy-impact')).toHaveText('招待したゲストが、このアプリの名前と利用期限を確認できるようになります。')
  const saved = await captureWrite(page, 'PUT', `${A}/audience-policy`, () => confirm.getByRole('button', { name: '変更する', exact: true }).click())
  expect(saved.body).toEqual({ allowGuests: true, acceptRequests: true, guestMaxDays: 30 })
  expect(saved.request.headers()['if-match']).toBe('"p-1"')
  await expect(confirm).not.toBeVisible()

  const invite = dialog.getByRole('region', { name: 'ゲストを招待', exact: true })
  await invite.getByRole('textbox', { name: '招待先のメールアドレス', exact: true }).fill('partner@example.org')
  await expect(invite.getByRole('spinbutton', { name: '利用期間（日）', exact: true })).toHaveValue('30')
  await invite.getByRole('button', { name: '招待を確認', exact: true }).click()
  const review = page.getByRole('dialog', { name: 'ゲストを招待しますか？', exact: true })
  await expect(review.getByText(/partner@example\.org を、受諾から 30 日間/)).toBeVisible()
  const invited = await captureWrite(page, 'POST', `${A}/invitations`, () => review.getByRole('button', { name: '招待を送る', exact: true }).click())
  expect(invited.body).toEqual({ email: 'partner@example.org', days: 30 })
  await expect(invite.getByText('partner@example.org に招待を送りました。', { exact: true })).toBeVisible()
  const pendingInvitation = invite.getByRole('list', { name: '招待', exact: true }).getByRole('listitem')
  await expect(pendingInvitation).toContainText('受諾待ち')
  await expect(pendingInvitation).toContainText('受諾期限')
  // An owner's invitation is never counted as a pending request.
  await expect(share.getByTestId('access-request-pending-badge')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('audience-invited.png'), fullPage: true })
  const cancelled = await captureWrite(page, 'POST', new RegExp(`^${A}/invitations/[^/]+/cancel$`), () => pendingInvitation.getByRole('button', { name: '招待を取り消す', exact: true }).click())
  expect(cancelled.body).toEqual({})
  await expect(invite.getByRole('button', { name: '以前の招待', exact: true })).toBeVisible()
  await expect(invite.getByText('partner@example.org に招待を送りました。', { exact: true })).toHaveCount(0)
  expect(legacyWrites).toEqual([])
})

test('shortening guest access distinguishes unread pages from zero later expiries @mock @story', async ({ page, mock, request }) => {
  await governByPlatform(mock)
  const path = `${A}/audience-policy`
  const { etag } = await (await request.get(path)).json()
  const saved = await request.put(path, {
    headers: { 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${etag}"` },
    data: { allowGuests: true, acceptRequests: true, guestMaxDays: 30 },
  })
  expect(saved.ok()).toBe(true)
  const { data: [member] } = await (await request.get(`${A}/users`)).json()
  const guest = { ...member, id: 'guest-1', subject: 'partner', kind: 'guest', expiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString() }
  await page.route(url => url.pathname === `${A}/users`, route => route.fulfill({
    json: new URL(route.request().url()).searchParams.has('cursor')
      ? { data: [guest] }
      : { data: [member], nextCursor: 'next' },
  }))
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const users = page.getByRole('region', { name: 'アプリの利用権限', exact: true })
  const more = users.getByRole('button', { name: 'さらに表示' })
  await expect(more).toBeVisible()
  const preview = async (days: number, impact: string) => {
    await page.getByRole('spinbutton', { name: /上限/ }).fill(String(days))
    await page.getByRole('button', { name: '利用できる人を保存' }).click()
    await expect(page.getByTestId('audience-policy-impact')).toContainText(impact)
    await page.keyboard.press('Escape')
  }
  await preview(7, '人数を確認できません')
  await more.click()
  await expect(users.getByText('partner', { exact: true })).toBeVisible()
  await preview(7, 'ゲストが 1 人います')
  await preview(21, 'ゲストはいません')
})

test('an accepted guest can be renewed and revoked; the guest is never re-approved @mock @story', async ({ page, mock, request }) => {
  await governByPlatform(mock)
  const etag = (await (await request.get(`${A}/audience-policy`)).json()).etag as string
  const put = await request.put(`${A}/audience-policy`, { headers: { 'Idempotency-Key': 'story-policy', 'If-Match': `"${etag}"` }, data: { allowGuests: true, acceptRequests: true, guestMaxDays: 60 } })
  expect(put.status()).toBe(200)
  const created = await request.post(`${A}/invitations`, { headers: { 'Idempotency-Key': 'story-invite' }, data: { email: 'guest@example.org', days: 14 } })
  expect(created.status()).toBe(201)
  await mock.platform('application-iam/accept', { invitationId: (await created.json()).resource.id, subject: 'sub-partner' })

  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const guest = dialog.getByRole('region', { name: 'アプリの利用権限', exact: true }).getByRole('listitem').filter({ hasText: 'sub-partner' })
  await expect(guest).toContainText('ゲスト')
  await expect(guest).toContainText('利用期限')
  const confirm = page.getByRole('dialog', { name: 'ゲストの利用を取り消しますか？', exact: true })
  await guest.getByRole('button', { name: '利用を取り消す', exact: true }).click()
  await expect(confirm).toBeVisible()
  const { data } = await (await request.get(`${A}/users`)).json()
  const partner = data.find((user: { subject: string }) => user.subject === 'sub-partner')
  const otherRenewal = await request.post(`${A}/guests/${partner.id}/renew`, {
    headers: { 'Idempotency-Key': crypto.randomUUID() }, data: { days: 21 },
  })
  expect(otherRenewal.ok()).toBe(true)
  await expect(confirm).toHaveCount(0, { timeout: 10_000 })
  const renewed = await captureWrite(page, 'POST', new RegExp(`^${A}/guests/[^/]+/renew$`), () => guest.getByRole('button', { name: '期限を 60 日後に更新', exact: true }).click())
  expect(renewed.body).toEqual({ days: 60 })
  await mock.platform('application-iam', { organizationAllowsGuests: false })
  await expect(guest).toContainText('現在の設定ではゲストは利用できません。', { timeout: 10_000 })
  await expect(guest.getByRole('button', { name: /期限を/ })).toHaveCount(0)
  await guest.getByRole('button', { name: '利用を取り消す', exact: true }).click()
  const revoked = await captureWrite(page, 'POST', new RegExp(`^${A}/guests/[^/]+/revoke$`), () => confirm.getByRole('button', { name: '利用を取り消す', exact: true }).click())
  expect(revoked.body).toEqual({})
  await expect(guest).toHaveCount(0)
  await dialog.getByRole('button', { name: '無効になった利用権限' }).click()
  await expect(guest).toContainText('無効')
  await expect(guest.getByRole('button')).toHaveCount(0)
})

test('a higher policy denies guests per audience while internal requests stay open @mock @story', async ({ page, mock, request }, testInfo) => {
  await governByPlatform(mock)
  await mock.platform('application-iam', { organizationAllowsGuests: false, reason: 'GuestIsolationUnverified' })
  const etag = (await (await request.get(`${A}/audience-policy`)).json()).etag as string
  expect((await request.put(`${A}/audience-policy`, { headers: { 'Idempotency-Key': 'story-guests', 'If-Match': `"${etag}"` }, data: { allowGuests: true, acceptRequests: true, guestMaxDays: 30 } })).status()).toBe(200)

  await page.goto(`/${app.groupPath}/${app.slug}`)
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  const reason = 'ゲストから他のアプリや管理画面が見えないことを確認できていないため、ゲストを受け入れていません。'
  const policy = dialog.getByRole('region', { name: '利用できる人', exact: true })
  await expect(policy.getByText('上位の方針により、ゲストは招待できません。', { exact: true })).toBeVisible()
  await expect(policy.getByText(reason, { exact: true })).toBeVisible()
  const invite = dialog.getByRole('region', { name: 'ゲストを招待', exact: true })
  await expect(invite.getByText(reason, { exact: true })).toBeVisible()
  await expect(invite.getByRole('button', { name: '招待を確認' })).toHaveCount(0)
  // Requests are a different audience: still decidable.
  await expect(dialog.getByRole('region', { name: 'アクセスのリクエスト', exact: true }).getByRole('button', { name: '利用を承認', exact: true })).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath('audience-guests-denied.png'), fullPage: true })

  // Closing requests: the person outside the decision sees "not found", never a form or history.
  await policy.getByRole('radio', { name: /^受け付けない/ }).click()
  await policy.getByRole('button', { name: '利用できる人を保存', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '利用できる人を変更しますか？', exact: true })
  await expect(confirm.getByTestId('audience-policy-impact')).toHaveText('新しい申請を止めます。保留中の申請が 1 件あります。')
  await confirm.getByRole('button', { name: '変更する', exact: true }).click()
  await expect(confirm).not.toBeVisible()
  await mock.console('caller', { personId: 'p-kobayashi' })
  await page.goto(`/-/request-access/${app.slug}?reason=not_visible`)
  await expect(page.getByRole('heading', { name: 'このアプリは見つかりません', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
})

test('without access:manage the console offers no user management, whatever its own role @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await mock.platform('application-iam', { manage: false })
  const refused = (path: string, reason: string): ExpectedFailure => ({ method: 'GET', path: `${ANY_A}${path}`, status: 403, count: 1, reason })
  await withExpectedFailures([
    refused('/audience-policy', 'the Platform refuses the policy without access:manage'),
    refused('/requests', 'the Platform refuses the request list without access:manage'),
    refused('/users', 'the Platform refuses the user list without access:manage'),
    refused('/invitations', 'the Platform refuses the invitation list without access:manage'),
  ], async () => {
    await page.goto(`/${app.groupPath}/${app.slug}`)
    await page.getByRole('button', { name: '共有', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '共有', exact: true })
    await expect(dialog.getByText('このアプリの利用者を管理する権限（access:manage）がありません。', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: '利用を承認' })).toHaveCount(0)
    await expect(dialog.getByRole('radio')).toHaveCount(0)
  })
})

test('a frozen app offers neither legacy nor Platform writes while it moves @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock, 'frozen')
  await page.goto(`/${app.groupPath}/${app.slug}`)
  await expect(page.getByTestId('header-access-status')).toHaveText('利用者の管理を移行中')
  await page.getByRole('button', { name: '共有', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '共有', exact: true })
  await expect(dialog.getByText('利用者の管理を基盤（Platform）に移しています。移行が終わるまで、共有先の変更と申請の決裁はできません。', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('radio')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /承認/ })).toHaveCount(0)
})

test('an open request follows the owner decision without a reload or another write @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await mock.console('caller', { personId: 'p-tanaka' })
  const path = '/api/v1/application-access-requests'
  const writes: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith(path)) writes.push(request.method())
  })
  await page.goto(`/-/request-access/${app.slug}?reason=not_visible`)
  await expect(page.getByRole('button', { name: 'リクエストを取り下げる' })).toBeVisible()
  const target = `https://${app.slug}.${new URL(page.url()).hostname}/`
  await page.route(url => url.pathname === path && url.searchParams.has('target'), route =>
    route.fulfill({ json: { exists: true, state: 'granted', returnUrl: target } }))
  await expect(page.getByRole('link', { name: 'アプリを開く' })).toHaveAttribute('href', target, { timeout: 10_000 })
  await expect(page.getByRole('button', { name: 'リクエストを取り下げる' })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('a conflicting withdrawal reads back a declined decision and allows reapplication @mock @story', async ({ page, mock }) => {
  await governByPlatform(mock)
  await mock.console('caller', { personId: 'p-tanaka' })
  const path = '/api/v1/application-access-requests'
  await page.goto(`/-/request-access/${app.slug}?reason=not_visible`)
  await page.route(`**${path}/*/withdraw`, async route => {
    await page.route(url => url.pathname === path && url.searchParams.has('target'), read =>
      read.fulfill({ json: { exists: true, state: 'declined' } }))
    await route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'the request is no longer pending' } } })
  })
  await withExpectedFailures([{ method: 'POST', path: `${path}/{id}/withdraw`, status: 409, count: 1, reason: 'the owner decided first' }], async () => {
    await page.getByRole('button', { name: 'リクエストを取り下げる' }).click()
    await expect(page.getByRole('heading', { name: '承認されませんでした' })).toBeVisible({ timeout: 3_000 })
  })
  await expect(page.getByRole('button', { name: 'もう一度リクエスト' })).toBeEnabled()
  await expect(page.getByText('the request is no longer pending')).toHaveCount(0)
})

test('a withdrawal by another client allows a new request without reloading @mock @story', async ({ page, mock, request }) => {
  await governByPlatform(mock)
  await mock.console('caller', { personId: 'p-kobayashi' })
  const path = '/api/v1/application-access-requests'
  await page.goto(`/-/request-access/${app.slug}`)
  const send = page.getByRole('button', { name: 'アクセスをリクエスト', exact: true })
  await expect(send).toBeEnabled()
  // Withdraw the first request between the POST and the submitting tab's readback.
  await page.route(`**${path}`, async route => {
    const response = await route.fetch()
    const { resource } = await response.json()
    const withdrawn = await request.post(`${path}/${resource.id}/withdraw`, {
      headers: { 'Idempotency-Key': crypto.randomUUID() }, data: {},
    })
    expect(withdrawn.ok()).toBe(true)
    await route.fulfill({ response })
  }, { times: 1 })
  const first = await captureWrite(page, 'POST', path, () => send.click())
  await expect(page.getByRole('heading', { name: 'リクエストを取り下げました' })).toBeVisible()
  const again = page.getByRole('button', { name: 'もう一度リクエスト' })
  await expect(again).toBeEnabled()
  const second = await captureWrite(page, 'POST', path, () => again.click())
  expect(second.request.headers()['idempotency-key']).not.toBe(first.request.headers()['idempotency-key'])
  await expect(page.getByRole('heading', { name: 'リクエストを送りました' })).toBeVisible()
})

test('a person requests a Platform-governed app from its normal URL, withdraws and opens it once granted @mock @story', async ({ page, mock }, testInfo) => {
  await governByPlatform(mock)
  await mock.console('caller', { personId: 'p-kobayashi' })
  const legacy: string[] = []
  page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/console/access-requests')) legacy.push(request.method()) })
  await page.goto(`/-/request-access/${app.slug}?reason=not_visible`)
  const target = `https://${app.slug}.${new URL(page.url()).hostname}`
  await expect(page.getByRole('heading', { name: 'アクセス権が必要です', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'メインメニュー' })).toHaveCount(0)
  await page.getByRole('textbox', { name: 'メッセージ（任意、500 字まで）', exact: true }).fill('見積の確認に使います')
  const submitted = await captureWrite(page, 'POST', '/api/v1/application-access-requests', () => page.getByRole('button', { name: 'アクセスをリクエスト', exact: true }).click())
  expect(submitted.body).toEqual({ target, message: '見積の確認に使います' })
  expect(submitted.request.headers()['idempotency-key']).toBeTruthy()
  await expect(page.getByRole('heading', { name: 'リクエストを送りました', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'リクエストを送りました', exact: true })).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('audience-request-pending.png'), fullPage: true })

  const withdrawn = await captureWrite(page, 'POST', /^\/api\/v1\/application-access-requests\/[^/]+\/withdraw$/, () => page.getByRole('button', { name: 'リクエストを取り下げる', exact: true }).click())
  expect(withdrawn.body).toEqual({})
  await expect(page.getByRole('heading', { name: 'リクエストを取り下げました', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'リクエストを取り下げました', exact: true })).toBeFocused()
  await expect(page.getByRole('button', { name: 'もう一度リクエスト', exact: true })).toBeEnabled()
  // Another reason in the URL changes nothing the Platform answered.
  await page.goto(`/-/request-access/${app.slug}?reason=granted`)
  await expect(page.getByRole('heading', { name: 'リクエストを取り下げました', exact: true })).toBeVisible()

  await mock.console('caller', { personId: seed.me.id, role: 'Admin' })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'このアプリは開けます', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'アプリを開く', exact: true })).toHaveAttribute('href', new RegExp(`^${target.replace(/\./g, '\\.')}/?$`))
  expect(legacy).toEqual([])

  // Only a granted answer with the verified return URL opens the app: an approval is history, and an unverified grant is not followed.
  const answer = (body: unknown) => page.route((url) => url.pathname === '/api/v1/application-access-requests' && url.searchParams.has('target'), (route) => route.fulfill({ json: body }))
  await answer({ exists: true, state: 'approved', id: 'r-old', returnUrl: `${target}/` })
  await page.reload()
  await expect(page.getByRole('heading', { name: '承認済みですが、まだ開けません', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'アプリを開く' })).toHaveCount(0)
  await page.unrouteAll()
  await answer({ exists: true, state: 'granted' })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'このアプリは開けます', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'アプリを開く' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: target })).toHaveCount(0)
})

test('a person the console path refuses is sent to the Dashboard’s standard request page @mock @story', async ({ page, mock }) => {
  await mock.console('not-member', { teamSlug: 'owning-project-team' })
  await page.route((url) => url.pathname === '/config', (route) => route.fulfill({ json: { projectId: seed.projectId, newAppConversation: false, dashboardUrl: 'https://dashboard.appthrust.test/teams/acme/settings' } }))
  await page.route((url) => url.pathname === '/api/v1/application-access-requests' && url.searchParams.has('target'), (route) => route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: 'not available on this path' } } }))
  await withExpectedFailures([{ method: 'GET', path: '/api/v1/application-access-requests', status: 403, count: 1, reason: 'the console path refuses a person outside the Project' }], async () => {
    await page.goto(`/-/request-access/${app.slug}`)
    await expect(page.getByRole('heading', { name: 'Dashboard で申請してください', exact: true })).toBeVisible()
  })
  const target = `https://${app.slug}.${new URL(page.url()).hostname}`
  const expected = new URL('https://dashboard.appthrust.test/application-access/request')
  expected.searchParams.set('target', target)
  await expect(page.getByRole('link', { name: 'Dashboard で申請する', exact: true })).toHaveAttribute('href', expected.href)
  await expect(page.getByRole('textbox')).toHaveCount(0)
})
