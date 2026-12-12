import type { APIRequestContext, Page, Request } from '@playwright/test'
import { expect, freeUrlNameChecks, seed, test, withExpectedFailures, captureWrite } from '../support/fixtures'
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
function watch(page: Page, method: string, path: string | RegExp): Request[] {
  const seen: Request[] = []
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname
    if (request.method() === method && (typeof path === 'string' ? pathname === path : path.test(pathname))) seen.push(request)
  })
  return seen
}

/** 危険な操作 → 削除する: the dialog asks Platform for a fresh plan for the app's Stack. */
async function openRetireDialog(page: Page, app: RetirableApp) {
  await page.goto(`${app.path}/-/settings`)
  await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
  const dialog = page.getByRole('dialog', { name: `「${appName}」を削除しますか？`, exact: true })
  const preview = await captureWrite(page, 'POST', app.plans, () =>
    page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click())
  expect(preview.body).toEqual({ stackId: app.slug })
  return dialog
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
  test('previews what goes and what stays, retires the app with one confirmed request, and shows what was kept @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    void mock
    const app = await createRetirableApp(page, request)
    const stackDeletes = watch(page, 'DELETE', /^\/api\/v1\/projects\/[^/]+\/application-(stacks|source-repositories)\//)
    const dialog = await openRetireDialog(page, app)

    const remove = dialog.getByTestId('retire-remove')
    for (const item of [`アプリ本体（${app.slug}）`, `アプリの構成（${app.slug}）`, `コードの置き場とのつながり（${app.slug}-src）`, `公開 URL（${app.slug}-web）`,
      `動いている部品（${app.slug}-web）`, `動いている部品（${app.slug}-db）`, 'このアプリの管理権限']) {
      await expect(remove.getByText(item, { exact: true })).toBeVisible()
    }
    const retain = dialog.getByTestId('retire-retain')
    for (const item of [`データベース（${app.slug}-db）: プロジェクトが 7 日間保管します`, `GitHub のコード（${app.slug}-src）`, 'プロジェクトのドメインと証明書']) {
      await expect(retain.getByText(item, { exact: true })).toBeVisible()
    }
    for (const word of ['ApplicationStack', 'Project retains', 'authority bindings']) await expect(dialog.getByText(word)).toHaveCount(0)
    await expect(confirmButton(page)).toBeDisabled()
    await typeName(page).fill(appName.slice(1))
    await expect(confirmButton(page)).toBeDisabled()
    await typeName(page).fill(appName)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('retire-preview.png'), fullPage: true })

    // Platform first; the console record (the index) only after Platform said the app is deleted.
    const retire = await retireToDeleted(page, app, () => confirmButton(page).click())
    expect(retire.body).toEqual({ stackId: app.slug, fingerprint: expect.stringMatching(FINGERPRINT) })
    expect(retire.key).toBeTruthy()
    expect(stackDeletes).toHaveLength(0)

    await expect(dialog.getByRole('status').filter({ hasText: '削除しました' })).toBeVisible()
    const kept = dialog.getByTestId('retire-kept')
    await expect(kept).toContainText(`データベース（${app.slug}-db）: プロジェクトが 7 日間保管します`)
    await expect(kept).toContainText(`GitHub のコード（${app.slug}-src）`)
    await expect(kept).toContainText('プロジェクトのドメインと証明書')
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
    const dialog = await openRetireDialog(page, app)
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
    await expect(typeName(page)).toHaveCount(0)

    const next = await retireToDeleted(page, app, () => dialog.getByRole('button', { name: '削除を進める', exact: true }).click())
    expect(next).toMatchObject({ key: first.key, body: first.body })
    await expect(dialog.getByTestId('retire-kept')).toContainText(`データベース（${app.slug}-db）: プロジェクトが 7 日間保管します`)
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a lost answer is checked with the same request, never a new one @mock @story', async ({ page, mock, request }) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    await mock.platform('lifecycle', { dropAnswer: 'retire' })
    const dialog = await openRetireDialog(page, app)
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

  test('blockers stop a retirement, and a plan that changed after the preview is confirmed again before anything is deleted @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    await mock.platform('lifecycle', { retireBlocker: FOREIGN })
    let dialog = await openRetireDialog(page, app)
    const blocked = dialog.getByRole('alert').filter({ hasText: 'いまは削除できません' })
    await expect(blocked).toContainText('このアプリのものを、ほかのアプリや利用先が使っています。使っている人に、つながりを外してもらってください。')
    await expect(dialog.getByText(FOREIGN)).toHaveCount(0)
    await expect(typeName(page)).toHaveCount(0)
    await expect(confirmButton(page)).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('retire-blocked.png'), fullPage: true })
    await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()

    // The blocker is gone; the plan the user reads keeps the database for 7 days.
    await mock.platform('lifecycle', {})
    dialog = await openRetireDialog(page, app)
    await expect(dialog.getByTestId('retire-retain')).toContainText('プロジェクトが 7 日間保管します')
    await typeName(page).fill(appName)
    // The retention changes after the preview: Platform refuses the old confirmation.
    await mock.platform('lifecycle', { retainDays: 30 })
    const refused: SentRetirement[] = []
    await withExpectedFailures([{ method: 'POST', path: app.retirements, status: 409, count: 1, reason: 'the plan changed after the preview' }], async () => {
      refused.push(await retirementOf(await captureWrite(page, 'POST', app.retirements, () => confirmButton(page).click())))
      await expect(dialog.getByText('削除するものが変わりました', { exact: true })).toBeVisible()
    })
    const stale = refused[0]!
    expect((await request.get(`/api/console/apps/${app.id}`)).status()).toBe(200)

    // Checking again previews afresh, shows the new retention and takes the name again.
    const preview = await captureWrite(page, 'POST', app.plans, () => dialog.getByRole('button', { name: '確かめ直す', exact: true }).click())
    expect(preview.body).toEqual({ stackId: app.slug })
    await expect(dialog.getByTestId('retire-retain')).toContainText('プロジェクトが 30 日間保管します')
    await expect(typeName(page)).toHaveValue('')
    await expect(confirmButton(page)).toBeDisabled()
    await typeName(page).fill(appName)
    const fresh = await retireToDeleted(page, app, () => confirmButton(page).click())
    expect(fresh.key).not.toBe(stale.key)
    expect(fresh.body).not.toEqual(stale.body)
    await expect(dialog.getByTestId('retire-kept')).toContainText('プロジェクトが 30 日間保管します')
    await dialog.getByRole('button', { name: '閉じる', exact: true }).last().click()
    await expectGone(page, app, request)
  })

  test('a console owner without Platform authority is told who can delete the app, and nothing is sent @mock @story', async ({ page, mock, request }, testInfo) => {
    test.setTimeout(90_000)
    const app = await createRetirableApp(page, request)
    // Yamada (who created it) makes Kobayashi a console owner; Platform's grant stays with the creator.
    const owners = await request.patch(`/api/console/apps/${app.id}`, { data: { ownerIds: [seed.me.id, 'p-kobayashi'] } })
    expect(owners.ok()).toBe(true)
    await mock.console('role', { role: 'Editor' })
    const retirements = watch(page, 'POST', app.retirements)

    await page.goto(`${app.path}/-/settings`)
    await expect(page.getByRole('heading', { level: 1, name: appName, exact: true })).toBeVisible()
    const dialog = page.getByRole('dialog', { name: `「${appName}」を削除しますか？`, exact: true })
    await withExpectedFailures([{ method: 'POST', path: app.plans, status: 403, count: 1, reason: 'Kobayashi is an Editor who did not create the app' }], async () => {
      await page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()
      const refusal = dialog.getByRole('alert')
      await expect(refusal).toContainText('このアプリを削除する権限がありません')
      await expect(refusal).toContainText('削除できるのは、このアプリを作った人とプロジェクトの管理者です。')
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
})
