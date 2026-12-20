import type { APIRequestContext, Locator, Page, Request } from '@playwright/test'
import { expect, freeUrlNameChecks, seed, test, withExpectedFailures, captureWrite, type MockControl } from '../support/fixtures'
import { continueToShare, openCreateWizard, pickBusinessTemplate, pickShareScope, waitForAppPage } from '../support/create-wizard'

// An app the template wizard created through Platform's lifecycle carries its Application (`applicationId`); deleting it
// retires that Application: Platform previews what goes and what stays, the user types the name for that plan, and
// the console sends the same request (key and body) until Platform says the app is deleted. Only then does the console
// record go. Older apps keep the stack-by-stack delete (app-delete.mock.spec.ts).

const appName = '在庫管理'
const project = `/api/v1/projects/${seed.projectId}`
const FINGERPRINT = /^[0-9a-f]{64}$/
const FOREIGN = 'Another consumer uses this resource; ask its owner to disconnect it before retirement.'

interface RetirableApp { id: string; slug: string; path: string; plans: string; retirements: string }

/** The template wizard as a person would use it; the new app is bound to its Platform Application. */
async function createRetirableApp(page: Page, request: APIRequestContext): Promise<RetirableApp> {
  await openCreateWizard(page)
  let slug = ''
  await withExpectedFailures([freeUrlNameChecks(2)], async () => {
    await pickBusinessTemplate(page, 'biz-inventory-postgres')
    slug = await continueToShare(page)
  })
  await pickShareScope(page, seed.groups.teamA.name)
  await page.getByRole('button', { name: '作る', exact: true }).click()
  await waitForAppPage(page, { displayName: appName, slug, groupPath: seed.groups.teamA.path })
  const path = `/${seed.groups.teamA.path}/${slug}`
  const resolved: unknown = await (await request.get(`/api/console/resolve?path=${encodeURIComponent(path)}`)).json()
  if (!resolved || typeof resolved !== 'object' || !('id' in resolved) || typeof resolved.id !== 'string') throw new Error('the new app did not resolve')
  const id = resolved.id
  await expect.poll(async () => (await (await request.get(`/api/console/apps/${id}`)).json()) as unknown).toMatchObject({ applicationId: slug, stackId: slug })
  const application = `${project}/applications/${slug}`
  return { id, slug, path, plans: `${application}/retirement-plans`, retirements: `${application}/retirements` }
}

/** Requests of one kind the page sends from now on. */
function watch(page: Page, method: string | RegExp, path: string | RegExp): string[] {
  const seen: string[] = []
  page.on('request', (request) => {
    const verb = request.method()
    if (typeof method === 'string' ? verb !== method : !method.test(verb)) return
    const pathname = new URL(request.url()).pathname
    if (typeof path === 'string' ? pathname === path : path.test(pathname)) seen.push(`${verb} ${pathname}`)
  })
  return seen
}

/** Include legacy and Console writes, not just the expected Platform route. */
const watchWrites = (page: Page) => watch(page, /^(POST|PUT|PATCH|DELETE)$/, /^\/api\//)

async function previewPlan(page: Page, app: RetirableApp, click = () =>
  page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()) {
  const preview = await captureWrite(page, 'POST', app.plans, click)
  expect(preview.body).toEqual({ stackId: app.slug })
  const plan: unknown = await (await preview.request.response())?.json()
  if (!plan || typeof plan !== 'object' || !('fingerprint' in plan) || typeof plan.fingerprint !== 'string') throw new Error('missing retirement plan fingerprint')
  expect(plan.fingerprint).toMatch(FINGERPRINT)
  return plan.fingerprint
}

/** 危険な操作 → 削除する: the dialog asks Platform for a fresh plan for the app's Stack. */
async function openRetireDialog(page: Page, app: RetirableApp) {
  await page.goto(`${app.path}/-/settings`)
  await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
  const dialog = page.getByRole('dialog', { name: `「${appName}」を削除しますか？`, exact: true })
  return { dialog, fingerprint: await previewPlan(page, app) }
}

async function expectRetainedDatabase(section: Locator, app: RetirableApp, days: number) {
  const database = section.getByRole('listitem').filter({ hasText: `データベース（${app.slug}-db）` })
  for (const line of ['保持のみ・復元は未対応', 'データを残します', 'プロジェクト', `${days} 日間`,
    '別のデータベースへの復元には対応していません', 'まだ分かりません（無料とは限りません）']) {
    await expect(database.getByText(line, { exact: true })).toBeVisible()
  }
}

async function previewFinalSnapshot(page: Page, request: APIRequestContext, mock: MockControl, estimatedMonthlyCents?: number) {
  const app = await createRetirableApp(page, request)
  await mock.platform('lifecycle', { finalSnapshotPreview: { retentionDays: 30, estimatedMonthlyCents } })
  // Keep both the warning and the footer in the screenshot of the scrollable dialog.
  await page.setViewportSize({ width: 1280, height: 1500 })
  const writes = watchWrites(page)
  const { dialog } = await openRetireDialog(page, app)
  const database = dialog.getByTestId('retire-databases').getByRole('listitem').filter({ hasText: `データベース（${app.slug}-db）` })
  const notice = dialog.getByRole('status').filter({ hasText: '削除の前に、すべてのデータベースを保護します' })
  const cancel = async () => {
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(writes).toEqual([`POST ${app.plans}`])
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)
  }
  return { app, dialog, database, notice, cancel }
}

const typeName = (page: Page) => page.getByRole('dialog').getByLabel(`確認のため「${appName}」と入力してください。`, { exact: true })
const confirmButton = (page: Page) => page.getByRole('dialog').getByRole('button', { name: 'アプリを廃止する', exact: true })

/** One retirement POST as sent and answered: its Idempotency-Key, body, status and (readable) answer. */
interface SentRetirement { key: string | null; body: unknown; status: number | undefined; answer: unknown; operationId?: string }

async function retirementOf(write: { request: Request; body: unknown }): Promise<SentRetirement> {
  const response = await write.request.response()
  const answer: unknown = response && response.status() < 500 ? await response.json() : undefined
  const operation = answer && typeof answer === 'object' && 'operation' in answer ? answer.operation : undefined
  const operationId = operation && typeof operation === 'object' && 'id' in operation && typeof operation.id === 'string' ? operation.id : undefined
  return { key: await write.request.headerValue('idempotency-key'), body: write.body, status: response?.status(), answer, ...(operationId ? { operationId } : {}) }
}

/** A retirement POST Platform answers `deleted`, and the console record's DELETE that only then follows. */
async function retireToDeleted(page: Page, app: RetirableApp, click: () => Promise<void>): Promise<SentRetirement> {
  const recordDelete = page.waitForRequest((candidate) => candidate.method() === 'DELETE' && new URL(candidate.url()).pathname === `/api/console/apps/${app.id}`)
  const sent = await retirementOf(await captureWrite(page, 'POST', app.retirements, click))
  expect(sent).toMatchObject({ status: 202, answer: { stage: 'deleted' } })
  // The record's DELETE cites the retirement Platform just answered `deleted`, for the server to read back.
  const record = await recordDelete
  expect(sent.operationId).toBeTruthy()
  expect(new URL(record.url()).searchParams.getAll('retirementOperationId')).toEqual([sent.operationId])
  expect((await record.response())?.status()).toBe(204)
  return sent
}

async function expectGone(page: Page, app: RetirableApp, request: APIRequestContext) {
  await expect(page).toHaveURL(`/${seed.groups.teamA.path}`)
  await expect(page.getByRole('main').getByRole('link', { name: new RegExp(appName) })).toHaveCount(0)
  expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(404)
}

test.describe('App retire @app', () => {
  test('changing the display name invalidates typed consent even with the same retirement plan @mock @story', async ({ page, request }) => {
    const app = await createRetirableApp(page, request)
    const { dialog } = await openRetireDialog(page, app)
    const retirements = watch(page, 'POST', app.retirements)
    await typeName(page).fill(appName)
    await expect(confirmButton(page)).toBeEnabled()
    for (const displayName of ['在庫管理・改訂', appName]) {
      expect((await request.patch(`/api/console/apps/${app.id}`, { data: { displayName } })).ok()).toBe(true)
      const current = page.getByRole('dialog', { name: `「${displayName}」を削除しますか？` })
      await expect(current).toBeVisible({ timeout: 10_000 })
      await expect(current.getByRole('textbox')).toHaveValue('')
      await expect(confirmButton(page)).toBeDisabled()
    }
    await expect(dialog).toBeVisible()
    expect(retirements).toEqual([])
  })

  test('previews what goes and what stays, retires the app with one confirmed request, and shows what was kept @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    void mock
    const app = await createRetirableApp(page, request)
    const writes = watchWrites(page)
    const { dialog, fingerprint } = await openRetireDialog(page, app)

    const remove = dialog.getByTestId('retire-remove')
    for (const item of [`アプリ本体（${app.slug}）`, `アプリの構成（${app.slug}）`, `コードの置き場とのつながり（${app.slug}-src）`, `公開 URL（${app.slug}-web）`,
      `動いている部品（${app.slug}-web）`, `動いている部品（${app.slug}-db）`, 'このアプリの管理権限']) {
      await expect(remove.getByText(item, { exact: true })).toBeVisible()
    }
    const retain = dialog.getByTestId('retire-retain')
    for (const item of [`データベース（${app.slug}-db）: プロジェクトが 7 日間保管します`, `GitHub のコード（${app.slug}-src）`, 'プロジェクトのドメインと証明書']) {
      await expect(retain.getByText(item, { exact: true })).toBeVisible()
    }
    await expectRetainedDatabase(dialog.getByTestId('retire-databases'), app, 7)
    for (const word of ['ApplicationStack', 'Project retains', 'authority bindings', 'retainedTenant', 'recoveryUnsupported']) await expect(dialog.getByText(word)).toHaveCount(0)
    await expect(confirmButton(page)).toBeDisabled()
    await typeName(page).fill(appName.slice(1))
    await expect(confirmButton(page)).toBeDisabled()
    await typeName(page).fill(appName)
    await typeName(page).dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await typeName(page).dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
    await expect(confirmButton(page)).toBeEnabled()
    expect(writes).toEqual([`POST ${app.plans}`])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('retire-preview.png'), fullPage: true })

    // Platform first; the console record (the index) only after Platform said the app is deleted.
    const retire = await retireToDeleted(page, app, () => confirmButton(page).click())
    expect(retire.body).toEqual({ stackId: app.slug, fingerprint })
    expect(retire.key).toBeTruthy()
    expect(writes).toEqual([`POST ${app.plans}`, `POST ${app.retirements}`, `DELETE /api/console/apps/${app.id}`])

    await expect(dialog.getByRole('status').filter({ hasText: '削除しました' })).toBeVisible()
    const kept = dialog.getByTestId('retire-kept')
    await expect(kept).toContainText(`データベース（${app.slug}-db）: プロジェクトが 7 日間保管します`)
    await expect(kept).toContainText(`GitHub のコード（${app.slug}-src）`)
    await expect(kept).toContainText('プロジェクトのドメインと証明書')
    await expectRetainedDatabase(dialog.getByTestId('retire-kept-databases'), app, 7)
    await page.screenshot({ path: testInfo.outputPath('retire-done.png'), fullPage: true })
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
    await withExpectedFailures([{ method: 'GET', path: '/api/console/resolve', status: 404, count: 1, reason: 'the retired app\'s URL resolves to nothing' }], async () => {
      await page.goto(app.path)
      await expect(page.getByRole('heading', { level: 1, name: 'ページが見つかりません', exact: true })).toBeVisible()
    })
  })

  test('an accepted retirement waits for an explicit continue, survives a reload, and the record goes only once deleted @mock @story', async ({ page, mock, request }) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    await mock.platform('lifecycle', { holdRetire: true })
    const consoleDeletes = watch(page, 'DELETE', `/api/console/apps/${app.id}`)
    const executionReads = watch(page, 'GET', new RegExp(`^${project}/application-lifecycle/executions/[^/]+$`))
    const { dialog } = await openRetireDialog(page, app)
    await typeName(page).fill(appName)
    const first = await retirementOf(await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click()))
    expect(first).toMatchObject({ status: 202, answer: { stage: 'deleting' } })

    const accepted = dialog.getByRole('status').filter({ hasText: '削除を受け付けました' })
    await expect(accepted).toBeVisible()
    await expect(dialog.getByText(/^受付番号: /)).toBeVisible()
    // Looking does not move anything: a read, no POST, and the app is still listed.
    const retirements = watch(page, 'POST', app.retirements)
    await dialog.getByRole('button', { name: '状況を見る', exact: true }).click()
    await expect.poll(() => executionReads.length).toBe(1)
    await expect(accepted).toBeVisible()
    expect(retirements).toHaveLength(0)
    expect(consoleDeletes).toHaveLength(0)
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)

    // A reload keeps the confirmed request: no new plan, the same receipt, the same request to continue.
    const previews = watch(page, 'POST', app.plans)
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
    await page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()
    await expect(dialog.getByRole('status').filter({ hasText: '削除を受け付けました' })).toBeVisible()
    expect(previews).toHaveLength(0)
    await expectRetainedDatabase(dialog.getByTestId('retire-databases'), app, 7)
    await expect(typeName(page)).toHaveCount(0)

    const next = await retireToDeleted(page, app, () => dialog.getByRole('button', { name: '削除を進める', exact: true }).click())
    expect(next).toMatchObject({ key: first.key, body: first.body })
    await expect(dialog.getByTestId('retire-kept')).toContainText(`データベース（${app.slug}-db）: プロジェクトが 7 日間保管します`)
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a creator whose grant disappeared with the app finishes through the same receipt after a denied advance @mock @story', async ({ page, mock, request }) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    await mock.console('caller', { personId: seed.me.id, role: 'Editor' })
    await mock.platform('lifecycle', { holdRetire: true })
    const { dialog, fingerprint } = await openRetireDialog(page, app)
    await typeName(page).fill(appName)
    const first = await retirementOf(await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click()))
    expect(first).toMatchObject({ status: 202, answer: { stage: 'deleting' } })
    await expect(dialog.getByText(`受付番号: ${first.operationId}`, { exact: true })).toBeVisible()

    // Another client finished the same operation. The mock removed the Application and its creator grant, so
    // this tab's next POST really is refused. The caller can still read the receipt and prove it to the Console.
    const completed = await request.post(app.retirements, {
      headers: { 'Idempotency-Key': first.key! }, data: { stackId: app.slug, fingerprint },
    })
    expect(await completed.json()).toMatchObject({ stage: 'deleted', operation: { id: first.operationId } })
    const writes = watchWrites(page)
    const reads = watch(page, 'GET', new RegExp(`^${project}/application-lifecycle/executions/[^/]+$`))
    const record = page.waitForRequest((candidate) => candidate.method() === 'DELETE' && new URL(candidate.url()).pathname === `/api/console/apps/${app.id}`)
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 403, count: 1, reason: 'the creator grant disappeared during retirement' }], async () => {
      const replay = await retirementOf(await captureWrite(page, 'POST', app.retirements, () => dialog.getByRole('button', { name: '削除を進める', exact: true }).click()))
      expect(replay).toMatchObject({ key: first.key, body: first.body, status: 403 })
      await expect(dialog.getByText('削除しました', { exact: true })).toBeVisible()
    })
    expect(reads).toEqual([`GET ${project}/application-lifecycle/executions/${first.operationId}`])
    expect(writes).toEqual([`POST ${app.retirements}`, `DELETE /api/console/apps/${app.id}`])
    expect(new URL((await record).url()).searchParams.getAll('retirementOperationId')).toEqual([first.operationId])
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a lost answer is checked with the same request, never a new one @mock @story', async ({ page, mock, request }) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    await mock.platform('lifecycle', { dropAnswer: 'retire' })
    const { dialog } = await openRetireDialog(page, app)
    await typeName(page).fill(appName)
    const lost: SentRetirement[] = []
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 502, count: 1, reason: 'Platform accepted the retirement but its answer was lost' }], async () => {
      lost.push(await retirementOf(await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click())))
      await expect(dialog.getByText('削除の結果を受け取れませんでした', { exact: true })).toBeVisible()
    })
    const first = lost[0]!
    expect(first.status).toBe(502)
    // It may have been accepted: the plan is never swapped and the record stays.
    await expect(dialog.getByRole('button', { name: '確かめ直す', exact: true })).toHaveCount(0)
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)

    const again = await retireToDeleted(page, app, () => dialog.getByRole('button', { name: '同じ依頼で確かめる', exact: true }).click())
    expect(again).toMatchObject({ key: first.key, body: first.body })
    await expect(dialog.getByText('削除しました', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a retirement Platform called off is explained with a fresh plan, survives a reload, and only a new confirmation under a new key retires the app @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    // Platform calls the retirement off before it commits and undoes its preparation; the answer is lost on the way back.
    await mock.platform('lifecycle', { abortRetire: true, dropAnswer: 'retire' })
    const { dialog, fingerprint } = await openRetireDialog(page, app)
    await typeName(page).fill(appName)
    const lost: SentRetirement[] = []
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 502, count: 1, reason: 'Platform called the retirement off but its answer was lost' }], async () => {
      lost.push(await retirementOf(await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click())))
      await expect(dialog.getByText('削除の結果を受け取れませんでした', { exact: true })).toBeVisible()
    })
    const first = lost[0]!
    expect(first.body).toEqual({ stackId: app.slug, fingerprint })
    // Until Platform answers, the request may have been accepted: no new plan is offered.
    await expect(dialog.getByRole('button', { name: '確かめ直す', exact: true })).toHaveCount(0)

    // The same request reads Platform's answer, the stop. A fresh plan is read; no retirement is sent on its own.
    const writes = watchWrites(page)
    const replay = await retirementOf(await captureWrite(page, 'POST', app.retirements, () => dialog.getByRole('button', { name: '同じ依頼で確かめる', exact: true }).click()))
    expect(replay).toMatchObject({ key: first.key, body: first.body, status: 202, answer: { stage: 'blocked', operation: { state: 'failed', reason: 'retirement_aborted' } } })
    const stopped = dialog.getByRole('status').filter({ hasText: '前の削除は取りやめになりました' })
    await expect(stopped).toContainText('アプリもデータも削除していません。')
    await expect(stopped).toContainText('もう一度アプリ名を入力して廃止してください。')
    await expectRetainedDatabase(dialog.getByTestId('retire-databases'), app, 7)
    await expect(typeName(page)).toHaveValue('')
    await expect(confirmButton(page)).toBeDisabled()
    await expect(dialog.getByRole('button', { name: '同じ依頼で確かめる', exact: true })).toHaveCount(0)
    await expect.poll(() => writes).toEqual([`POST ${app.retirements}`, `POST ${app.plans}`])
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)
    await page.screenshot({ path: testInfo.outputPath('retire-aborted.png'), fullPage: true })

    // A reload keeps the explanation and reads the plan afresh; still nothing is sent until the name is typed again.
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
    const fresh = await previewPlan(page, app)
    await expect(stopped).toBeVisible()
    await expect(typeName(page)).toHaveValue('')
    expect(writes).toEqual([`POST ${app.retirements}`, `POST ${app.plans}`, `POST ${app.plans}`])

    await typeName(page).fill(appName)
    const next = await retireToDeleted(page, app, () => confirmButton(page).click())
    expect(next.key).not.toBe(first.key)
    expect(next.body).toEqual({ stackId: app.slug, fingerprint: fresh })
    await expect(dialog.getByRole('status').filter({ hasText: '削除しました' })).toBeVisible()
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a final snapshot preview explains downtime and the whole-plan estimate without promising a restore or submitting @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const { app, dialog, database, notice, cancel } = await previewFinalSnapshot(page, request, mock, 1234)
    await expect(notice).toContainText('下に示した保護が整うまで、何も削除しません。')
    await expect(notice).toContainText('そのあいだ、アプリは止まります。スナップショットを取ることと、復元できたことは別です。')
    await expect(dialog.getByTestId('retire-retain')).toContainText(`データベース（${app.slug}-db）: 削除の前に最後のスナップショットを取り、30 日間保管します`)
    await expect(dialog).not.toContainText('final snapshot required')
    for (const line of ['保護してから削除', '基盤の担当者', '30 日間', 'この廃止全体で月 $12.34（見積もり）',
      '別のデータベースに戻す手順があります。戻せたかどうかは、実際に復元したときに確かめます',
      '削除の前に、最後のスナップショットを取ります。復元できることは、まだ確かめていません。']) {
      await expect(database.getByText(line, { exact: true })).toBeVisible()
    }
    await expect(typeName(page)).toHaveValue('')
    await expect(confirmButton(page)).toBeDisabled()
    await dialog.screenshot({ path: testInfo.outputPath('retire-final-snapshot-preview.png'), animations: 'disabled' })
    await cancel()
  })

  test('a final snapshot missing its estimate offers no confirmation and sends no retirement @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const { dialog, database, notice, cancel } = await previewFinalSnapshot(page, request, mock)
    const blocked = dialog.getByRole('alert')
    await expect(blocked).toContainText('いまは削除できません')
    // The period is known (30 days); only the estimate is missing, and the reason says exactly that.
    await expect(blocked).toContainText('データベースの保護にかかる費用の見積もりがありません。')
    await expect(blocked).not.toContainText('保管の期間を確かめられません')
    await expect(database.getByText('30 日間', { exact: true })).toBeVisible()
    for (const line of ['廃止できません', '見積もりがありません', '費用の見積もりがないため、廃止できません。', '復元できるかは確かめられていません']) {
      await expect(database.getByText(line, { exact: true })).toBeVisible()
    }
    await expect(database).not.toContainText('$0.00')
    await expect(notice).toHaveCount(0)
    await expect(typeName(page)).toHaveCount(0)
    await expect(confirmButton(page)).toHaveCount(0)
    await dialog.screenshot({ path: testInfo.outputPath('retire-final-snapshot-missing-estimate.png'), animations: 'disabled' })
    await cancel()
  })

  test('an unverified database with a backup policy stays blocked after reload and sends no retirement @mock @story', async ({ page, mock, request }) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    await mock.platform('lifecycle', { unverifiedWithBackupPolicy: true })
    const writes = watchWrites(page)
    const { dialog } = await openRetireDialog(page, app)
    const expectBlocked = async () => {
      const blocked = dialog.getByRole('alert').filter({ hasText: 'いまは削除できません' })
      await expect(blocked).toContainText('データベースの保護や保管の期間を確かめられません。')
      const database = dialog.getByTestId('retire-databases').getByRole('listitem').filter({ hasText: `データベース（${app.slug}-db）` })
      await expect(database.getByText('廃止できません', { exact: true })).toBeVisible()
      await expect(database.getByText('バックアップの設定はありますが、削除の前にデータを守れることを確かめられないため、廃止できません。', { exact: true })).toBeVisible()
      await expect(dialog.getByTestId('retire-retain')).toContainText(`バックアップの設定（${app.slug}-db）`)
      await expect(dialog).not.toContainText('7 日間')
      await expect(typeName(page)).toHaveCount(0)
      await expect(confirmButton(page)).toHaveCount(0)
    }
    await expectBlocked()
    await page.reload()
    await previewPlan(page, app)
    await expectBlocked()
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(writes).toEqual([`POST ${app.plans}`, `POST ${app.plans}`])
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)
    expect(await (await request.get(`${project}/application-stacks/${app.slug}`)).json()).toMatchObject({
      applicationId: app.slug, databaseComponentId: `${app.slug}-db`, webComponentId: `${app.slug}-web`,
    })
  })

  test('blockers stop a retirement, and a plan that changed after the preview is confirmed again before anything is deleted @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    const writes = watchWrites(page)
    await mock.platform('lifecycle', { retireBlocker: FOREIGN })
    const { dialog } = await openRetireDialog(page, app)
    const blocked = dialog.getByRole('alert').filter({ hasText: 'いまは削除できません' })
    await expect(blocked).toContainText('このアプリのものを、ほかのアプリや利用先が使っています。使っている人に、つながりを外してもらってください。')
    await expect(dialog.getByText(FOREIGN)).toHaveCount(0)
    await expect(typeName(page)).toHaveCount(0)
    await expect(confirmButton(page)).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('retire-blocked.png'), fullPage: true })
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()

    // The blocker is gone; the plan the user reads keeps the database for 7 days.
    await mock.platform('lifecycle', {})
    const { fingerprint: original } = await openRetireDialog(page, app)
    await expect(dialog.getByTestId('retire-retain')).toContainText('プロジェクトが 7 日間保管します')
    await expectRetainedDatabase(dialog.getByTestId('retire-databases'), app, 7)
    await typeName(page).fill(appName)
    // The retention changes after the preview: Platform refuses the old confirmation.
    await mock.platform('lifecycle', { retainDays: 30 })
    const refused: SentRetirement[] = []
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 409, count: 1, reason: 'the plan changed after the preview' }], async () => {
      refused.push(await retirementOf(await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click())))
      await expect(dialog.getByText('削除するものが変わりました', { exact: true })).toBeVisible()
    })
    const stale = refused[0]!
    expect(stale.body).toEqual({ stackId: app.slug, fingerprint: original })
    expect(stale.key).toBeTruthy()
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)

    // Checking again previews afresh, shows the new retention and takes the name again.
    const fingerprint = await previewPlan(page, app, () => dialog.getByRole('button', { name: '確かめ直す', exact: true }).click())
    expect(fingerprint).not.toBe(original)
    await expect(dialog.getByTestId('retire-retain')).toContainText('プロジェクトが 30 日間保管します')
    await expectRetainedDatabase(dialog.getByTestId('retire-databases'), app, 30)
    await expect(dialog).not.toContainText('7 日間')
    await expect(typeName(page)).toHaveValue('')
    await expect(confirmButton(page)).toBeDisabled()
    const reviewed = [`POST ${app.plans}`, `POST ${app.plans}`, `POST ${app.retirements}`, `POST ${app.plans}`]
    expect(writes).toEqual(reviewed)
    await typeName(page).fill(appName)
    const fresh = await retireToDeleted(page, app, () => confirmButton(page).click())
    expect(fresh.key).toBeTruthy()
    expect(fresh.key).not.toBe(stale.key)
    expect(fresh.body).toEqual({ stackId: app.slug, fingerprint })
    expect(writes).toEqual([...reviewed, `POST ${app.retirements}`, `DELETE /api/console/apps/${app.id}`])
    await expect(dialog.getByTestId('retire-kept')).toContainText('プロジェクトが 30 日間保管します')
    await expectRetainedDatabase(dialog.getByTestId('retire-kept-databases'), app, 30)
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a console owner without Platform authority is told who can delete the app, and nothing is sent @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    // Yamada (who created it) makes Kobayashi a console owner; Platform's Application Admin stays with Yamada.
    const owners = await request.patch(`/api/console/apps/${app.id}`, { data: { ownerIds: [seed.me.id, 'p-kobayashi'] } })
    expect(owners.ok()).toBe(true)
    await mock.console('role', { role: 'Editor' })
    const retirements = watch(page, 'POST', app.retirements)

    await page.goto(`${app.path}/-/settings`)
    await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
    const dialog = page.getByRole('dialog', { name: `「${appName}」を削除しますか？`, exact: true })
    await withExpectedFailures([{ method: 'POST', path: app.plans, status: 403, count: 1, reason: 'Kobayashi owns the app in the Console but holds no Platform Application Admin' }], async () => {
      await page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()
      const refusal = dialog.getByRole('alert')
      await expect(refusal).toContainText('このアプリを削除する権限がありません')
      await expect(refusal).toContainText('削除できるのは、基盤でこのアプリの管理権限を持つ人と、プロジェクトの管理者です。')
      await expect(refusal).toContainText('コンソールの持ち主や共有の設定では、この権限は変わりません。')
      await expect(refusal).not.toContainText('作った人')
    })
    await expect(typeName(page)).toHaveCount(0)
    await expect(confirmButton(page)).toHaveCount(0)
    await expect(dialog.getByText('操作に失敗しました')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('retire-denied.png'), fullPage: true })
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(retirements).toHaveLength(0)
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)
  })

  test('Platform Application Admin succession, not Console ownership, decides who may retire; neither person resends the other\'s request @mock @story', async ({ page, mock, request }) => {
    test.setTimeout(120_000)
    const app = await createRetirableApp(page, request)
    const owners = await request.patch(`/api/console/apps/${app.id}`, { data: { ownerIds: [seed.me.id, 'p-kobayashi'] } })
    expect(owners.ok()).toBe(true)
    const retirements: SentRetirement[] = []
    page.on('requestfinished', (sent) => {
      if (sent.method() === 'POST' && new URL(sent.url()).pathname === app.retirements) void retirementOf({ request: sent, body: sent.postDataJSON() }).then((seen) => retirements.push(seen))
    })
    const dialog = page.getByRole('dialog', { name: `「${appName}」を削除しますか？`, exact: true })
    const openSettings = async () => {
      await page.goto(`${app.path}/-/settings`)
      await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
    }
    const remove = () => page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()

    // Yamada created the app and holds its Platform Application Admin, but is not a Project manager.
    await mock.console('caller', { personId: seed.me.id, role: 'Editor' })
    await openSettings()
    const fingerprint = await previewPlan(page, app, remove)
    await typeName(page).fill(appName)
    // Something else starts using the app before Yamada confirms: Platform refuses, and nothing is deleted.
    await mock.platform('lifecycle', { retireBlocker: FOREIGN })
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 412, count: 1, reason: 'a consumer started using the app after the preview' }], async () => {
      await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click())
      await expect(dialog.getByRole('alert').filter({ hasText: '削除が止まっています' })).toBeVisible()
    })
    await expect.poll(() => retirements.length).toBe(1)
    const yamada = retirements[0]!
    expect(yamada).toMatchObject({ status: 412, body: { stackId: app.slug, fingerprint } })
    await dialog.getByRole('button', { name: '閉じる', exact: true }).first().click()

    // Console ownership alone grants nothing on Platform: Kobayashi is refused the preview.
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Editor' })
    await openSettings()
    await withExpectedFailures([{ method: 'POST', path: app.plans, status: 403, count: 1, reason: 'a Console owner without Platform Application Admin' }], async () => {
      await remove()
      await expect(dialog.getByRole('alert')).toContainText('このアプリを削除する権限がありません')
    })
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()

    // Platform hands the Application Admin to Kobayashi explicitly. Kobayashi now reads a plan of his own (blocked,
    // so nothing can be deleted); Yamada's stored request is not his and is never shown or sent.
    await mock.platform('lifecycle-admin', { application: app.slug, personId: 'p-kobayashi' })
    await openSettings()
    await previewPlan(page, app, remove)
    await expect(dialog.getByRole('alert').filter({ hasText: 'いまは削除できません' }))
      .toContainText('このアプリのものを、ほかのアプリや利用先が使っています。')
    await expect(dialog.getByText('削除が止まっています', { exact: true })).toHaveCount(0)
    await expect(typeName(page)).toHaveCount(0)
    await expect(confirmButton(page)).toHaveCount(0)
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()
    expect(retirements).toHaveLength(1)

    // Yamada no longer may: her own stored request, resent with its own key, and a fresh preview are both refused.
    await mock.console('caller', { personId: seed.me.id, role: 'Editor' })
    await openSettings()
    await remove()
    await expect(dialog.getByRole('alert').filter({ hasText: '削除が止まっています' })).toBeVisible()
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 403, count: 1, reason: 'Yamada passed the Application Admin to Kobayashi' }], async () => {
      await dialog.getByRole('button', { name: '同じ依頼で確かめる', exact: true }).click()
      await expect(dialog.getByRole('alert')).toContainText('このアプリを削除する権限がありません')
    })
    await expect.poll(() => retirements.length).toBe(2)
    expect(retirements[1]).toMatchObject({ key: yamada.key, body: yamada.body, status: 403 })
    await withExpectedFailures([{ method: 'POST', path: app.plans, status: 403, count: 1, reason: 'Yamada passed the Application Admin to Kobayashi' }], async () => {
      await dialog.getByRole('button', { name: '確かめ直す', exact: true }).click()
      await expect(dialog.getByRole('alert')).toContainText('このアプリを削除する権限がありません')
    })
    await expect(typeName(page)).toHaveCount(0)
    expect(retirements.map(({ key }) => key)).toEqual([yamada.key, yamada.key])
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)
    expect((await request.get(`${project}/application-stacks/${app.slug}`)).status()).toBe(200)
  })
})
