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
  test('sending a suggestion clears only a matching reply draft', async ({ page, mock }) => {
    await page.goto(appPath(maintained))
    await page.getByTestId('improve-with-ai').click()
    await page.getByRole('dialog').getByRole('textbox').fill('見積を日別で絞り込む')
    await page.getByRole('button', { name: '相談をはじめる' }).click()
    await expect(page.getByTestId('improve-session')).toBeVisible()
    await mock.advance()
    await mock.advance()
    const reply = page.locator('#build-reply')
    const suggestion = '日付の範囲で絞り込みたい'
    const chip = page.getByRole('button', { name: suggestion, exact: true })
    await expect(chip).toBeVisible({ timeout: 15_000 })
    await reply.fill(`  ${suggestion}  `)
    await chip.click()
    await expect(page.getByRole('log')).toContainText(suggestion)
    await expect(reply).toHaveValue('')
    await mock.advance()
    const other = page.getByRole('button', { name: '別の直しかたも見たい' })
    await expect(other).toBeVisible({ timeout: 10_000 })
    await page.getByRole('link', { name: '「見積作成」へ戻る' }).click()
    await expect(page).toHaveURL(appPath(maintained))
    await page.goBack()
    await expect(other).toBeVisible()
    await expect(reply).toHaveValue('')
    const draft = '月末の見積だけ表示'
    await reply.fill(draft)
    const turn = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/conversation-turns'))
    await other.click()
    expect((await turn).request().postDataJSON()).toEqual({ message: '別の直しかたも見たい' })
    await expect(reply).toHaveValue(draft)
    await mock.advance()
    await expect(reply).toBeEnabled({ timeout: 10_000 })
    await page.getByRole('link', { name: '「見積作成」へ戻る' }).click()
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(reply).toHaveValue(draft)
    await expect(reply).toBeFocused()
  })

  test('short improvement conversations keep the transcript and long reply visible on rotation', async ({ page, mock }) => {
    await page.goto(appPath(maintained))
    await page.getByTestId('improve-with-ai').click()
    await page.getByRole('dialog').getByRole('textbox').fill('見積を日別で絞り込む')
    await page.getByRole('button', { name: '相談をはじめる' }).click()
    await expect(page.getByTestId('improve-session')).toBeVisible()
    await mock.advance()
    await mock.advance()
    await expect(page.getByRole('button', { name: '状態で絞り込みたい' })).toBeVisible({ timeout: 15_000 })
    const input = page.locator('#build-reply')
    const send = page.getByRole('button', { name: '送信', exact: true })
    await page.setViewportSize({ width: 1280, height: 860 })
    const wrapped = '備品'.repeat(32)
    await input.fill(wrapped)
    const wideHeight = await input.evaluate(el => el.clientHeight)
    await page.setViewportSize({ width: 320, height: 640 })
    await expect.poll(() => input.evaluate(el => el.clientHeight)).toBeGreaterThan(wideHeight)
    await expect.poll(() => input.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0)
    await page.getByRole('tab', { name: '直しているもの' }).click()
    await expect(input).toBeHidden()
    await page.setViewportSize({ width: 1280, height: 860 })
    await expect.poll(() => input.evaluate(el => el.clientHeight)).toBe(wideHeight)
    await expect(input).toHaveValue(wrapped)
    await page.setViewportSize({ width: 320, height: 640 })
    await page.getByRole('tab', { name: '会話' }).click()
    await expect.poll(() => input.evaluate(el => el.clientHeight)).toBeGreaterThan(wideHeight)
    const long = '字'.repeat(4001)
    await input.fill(long)
    for (const [width, height] of [[320, 480], [640, 320], [480, 320]] as const) {
      await page.setViewportSize({ width, height })
      await expect(page.getByRole('log')).toBeInViewport()
      await expect(input).toBeInViewport({ ratio: 1 })
      await expect(send).toBeInViewport({ ratio: 1 })
      await expect(input).toHaveValue(long)
      await expect(send).toBeDisabled()
    }
    await page.setViewportSize({ width: 320, height: 480 })
    await input.press('Shift+Tab')
    const last = page.getByRole('button', { name: '日付の範囲で絞り込みたい' })
    await expect(last).toBeFocused()
    await expect(last).toBeInViewport({ ratio: 1 })
    await input.fill('日付の範囲で絞り込みたい')
    await page.getByRole('tab', { name: '直しているもの' }).click()
    await page.getByRole('link', { name: '「見積作成」へ戻る' }).click()
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(page.getByRole('tab', { name: '会話' })).toHaveAttribute('aria-selected', 'true')
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('日付の範囲で絞り込みたい')
    await send.click()
    await expect(input).toHaveValue('')
    await expect(input).toBeDisabled()
    await mock.advance()
    await expect(input).toBeFocused({ timeout: 10_000 })
    await page.keyboard.insertText('月末の見積だけ表示')
    await expect(input).toHaveValue('月末の見積だけ表示')
    await input.press('Enter')
    await expect(input).toBeDisabled()
    const artifact = page.getByRole('tab', { name: '直しているもの' })
    await artifact.click()
    await mock.advance()
    await expect(input).toBeEnabled({ timeout: 10_000 })
    await expect(artifact).toBeFocused()
  })

  test('landscape keyboard submission reveals the failed check and retry without leaving the input', async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 320 })
    await page.goto(appPath(maintained))
    await page.getByTestId('improve-with-ai').click()
    const dialog = page.getByRole('dialog')
    const input = dialog.getByRole('textbox')
    await input.fill('店舗ごとの月別集計')
    await page.route(`**${drafts}`, route => route.fulfill({ json: { unexpected: true } }), { times: 1 })
    await input.press('Control+Enter')
    await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('button', { name: '再確認して相談をはじめる' })).toBeInViewport({ ratio: 1 })
    await expect(input).toBeFocused()
    await expect(input).toBeInViewport({ ratio: 1 })
  })

  test('retrying an unavailable session check keeps the request and sends only the corrected text', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await page.goto(appPath(maintained))
    await page.getByTestId('improve-with-ai').click()
    const dialog = page.getByRole('dialog')
    const input = dialog.getByRole('textbox')
    await input.fill('店舗別の集計')
    const sent: string[] = []
    page.on('request', req => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === drafts) sent.push(req.postDataJSON().intent)
    })
    await page.route(`**${drafts}`, async route => {
      if (route.request().method() === 'GET') await route.fulfill({ json: { unexpected: true } })
      else await route.continue()
    }, { times: 2 })
    await dialog.getByRole('button', { name: '相談をはじめる' }).click()
    const retry = dialog.getByRole('button', { name: '再確認して相談をはじめる' })
    await expect(retry).toBeFocused()
    await expect(dialog.getByRole('alert')).toContainText('依頼文はまだ送信されていません')
    await input.fill('店舗ごとの月別集計')
    await input.press('Control+Enter')
    await expect(retry).toBeEnabled()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('店舗ごとの月別集計')
    expect(sent).toEqual([])
    await retry.click()
    await expect(page.getByTestId('improve-session')).toBeVisible()
    expect(sent).toEqual(['店舗ごとの月別集計'])
  })

  test('an open improvement dialog detects a session started elsewhere before sending', async ({ page, request }) => {
    await page.goto(appPath(maintained))
    await page.getByTestId('improve-with-ai').click()
    const input = page.getByRole('textbox', { name: 'どこを直しますか？' })
    await input.fill('一覧を部署で絞り込む')
    await page.route(`**${drafts}`, route => route.fulfill({ json: { unexpected: true } }), { times: 1 })
    await input.press('Control+Enter')
    const failed = page.getByRole('dialog').getByText(/進行中の相談を確認できませんでした/)
    await expect(failed).toBeVisible()
    await expect(input).toHaveValue('一覧を部署で絞り込む')
    const other = await request.post(drafts, { data: {
      kind: 'improvement', applicationStackId: maintained.slug, title: maintained.name, intent: '別タブで先に開始',
    } })
    expect(other.status()).toBe(201)
    const id = (await other.json()).id
    const writes: string[] = []
    page.on('request', req => {
      if (req.method() === 'POST' && new URL(req.url()).pathname.startsWith(drafts)) writes.push(req.url())
    })
    await input.press('Control+Enter')
    const resume = page.getByRole('button', { name: '続きから直す' })
    await expect(resume).toBeVisible()
    await expect(failed).toHaveCount(0)
    await expect(input).toHaveValue('一覧を部署で絞り込む')
    await expect(input).toBeFocused()
    await expect(page.getByRole('button', { name: '相談をはじめる' })).toBeDisabled()
    await resume.click()
    await page.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page).toHaveURL(`/-/improve/${id}`)
    expect(writes).toEqual([])
  })

  test('improvement entry accepts typing immediately and appends to a restored request', async ({ page }) => {
    await page.goto(appPath(maintained))
    const open = page.getByTestId('improve-with-ai')
    const input = page.getByRole('textbox', { name: 'どこを直しますか？' })
    await open.focus()
    await page.keyboard.press('Enter')
    await expect(input).toBeFocused()
    await page.keyboard.insertText('日付を追加')
    await page.keyboard.press('Escape')
    await expect(open).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(input).toBeFocused()
    await page.keyboard.insertText('してください')
    await expect(input).toHaveValue('日付を追加してください')
  })

  test('cancelling resume keeps the edited comment request and confirming returns to the existing conversation', async ({ page }) => {
    const path = appPath(maintained)
    await page.goto(path)
    await page.getByTestId('improve-with-ai').click()
    const input = page.getByRole('textbox', { name: 'どこを直しますか？' })
    await input.fill('見積の発行日を表示したい')
    await page.getByRole('button', { name: '相談をはじめる' }).click()
    await expect(page.getByTestId('improve-session')).toBeVisible()
    const session = page.url()
    await page.goto(path)
    const writes: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith(drafts)) writes.push(request.url())
    })
    await page.getByRole('button', { name: 'これを AIで直す', exact: true }).first().click()
    const resume = page.getByRole('button', { name: '続きから直す' })
    await expect(resume).toBeVisible()
    await expect(resume).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.getByRole('button', { name: 'これを AIで直す', exact: true }).first().click()
    await expect(resume).toBeFocused()
    const edited = '別の依頼：発行日の並び替え'
    await input.fill(edited)
    await resume.click()
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(page).toHaveURL(path)
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(edited)
    await resume.click()
    await page.getByRole('button', { name: '保存せずに移動' }).click()
    await expect(page).toHaveURL(session)
    await expect(page.getByRole('log')).toContainText('見積の発行日を表示したい')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect(writes).toEqual([])
  })

  test('Back protects edited improvement requests and only discards on confirmed navigation', async ({ page }) => {
    const path = appPath(maintained)
    await page.goto(`${path}/-/settings`)
    await page.getByRole('link', { name: '概要', exact: true }).click()
    const input = page.getByRole('textbox', { name: 'どこを直しますか？' })
    const comment = page.getByRole('button', { name: 'これを AIで直す', exact: true }).first()
    const standard = page.getByTestId('improve-with-ai')
    for (const action of [comment, standard]) {
      await action.click()
      await input.fill('部署名を追加')
      await page.goBack()
      await page.getByRole('button', { name: '入力を続ける' }).click()
      await expect(input).toBeFocused()
      await expect(input).toHaveValue('部署名を追加')
      await page.goBack()
      await page.getByRole('button', { name: '保存せずに移動' }).click()
      await expect(page).toHaveURL(`${path}/-/settings`)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await page.goForward()
      await expect(page).toHaveURL(path)
      await expect(page.getByRole('dialog')).toHaveCount(0)
    }
    await standard.click()
    await expect(input).toHaveValue('')
  })

  test('comment improvement asks before discarding edits and keeps requests separate', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(appPath(maintained))
    const actions = page.getByRole('button', { name: 'これを AIで直す', exact: true })
    const input = page.getByRole('textbox', { name: 'どこを直しますか？' })
    await actions.first().click()
    const original = await input.inputValue()
    await expect(input).toBeFocused()
    await page.keyboard.insertText('（追記）')
    await expect(input).toHaveValue(original + '（追記）')
    const edited = '検索画面に部署名を表示したい'
    await input.fill(edited)
    await input.press('Escape')
    await page.getByRole('button', { name: '入力を続ける' }).click()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(edited)
    await page.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await page.getByRole('button', { name: '変更を破棄して閉じる' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await actions.nth(1).click()
    await expect(input).not.toHaveValue(original)
    await expect(input).not.toHaveValue(edited)
    await input.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await actions.first().click()
    await expect(input).toHaveValue(original)
    await input.fill(edited)
    const write = await captureWrite(page, 'POST', drafts, () => page.getByRole('button', { name: '相談をはじめる' }).click())
    expect(write.body).toMatchObject({ intent: edited })
    await expect(page.getByTestId('improve-session')).toBeVisible()
  })

  test('the improvement opening keeps the full paste and sends exactly 4000 Unicode characters', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(appPath(maintained))
    const open = page.getByTestId('improve-with-ai')
    await open.click()
    const dialog = page.getByRole('dialog')
    const field = dialog.getByRole('textbox')
    const submit = dialog.getByRole('button', { name: '相談をはじめる' })
    const message = '字'.repeat(3998) + '\n𠮷'
    await field.fill(message + '末')
    await field.press('Control+Enter')
    await expect(field).toHaveValue(message + '末')
    await expect(field).toHaveAccessibleDescription(/あと 1 字/)
    await expect(submit).toBeDisabled()
    await field.press('Escape')
    await open.click()
    await expect(field).toHaveValue(message + '末')
    await field.fill(message)
    await expect(submit).toBeEnabled()
    const turn = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/conversation-turns'))
    const write = await captureWrite(page, 'POST', drafts, () => field.press('Control+Enter'))
    expect(write.body).toMatchObject({ intent: message })
    expect((await turn).postDataJSON()).toEqual({ message })
    await expect(page.getByTestId('improve-session')).toBeVisible()
  })

  test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }) })

  for (const scenario of [
    { name: 'Console only', personId: seed.me.id, role: 'Viewer', app: maintained, capabilities: noAccess, reason: 'このアプリでは「AIで直す」を利用できません' },
    { name: 'Propose only', personId: 'p-kobayashi', role: 'Editor', app: shared, capabilities: noAccess, reason: 'このアプリへの提案には、プロジェクトの開発権限が必要です' },
  ]) {
    test(`${scenario.name} cannot start a scoped improvement`, async ({ page, mock }, testInfo) => {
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
      if (scenario.name === 'Console only') {
        // Maintaining the listing grants no operation: no データ tab and no env editor either.
        await expect(page.getByRole('link', { name: 'データ', exact: true })).toHaveCount(0)
        await page.goto(`${appPath(scenario.app)}/-/settings`)
        await expect(page.locator('#env')).toBeVisible()
        await expect(page.getByRole('form', { name: '追加する設定値' })).toHaveCount(0)
      }
      expect(starts).toEqual([])
      await page.screenshot({ path: testInfo.outputPath('access-mismatch.png') })
    })
  }

  test('Platform only: an assigned Viewer who does not maintain the listing improves, edits env and reads data from the intro page', async ({ page, mock }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    await mock.platform('adoption', { developer: { app: shared.slug, personId: 'p-kobayashi' } })
    const consoleWrites: string[] = []
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (request.method() !== 'GET' && path.startsWith('/api/console/')) consoleWrites.push(path)
    })
    await page.goto(appPath(shared))
    await expect(page.getByRole('heading', { name: shared.name, level: 1 })).toBeVisible()
    // The intro page stays the intro page: no tabs, no sharing, no hint to become a maintainer.
    await expect(page.getByRole('navigation', { name: 'アプリのページ' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '共有', exact: true })).toHaveCount(0)
    await expect(page.getByText('担当者への登録', { exact: false })).toHaveCount(0)
    const operations = page.getByTestId('operations-panel')
    await expect(operations.getByRole('link', { name: '設定値' })).toBeVisible()
    await expect(operations.getByTestId('env-table')).toHaveCount(0)
    await expect(page.getByTestId('improve-with-ai')).toHaveCount(1)
    await page.screenshot({ path: testInfo.outputPath('platform-only.png'), fullPage: true })
    await operations.getByRole('link', { name: '設定値' }).click()
    await expect(operations.getByTestId('env-table')).toBeVisible()
    await expect(operations.getByRole('form', { name: '追加する設定値' })).toBeVisible()
    await operations.getByRole('link', { name: 'データ', exact: true }).click()
    await expect(operations.getByRole('heading', { name: 'データ', exact: true })).toBeVisible()
    await expect(operations.getByText('ノートPC', { exact: true }).filter({ visible: true })).toBeVisible()
    await page.getByTestId('improve-with-ai').click()
    const dialog = page.getByRole('dialog')
    const intent = '勤怠を月別に集計する'
    await dialog.getByRole('textbox').fill(intent)
    const write = await captureWrite(page, 'POST', drafts, () => dialog.getByRole('button', { name: '相談をはじめる' }).click())
    expect(write.body).toEqual({ kind: 'improvement', applicationStackId: shared.slug, intent, title: shared.name })
    await expect(page.getByTestId('improve-session')).toBeVisible()
    // Nothing on the Console side changed: no share, owner, contribution or access request write.
    expect(consoleWrites.filter((path) => !/\/comments\/seen$/.test(path))).toEqual([])
  })

  test('revoking the assignment removes AI, env and data from the intro page on the next read, with nothing left behind', async ({ page, mock }, testInfo) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    await mock.platform('adoption', { developer: { app: shared.slug, personId: 'p-kobayashi' } })
    await page.goto(appPath(shared))
    const operations = page.getByTestId('operations-panel')
    await operations.getByRole('link', { name: '設定値' }).click()
    await expect(operations.getByTestId('env-table')).toBeVisible()
    await expect(page.getByTestId('improve-with-ai')).toBeVisible()
    await mock.platform('adoption', { developer: null })
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === `${drafts}/capabilities`)
    await page.reload()
    await expect(page.getByRole('heading', { name: shared.name, level: 1 })).toBeVisible()
    expect(await (await read).json()).toEqual(noAccess)
    await expect(page.getByTestId('improve-with-ai')).toHaveCount(0)
    await expect(operations).toHaveCount(0)
    await expect(page.getByTestId('env-table')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('platform-revoked.png') })
  })

  test('a reader with neither assignment has no development action', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === `${drafts}/capabilities`)
    await page.goto(appPath(shared))
    expect(await (await read).json()).toEqual(noAccess)
    await expect(page.getByRole('heading', { name: shared.name, level: 1 })).toBeVisible()
    await expect(page.getByTestId('improve-with-ai')).toHaveCount(0)
    await expect(page.getByTestId('operations-panel')).toHaveCount(0)
    await expect(page.getByTestId('env-table')).toHaveCount(0)
  })

  test('both: an assigned maintainer without Editor consults on the matching app and gets data and env; the browser cannot choose scope or reviewers', async ({ page, mock }, testInfo) => {
    await mock.console('caller', { personId: seed.me.id, role: 'Viewer' })
    await mock.platform('adoption', { developer: { app: maintained.slug, personId: seed.me.id } })
    await page.goto(`${appPath(maintained)}/-/settings`)
    await expect(page.getByRole('form', { name: '追加する設定値' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'データ', exact: true })).toBeVisible()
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

  test('first URL: the creator who manages a finished scoped app prepares one sign-in URL, accepted first and working only once served', async ({ page, request, mock }, testInfo) => {
    await mock.console('caller', { personId: seed.me.id, role: 'Viewer' })
    await mock.platform('role', { role: 'Viewer' })
    await mock.platform('adoption', { developer: { app: maintained.slug, personId: seed.me.id } })
    // A scoped AI creation leaves its app without any publish.
    await mock.platform('unpublish', { app: maintained.slug })
    const created = await request.post(drafts, { data: { kind: 'improvement', applicationStackId: maintained.slug, intent: '見積を管理する', title: maintained.name } })
    expect(created.status()).toBe(201)
    const id = (await created.json()).id as string
    const draftPath = `${drafts}/${id}`
    const { kind: _kind, ...draft } = await (await request.get(draftPath)).json()
    // The same app as this scoped creation made it: its application and stack, first implementation done.
    const scopedDraft = {
      ...draft, scopedAI: true, phase: 'created', createdApplicationId: maintained.slug, createdApplicationStackId: maintained.slug, conversationTurns: [],
      implementationRuns: [{ id: 'initial', status: 'succeeded', taskIds: ['first'], startedAt: '2026-11-13T00:00:00Z', devWorkspaceId: '', tasks: [{ id: 'first', title: '見積一覧', status: 'done' }] }],
    }
    await page.route(`**${draftPath}`, (route) => route.fulfill({ json: scopedDraft }))
    await page.route((url) => url.pathname === drafts, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      const response = await route.fetch()
      const list = await response.json()
      return route.fulfill({ response, json: { ...list, data: list.data.map((row: { id: string }) => row.id === id ? scopedDraft : row) } })
    })
    const publishes = `/api/v1/projects/${seed.projectId}/publishes`
    const sent: string[] = []
    page.on('request', (sentRequest) => { if (sentRequest.method() === 'POST' && new URL(sentRequest.url()).pathname === publishes) sent.push(sentRequest.url()) })
    await page.goto(`/-/build/${id}`)
    const firstUrl = page.getByTestId('first-url')
    await expect(firstUrl).toHaveAttribute('data-state', 'offer')
    await expect(page.getByTestId('build-state')).toHaveText('未公開')
    expect(sent).toEqual([])
    await page.screenshot({ path: testInfo.outputPath('first-url-offer.png') })
    const write = await captureWrite(page, 'POST', publishes, () => page.getByRole('button', { name: 'URLを用意する', exact: true }).click())
    expect(write.body).toMatchObject({
      applicationId: maintained.slug, branchId: 'production', destination: { type: 'gateway' }, customDomain: `${seed.projectId}.appthrust.test`,
      hostnamePattern: 'wildcard', subdomain: maintained.slug, access: { mode: 'Authenticated' },
      // The header and the body carry the same key.
      idempotencyKey: write.request.headers()['idempotency-key'],
    })
    // Accepted is not working: no link until the publish is served with sign-in applied.
    await expect(firstUrl).toHaveAttribute('data-state', /^(accepted|preparing)$/)
    await expect(page.getByRole('link', { name: 'URLを開く' })).toHaveCount(0)
    await expect(page.getByTestId('build-state')).toHaveText('未公開')
    await page.screenshot({ path: testInfo.outputPath('first-url-accepted.png') })
    // Working only once the inventory shows it served, its running access check passed and sign-in applied.
    await expect(firstUrl).toHaveAttribute('data-state', 'ready', { timeout: 15_000 })
    await expect(page.getByRole('link', { name: 'URLを開く' })).toHaveAttribute('href', `https://${maintained.slug}.${seed.projectId}.appthrust.test/`)
    await expect(page.getByTestId('build-state')).toHaveText('サインインで利用可')
    await expect(page.getByText('アプリは未公開です', { exact: false })).toHaveCount(0)
    // The side panel says the same: the ladder ends at the sign-in URL, and the preview is labelled only as a preview.
    const artifact = page.locator('#build-artifact')
    await expect(artifact.getByRole('heading', { name: 'アプリができました', exact: true })).toHaveCount(1)
    await expect(artifact.getByText('アプリを作っています', { exact: true })).toHaveCount(0)
    await expect(artifact.getByText('公開準備', { exact: true })).toHaveCount(0)
    await expect(artifact.getByText('公開するまで、ほかの人の画面には出ません', { exact: false })).toHaveCount(0)
    await expect(artifact.getByTestId('preview-audience')).toHaveText('AI の作業用プレビューです。サインインで使えるURLとは別のものです。')
    await expect(page.getByRole('button', { name: 'URLを用意する', exact: true })).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('first-url-ready.png') })
    expect(sent).toHaveLength(1)
    // A stored access marker without proof of a conventional creation never runs a write on the app's page, and is dropped.
    const queued = `builder-console:create-access:${maintained.id}`
    await page.evaluate((name) => sessionStorage.setItem(name, 'pending'), queued)
    const accessWrites: string[] = []
    page.on('request', (sentRequest) => { if (sentRequest.method() === 'PUT' && /\/publishes\/[^/]+\/access$/.test(new URL(sentRequest.url()).pathname)) accessWrites.push(sentRequest.url()) })
    await page.goto(appPath(maintained))
    await expect(page.getByRole('heading', { name: maintained.name, level: 1 })).toBeVisible()
    await expect.poll(() => page.evaluate((name) => sessionStorage.getItem(name), queued)).toBeNull()
    expect(accessWrites).toEqual([])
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
