import type { Locator, Page, TestInfo } from '@playwright/test'
import { captureWrite, expect, seed, test, withExpectedFailures } from '../support/fixtures'

// アプリの管理者 (application-adoption 05 §1, U4) against the in-memory mocks (a fixture, not
// integration evidence): a console administrator sees the Platform Applications without a manager,
// with Platform candidates and the Console's records as name-joined hints. Only a protected candidate
// starts selected or joins assign all (D5); a 409 is "割り当て済み" only when read back (D11); the
// dialog says using the app and business roles are separate and not given, and never reads the app's
// use plane; each write is one Admin binding POST bound to the UID the administrator saw.
const PAGE = '/-/admin/app-managers'
const COVERAGE = `/api/v1/projects/${seed.projectId}/application-authority-coverage`
const bindings = (app: string) => `/api/v1/projects/${seed.projectId}/applications/${app}/authority-bindings`
const ISSUER = 'https://id.appthrust.test/realms/commerce'
const USAGE_NOTE = 'アプリを使う権限と業務の役割は、管理者とは別に決めます。この割り当てでは付きません。'

async function uidOf(request: { get(url: string): Promise<{ json(): Promise<unknown> }> }, app: string): Promise<string> {
  const coverage = await (await request.get(COVERAGE)).json() as { applications: Array<{ application: string; applicationUid: string }> }
  const uid = coverage.applications.find((entry) => entry.application === app)?.applicationUid
  if (!uid) throw new Error(`no coverage entry for ${app}`)
  return uid
}

/** A viewport screenshot (the shell's header and rail are fixed), with `row` scrolled into view. */
async function shot(page: Page, testInfo: TestInfo, name: string, row?: Locator) {
  await row?.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`), animations: 'disabled' })
}

test('only a protected candidate is suggested; it is assigned on the UID seen, and a re-created app is refused until reloaded @mock @story', async ({ page, mock, request }, testInfo) => {
  await page.goto(PAGE)
  await expect(page.getByRole('heading', { level: 1, name: 'アプリの管理者' })).toBeVisible()
  const list = page.getByRole('list', { name: 'アプリ', exact: true })
  await expect(page.getByRole('button', { name: '管理者がいない（6）' })).toHaveAttribute('aria-pressed', 'true')
  await expect(list.locator(':scope > li')).toHaveCount(6)
  await expect(page.getByTestId('adoption-row-mitsumori')).toHaveCount(0)
  await expect(page.getByRole('list', { name: 'インストールしたアプリ' }).getByTestId('adoption-installed-tracker')).toBeVisible()

  const kintai = page.getByTestId('adoption-row-kintai')
  await expect(kintai.getByRole('list', { name: '基盤の記録' }).getByRole('listitem')).toHaveText('田中 美咲保護された記録')
  await expect(kintai).toContainText('おすすめ: 田中 美咲（保護された記録）')
  const kaigishitsu = page.getByTestId('adoption-row-kaigishitsu')
  await expect(kaigishitsu).toContainText('Console の目安（アプリの名前で結んだ記録）')
  await expect(kaigishitsu).toContainText('おすすめ: なし（相手を選んでください）')
  await expect(page.getByTestId('adoption-row-nippo')).toContainText('おすすめ: なし（相手を選んでください）')
  // 会議室予約 (Console hints only) at the top of the viewport, 勤怠申請 (a protected candidate) under it.
  await kaigishitsu.evaluate((element) => element.scrollIntoView({ block: 'start' }))
  await page.mouse.wheel(0, -60)
  await expect(kintai).toBeInViewport()
  await shot(page, testInfo, '01-list-protected-and-hints')

  // Hints only: nothing starts selected.
  const hikkoshi = page.getByTestId('adoption-row-hikkoshi')
  await hikkoshi.getByRole('button', { name: '管理者を割り当てる' }).click()
  const dialog = page.getByRole('dialog', { name: '管理者を割り当てる' })
  await expect(dialog.getByRole('radio', { name: /佐藤 花子（担当者・Console の目安）/ })).toBeEnabled()
  await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '割り当てる', exact: true })).toBeDisabled()
  await shot(page, testInfo, '02-dialog-nothing-selected')
  await dialog.getByRole('button', { name: 'キャンセル' }).click()

  // The protected candidate starts selected and is sent with the UID seen.
  const uid = await uidOf(request, 'kintai')
  await kintai.getByRole('button', { name: '管理者を割り当てる' }).click()
  await expect(dialog.getByRole('radio', { name: /田中 美咲（保護された記録）/ })).toBeChecked()
  const assigned = await captureWrite(page, 'POST', bindings('kintai'), () => dialog.getByRole('button', { name: '割り当てる', exact: true }).click())
  expect(assigned.body).toEqual({ name: `adopted-${uid}`, role: 'Admin', applicationUid: uid, subjects: [{ kind: 'User', issuer: ISSUER, subject: 'sub-tanaka' }] })
  await expect(kintai.getByTestId('adoption-outcome')).toHaveText('田中 美咲 を割り当てました（管理できる相手の数: 1）')
  await expect(kintai.getByText('管理できる相手の数: 1', { exact: true })).toBeVisible()

  // The Application is re-created after the list was read: the Platform refuses the old UID with 412.
  await mock.platform('adoption', { recreate: 'nippo' })
  const nippo = page.getByTestId('adoption-row-nippo')
  await nippo.getByRole('button', { name: '管理者を割り当てる' }).click()
  await dialog.getByRole('radio', { name: /鈴木 一郎（記録）/ }).click()
  await withExpectedFailures([{ method: 'POST', path: bindings('nippo'), status: 412, count: 1, reason: 'the Application was re-created under a new UID after the list was read' }], async () => {
    await dialog.getByRole('button', { name: '割り当てる', exact: true }).click()
    await expect(nippo.getByTestId('adoption-outcome')).toContainText('作り直されています')
  })
  await expect(nippo.getByRole('button', { name: '管理者を割り当てる' })).toBeDisabled()
  const fresh = await uidOf(request, 'nippo')
  await nippo.getByRole('button', { name: '読み込み直す' }).click()
  await expect(nippo.getByTestId('adoption-outcome')).toHaveCount(0)
  await nippo.getByRole('button', { name: '管理者を割り当てる' }).click()
  await dialog.getByRole('radio', { name: /鈴木 一郎（記録）/ }).click()
  const retried = await captureWrite(page, 'POST', bindings('nippo'), () => dialog.getByRole('button', { name: '割り当てる', exact: true }).click())
  expect(retried.body).toMatchObject({ name: `adopted-${fresh}`, applicationUid: fresh })
})

test('a 409 whose binding is not the one asked for is an unknown result, and assigning a manager never reads or promises app use @mock @story', async ({ page, mock }, testInfo) => {
  const usePlaneReads: string[] = []
  page.on('request', (request) => {
    if (/\/applications\/[^/]+\/role-bindings$/.test(new URL(request.url()).pathname)) usePlaneReads.push(request.url())
  })
  await page.goto(PAGE)
  // Assigning a manager says app use and business roles are separate; it grants only Admin.
  await page.getByTestId('adoption-row-kaigishitsu').getByRole('button', { name: '管理者を割り当てる' }).click()
  const dialog = page.getByRole('dialog', { name: '管理者を割り当てる' })
  await expect(dialog.getByTestId('adoption-usage-separate')).toHaveText(USAGE_NOTE)
  await dialog.getByRole('radio', { name: /田中 美咲（担当者・Console の目安）/ }).click()
  await shot(page, testInfo, '04-usage-separate')
  await dialog.getByRole('button', { name: 'キャンセル' }).click()

  // D11: another administrator assigned someone else under the same adoption name.
  await mock.platform('adoption', { conflict: { app: 'kintai', subject: { kind: 'User', issuer: ISSUER, subject: 'sub-sato' } } })
  await page.getByRole('button', { name: 'おすすめの相手で割り当てる（2 件）' }).click()
  const review = page.getByRole('dialog', { name: 'おすすめの相手で割り当てますか？' })
  const reviewed = review.getByTestId('adoption-bulk-list').getByRole('listitem')
  await expect(reviewed.getByTestId('adoption-bulk-pair')).toHaveText(['勤怠申請 → 田中 美咲（保護された記録）', '経費精算 → 山田 太郎（保護された記録）'])
  // The batch says the same once.
  await expect(review.getByTestId('adoption-usage-separate')).toHaveText(USAGE_NOTE)
  await expect(review.getByRole('button', { name: '2 件を割り当てる' })).toBeEnabled()
  await shot(page, testInfo, '05-bulk-confirm')
  const posts: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/authority-bindings')) posts.push(new URL(request.url()).pathname)
  })
  const kintai = page.getByTestId('adoption-row-kintai')
  await withExpectedFailures([{ method: 'POST', path: bindings('kintai'), status: 409, count: 1, reason: 'another administrator created the adoption binding for 佐藤 first' }], async () => {
    await review.getByRole('button', { name: '2 件を割り当てる' }).click()
    await expect(kintai.getByTestId('adoption-outcome')).toContainText('結果が分かりません。読み込み直してください')
  })
  // The batch stopped at the unknown result: 経費精算 was never sent.
  expect(posts).toEqual([bindings('kintai')])
  expect(usePlaneReads).toEqual([])
  await expect(page.getByTestId('adoption-row-keihi').getByTestId('adoption-outcome')).toHaveCount(0)
  await shot(page, testInfo, '03-409-unknown', kintai)
})

test('someone who is not a console administrator cannot reach the page and never reads coverage @mock @story', async ({ page, mock }) => {
  await mock.console('role', { role: 'Viewer' })
  const coverageReads: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === COVERAGE) coverageReads.push(request.url())
  })
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'アプリの管理者' })).toHaveCount(0)
  await page.goto(PAGE)
  await expect(page.getByText('この画面はコンソールの管理者だけが使えます', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '管理者を割り当てる' })).toHaveCount(0)
  expect(coverageReads).toEqual([])
})
