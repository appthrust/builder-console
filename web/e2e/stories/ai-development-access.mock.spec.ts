import type { ApplicationDraftCapabilities } from '@appthrust/api-schema/platform-api'
import type { Page } from '@playwright/test'
import { captureWrite, expect, seed, test, withExpectedFailures } from '../support/fixtures'

const drafts = `/api/v1/projects/${seed.projectId}/application-drafts`
const maintained = seed.apps.mitsumori
const shared = seed.apps.kintai
const appPath = (app: typeof maintained | typeof shared) => `/${app.groupPath}/${app.slug}`
const noAccess: ApplicationDraftCapabilities = { canCreate: false, canImprove: false, canProposeLegacy: false }

async function access(page: Page, stack: string, capabilities: ApplicationDraftCapabilities) {
  await page.route(`**${drafts}/capabilities?*`, (route) => {
    const target = new URL(route.request().url()).searchParams.get('stackID')
    return route.fulfill({ json: target === stack ? capabilities : noAccess })
  })
}

test.describe('AI development access @mock @story @ja', () => {
  test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }) })

  for (const scenario of [
    { name: 'Console only', personId: seed.me.id, role: 'Viewer', app: maintained, capabilities: noAccess, reason: 'このアプリの開発権限がありません' },
    { name: 'Platform only', personId: 'p-kobayashi', role: 'Viewer', app: shared, capabilities: { ...noAccess, canImprove: true }, reason: 'このアプリの担当者への登録が必要です' },
    { name: 'Propose only', personId: 'p-kobayashi', role: 'Editor', app: shared, capabilities: noAccess, reason: 'このアプリへの提案には、プロジェクトの開発権限が必要です' },
  ]) {
    test(`${scenario.name} cannot start a scoped improvement`, async ({ page, mock }, testInfo) => {
      if (scenario.name === 'Platform only') await page.setViewportSize({ width: 390, height: 844 })
      await mock.console('caller', { personId: scenario.personId, role: scenario.role })
      await access(page, scenario.app.slug, scenario.capabilities)
      const starts: string[] = []
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === drafts) starts.push(request.url())
      })
      await page.goto(appPath(scenario.app))
      await expect(page.getByText(scenario.reason, { exact: false })).toBeVisible()
      await expect(page.getByTestId('improve-with-ai')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'これを AIで直す' })).toHaveCount(0)
      expect(starts).toEqual([])
      await page.screenshot({ path: testInfo.outputPath('access-mismatch.png') })
    })
  }

  test('a reader with neither assignment has no development action', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === `${drafts}/capabilities`)
    await page.goto(appPath(shared))
    expect(await (await read).json()).toEqual(noAccess)
    await expect(page.getByRole('heading', { name: shared.name, level: 1 })).toBeVisible()
    await expect(page.getByTestId('improve-with-ai')).toHaveCount(0)
  })

  test('a maintainer without Editor can consult on the matching app; the browser cannot choose scope or reviewers', async ({ page, mock }, testInfo) => {
    await mock.console('caller', { personId: seed.me.id, role: 'Viewer' })
    await access(page, maintained.slug, { ...noAccess, canImprove: true })
    await page.goto(appPath(maintained))
    await page.getByRole('button', { name: 'AIで直す', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const intent = '一覧を担当者で絞り込む'
    await dialog.getByRole('textbox').fill(intent)
    await page.screenshot({ path: testInfo.outputPath('maintainer-start.png') })
    const turn = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/conversation-turns'))
    const write = await captureWrite(page, 'POST', drafts, () => dialog.getByRole('button', { name: '相談をはじめる' }).click())
    expect(write.body).toEqual({ kind: 'improvement', applicationStackId: maintained.slug, intent, title: maintained.name })
    expect((await turn).postDataJSON()).toEqual({ message: intent })
    await expect(page.getByTestId('improve-session')).toBeVisible()
  })

  test('an Editor can still propose on a shared app without Maintain', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Editor' })
    await page.goto(appPath(shared))
    await page.getByRole('button', { name: '直しを提案する', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox').fill('勤怠を月別に集計する')
    const write = await captureWrite(page, 'POST', drafts, () => dialog.getByRole('button', { name: '相談をはじめる' }).click())
    expect(write.body).toMatchObject({ kind: 'improvement', applicationStackId: shared.slug })
    await expect(page.getByTestId('improve-session')).toBeVisible()
  })

  test('a revoked running draft loses its conversation, including on reload, and can only stop the same run', async ({ page, request }, testInfo) => {
    const message = '見積の検索条件を保存する'
    const created = await request.post(drafts, { data: { kind: 'improvement', applicationStackId: maintained.slug, intent: message, title: maintained.name } })
    expect(created.status()).toBe(201)
    const id = (await created.json()).id as string
    const draftPath = `${drafts}/${id}`
    const draft = await (await request.get(draftPath)).json()
    const startedAt = '2026-11-13T00:00:00Z'
    const runId = 'run-active'
    const writes: string[] = []
    let denied = false
    await page.route(`**${draftPath}`, (route) => denied
      ? route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'Not found' } } })
      : route.fulfill({ json: {
        ...draft, scopedAI: true,
        conversationTurns: [{ id: 'turn-1', kind: 'conversation', userMessage: message, status: 'succeeded', startedAt, devWorkspaceId: 'ws-1' }],
        implementationRuns: [{ id: runId, status: 'running', startedAt, devWorkspaceId: '', tasks: [], taskIds: [] }],
      } }))
    const cancel = `${draftPath}/implementation-runs/${runId}/cancel`
    await page.route(`**${cancel}`, (route) => route.fulfill({ status: 204 }))
    page.on('request', (request) => { if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname) })
    await page.goto(`/-/improve/${id}`)
    await expect(page.getByRole('log')).toContainText(message)
    const stop = page.getByRole('button', { name: 'この実行を停止する' })
    await expect(stop).toBeVisible()
    await withExpectedFailures([{ method: 'GET', path: draftPath, status: 404, count: 2, reason: 'active poll and subsequent reload both deny access' }], async () => {
      denied = true
      await expect(page.getByTestId('improve-session')).toHaveCount(0, { timeout: 8_000 })
      await expect(page.getByText(message)).toHaveCount(0)
      await page.reload()
      await expect(stop).toBeVisible()
    })
    await expect(page.getByText(message)).toHaveCount(0)
    await expect(page.getByTestId('improve-session')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('revoked-stop-only.png') })
    await stop.click()
    await expect(page.getByText('停止を受け付けました。')).toBeVisible()
    expect(writes).toEqual([cancel])
  })
})
