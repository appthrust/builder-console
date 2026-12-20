import type { Page, Request } from '@playwright/test'
import { captureWrite, expect, seed, test } from '../support/fixtures'

// 自分のアプリ → 「ほかのアプリで作業する」: a Viewer who cannot see 経費精算 (keihi, private to 山田) in the console
// but was given scoped development on its Platform Application chooses it by its Platform name and gets exactly
// the work the Platform allows on that stack: 「AIで直す」, the branch's 設定値 and the database's データ. Another
// stack, or the same one after the grant is revoked, shows none of it, and nothing is asked of the console.
const target = 'keihi'
const other = 'nippo'
const project = `/api/v1/projects/${seed.projectId}`
const drafts = `${project}/application-drafts`
const envPath = (app: string) => `${project}/applications/${app}/branches/production/components/${app}-web/env-vars`
const database = (app: string) => `${project}/databases/${app}-db/`

function watch(page: Page) {
  const seen: Request[] = []
  page.on('request', (request) => { seen.push(request) })
  const paths = (since: number, match: (path: string, method: string) => boolean) =>
    seen.slice(since).map((request) => [new URL(request.url()).pathname, request.method()] as const).filter(([path, method]) => match(path, method))
  return { mark: () => seen.length, paths }
}

async function choose(page: Page, app: string) {
  await page.getByRole('combobox', { name: '作業するアプリ', exact: true }).click()
  await page.getByRole('option', { name: app, exact: true }).click()
  await expect(page).toHaveURL(`/mine?stack=${app}`)
}

test.describe('Operations on a Platform app outside the console @mock @story @ja', () => {
  test.beforeEach(async ({ mock }) => {
    await mock.console('caller', { personId: 'p-kobayashi', role: 'Viewer' })
    await mock.platform('adoption', { developer: { app: target, personId: 'p-kobayashi' } })
  })

  test('a failed list refresh cannot confirm an empty problem or ownership list', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto('/mine?status=problem')
    const none = page.getByText('問題ありのアプリはありません', { exact: true })
    const unassigned = page.getByText('コンソールに担当アプリの登録はありません。', { exact: true })
    await expect(none).toBeVisible()
    const mine = (url: URL) => url.pathname === '/api/console/apps' && url.searchParams.get('scope') === 'mine'
    await page.route(mine, route => route.fulfill({ json: { unexpected: true } }))
    const retry = page.getByRole('button', { name: '再読み込み', exact: true })
    await expect(retry).toBeVisible({ timeout: 12_000 })
    await expect(none).toHaveCount(0)
    await page.getByRole('link', { name: 'すべて見る' }).click()
    await expect(page).toHaveURL('/mine')
    await expect(retry).toBeVisible()
    await expect(unassigned).toHaveCount(0)
    await page.unroute(mine)
    await retry.click()
    await expect(unassigned).toBeVisible()
    await page.goBack()
    await expect(none).toBeVisible()
  })

  test('a failed status read shows one retry and no all-clear until recovery', async ({ page }) => {
    const stacks = `${project}/application-stacks`
    await page.route(`**${stacks}`, route => route.fulfill({ json: { unexpected: true } }))
    await page.goto('/mine?status=problem')
    const none = page.getByText('問題ありのアプリはありません', { exact: true })
    await expect(page.getByText('アプリの状態を確認できませんでした。', { exact: true })).toBeVisible()
    await expect(none).toHaveCount(0)
    await page.unroute(`**${stacks}`)
    await page.getByRole('button', { name: '再読み込み', exact: true }).click()
    await expect(none).toBeVisible()
  })

  test('unknown filter and tool values preserve the valid parts of a mine link', async ({ page }) => {
    const requests = watch(page)
    await page.goto(`/mine?status=all&stack=${target}&tool=logs`)
    const panel = page.getByRole('region', { name: `${target}の作業`, exact: true })
    await expect(panel.getByRole('link', { name: '設定値' })).toBeVisible()
    await expect(panel.getByRole('link', { name: 'データ' })).toBeVisible()
    expect(requests.paths(0, path => path === envPath(target) || path.startsWith(database(target)))).toEqual([])

    await page.goto('/mine?status=problem&tool=logs')
    await expect(page.getByText('問題ありのアプリはありません', { exact: true })).toBeVisible()
    await page.getByRole('link', { name: 'すべて見る', exact: true }).click()
    await expect(page).toHaveURL('/mine')
    await expect(page.getByRole('combobox', { name: '作業するアプリ' })).toBeVisible()
  })

  test('a non-owner works on the chosen stack only; another stack and a revoked grant show nothing of it', async ({ page, mock }, testInfo) => {
    const requests = watch(page)
    await page.goto('/')
    await page.getByRole('navigation', { name: 'メインメニュー' }).getByRole('link', { name: '自分のアプリ', exact: true }).click()
    await expect(page).toHaveURL('/mine')
    // The page is still the person's own list (empty here), with the other apps offered below it.
    await expect(page.getByRole('heading', { level: 1, name: '自分のアプリ', exact: true })).toBeVisible()
    await expect(page.getByText('アプリを作るには、管理者に「作れる人」への追加を依頼してください。')).toBeVisible()
    await expect(page.getByTestId('operations-panel')).toHaveCount(0)

    await choose(page, target)
    const panel = page.getByRole('region', { name: `${target}の作業`, exact: true })
    await expect(panel.getByTestId('improve-with-ai')).toBeVisible()
    const env = panel.getByRole('region', { name: '設定値', exact: true })
    const data = panel.getByRole('region', { name: 'データ', exact: true })
    await expect(panel.getByRole('link', { name: 'データ', exact: true })).toBeVisible()
    expect(requests.paths(0, (path) => path === envPath(target) || path.startsWith(database(target)))).toEqual([])
    await page.screenshot({ path: testInfo.outputPath('operations-granted.png'), fullPage: true })
    await panel.getByRole('link', { name: '設定値' }).click()
    await expect(env.getByTestId('env-table')).toBeVisible()

    // 設定値 is written to exactly this stack's Application, branch and web component.
    const adding = env.getByRole('form', { name: '追加する設定値', exact: true })
    await adding.getByLabel('名前', { exact: true }).fill('FEATURE_FLAG')
    await adding.getByLabel('値', { exact: true }).fill('on')
    await adding.getByRole('button', { name: '追加', exact: true }).click()
    const saved = await captureWrite(page, 'PUT', envPath(target), () => env.getByRole('button', { name: '保存', exact: true }).click())
    expect(saved.body).toEqual({ variables: expect.arrayContaining([{ key: 'FEATURE_FLAG', value: 'on', sensitive: false }]) })
    await expect(env.getByRole('status')).toHaveText('保存しました。')

    // A data link stays on this page and this stack.
    await panel.getByRole('link', { name: 'データ', exact: true }).click()
    await expect(data.getByRole('table')).toContainText('ノートPC')
    await expect(data.getByRole('button', { name: '行を追加', exact: true })).toBeVisible()
    await page.goto(`/mine?stack=${target}&table=public.products&row=1`)
    await expect(page.getByRole('dialog')).toContainText('ノートPC')
    await page.keyboard.press('Escape')
    await expect(page).toHaveURL(`/mine?stack=${target}&table=public.products`)

    // Another stack without a grant: nothing of the first one, and nothing is read for this one.
    let since = requests.mark()
    await choose(page, other)
    const otherPanel = page.getByRole('region', { name: `${other}の作業`, exact: true })
    await expect(otherPanel).toContainText('このアプリで任されている作業はありません。')
    await expect(page.getByTestId('improve-with-ai')).toHaveCount(0)
    await expect(page.getByRole('region', { name: '設定値', exact: true })).toHaveCount(0)
    await expect(page.getByText('ノートPC')).toHaveCount(0)
    await expect(page.getByText('FEATURE_FLAG')).toHaveCount(0)
    expect(requests.paths(since, (path) => path === envPath(other) || path.startsWith(database(other)))).toEqual([])

    // The grant is revoked: coming back to the stack asks again and offers nothing, from no cached answer.
    await mock.platform('adoption', { developer: null })
    since = requests.mark()
    await choose(page, target)
    await expect(panel).toContainText('このアプリで任されている作業はありません。')
    await expect(panel.getByTestId('improve-with-ai')).toHaveCount(0)
    await expect(page.getByText('FEATURE_FLAG')).toHaveCount(0)
    await expect(page.getByText('ノートPC')).toHaveCount(0)
    expect(requests.paths(since, (path) => path === `${project}/applications/${target}/authority/explanation`)).not.toEqual([])
    expect(requests.paths(since, (path) => path === envPath(target) || path.startsWith(database(target)))).toEqual([])
    await page.screenshot({ path: testInfo.outputPath('operations-revoked.png'), fullPage: true })

    // Nothing was asked of the console: no contribution, sharing, ownership or access request.
    expect(requests.paths(0, (path, method) => path.startsWith('/api/console/') && method !== 'GET')).toEqual([])
  })

  test('「AIで直す」 starts a scoped improvement on the chosen stack', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/mine?stack=${target}`)
    const panel = page.getByRole('region', { name: `${target}の作業`, exact: true })
    await panel.getByTestId('improve-with-ai').click()
    const dialog = page.getByRole('dialog')
    const intent = '申請の一覧を月別に並べる'
    await dialog.getByRole('textbox').fill(intent)
    await page.screenshot({ path: testInfo.outputPath('operations-ai-mobile.png') })
    const turn = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/conversation-turns'))
    const write = await captureWrite(page, 'POST', drafts, () => dialog.getByRole('button', { name: '相談をはじめる' }).click())
    expect(write.body).toEqual({ kind: 'improvement', applicationStackId: target, intent, title: target })
    expect((await turn).postDataJSON()).toEqual({ message: intent })
    await expect(page.getByTestId('improve-session')).toBeVisible()
  })
})
