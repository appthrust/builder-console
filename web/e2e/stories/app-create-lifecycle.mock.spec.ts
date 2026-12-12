import type { Page, Request } from '@playwright/test'
import { textJa as createText } from '../../src/features/create/copy'
import { captureWrite, expect, seed, test, withExpectedFailures } from '../support/fixtures'
import { openCreateWizard, pickBusinessTemplate, waitForAppPage } from '../support/create-wizard'

// A 自分だけ ひな形 is launched through Platform's application lifecycle: the Console draft first, then one validated
// plan executed under an Idempotency-Key kept before it is sent. A lost answer is settled by sending that same request
// under that same key, never by looking for an app with the same name; a blocked or reloaded launch says where it is
// and goes on only when the user chooses to; a cancel clears nothing until Platform says it is cancelled. Someone
// without a group (where the Project does not require one) makes it, so no department is involved anywhere.

const LIFECYCLE = `/api/v1/projects/${seed.projectId}/application-lifecycle`
const EXECUTIONS = `${LIFECYCLE}/executions`
const displayName = '在庫管理'

/**
 * The creation writes the wizard sends, by operation (ids folded), in order: the Console app's, the lifecycle's, and
 * the older path's repository and stack creates (which must not happen). Name checks and the access write that follows
 * on the app page are not creation writes.
 */
function recordWrites(page: Page) {
  const writes: string[] = []
  const executes: Request[] = []
  page.on('request', (sent) => {
    const path = new URL(sent.url()).pathname
    if (sent.method() === 'GET') return
    const creation = path.startsWith(LIFECYCLE) || /^\/api\/console\/apps(\/|$)/.test(path) ||
      (sent.method() === 'POST' && /\/application-(source-repositories|stacks)$/.test(path))
    if (!creation) return
    if (sent.method() === 'POST' && path === EXECUTIONS) executes.push(sent)
    const operation = path
      .replace(/\/executions\/alc-[a-z0-9]+/, '/executions/{id}')
      .replace(/^\/api\/console\/apps\/[^/]+/, '/api/console/apps/{id}')
    writes.push(`${sent.method()} ${operation}`)
  })
  return { writes, executes }
}

/** 自分だけ, from the inventory ひな形, up to the confirmation (no group path is checked: none can be taken). */
async function reachPersonalConfirm(page: Page) {
  await openCreateWizard(page)
  await pickBusinessTemplate(page, 'biz-inventory-postgres')
  await expect(page.getByLabel(/^所属グループ/)).toHaveText(createText.personal.option)
  await page.getByRole('button', { name: '次へ', exact: true }).click()
  await expect(page.getByRole('heading', { name: '誰に見せますか？' })).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: '公開範囲', exact: true }).getByRole('radio', { name: /^自分だけ / })).toBeChecked()
  await page.getByRole('button', { name: '次へ', exact: true }).click()
  await expect(page.getByRole('heading', { name: '確認して作る', exact: true })).toBeVisible()
}

/** A reload asks before leaving the unfinished wizard; the story leaves. */
async function reloadWizard(page: Page) {
  const leave = (dialog: { accept(): Promise<void> }) => void dialog.accept()
  page.on('dialog', leave)
  await page.reload()
  page.off('dialog', leave)
  await expect(page.getByRole('heading', { name: '確認して作る', exact: true })).toBeVisible()
}

test.describe('A private app from a ひな形 through the application lifecycle @create', () => {
  test('a lost answer to the launch is resent under the same key after a reload, and the app is made once @mock @story', async ({ page, mock }, testInfo) => {
    // The wizard, a reload and two app-page loads.
    test.setTimeout(60_000)
    await mock.console('leave-groups')
    // The mock accepts the launch, then loses its answer once.
    await mock.platform('lifecycle', { dropAnswer: 'execute' })
    const { writes, executes } = recordWrites(page)
    await reachPersonalConfirm(page)

    const notice = page.getByTestId('create-launch')
    await withExpectedFailures([{
      method: 'POST', path: '/api/v1/projects/{projectId}/application-lifecycle/executions', status: 502, count: 1,
      reason: 'the mock accepts the launch and loses its answer once',
    }], async () => {
      await page.getByRole('button', { name: '作る', exact: true }).click()
      await expect(notice).toBeVisible()
    })
    // Not a failure to retry blindly: the same request goes again, and nothing is looked up by name.
    await expect(page.getByText(createText.launch.unknown.title, { exact: true })).toBeVisible()
    await expect(page.getByText(createText.launch.unknown.body, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '続きから作る', exact: true })).toBeEnabled()
    await page.screenshot({ path: testInfo.outputPath('launch-answer-lost.png'), fullPage: true })

    // The request and its key outlive the page.
    await reloadWizard(page)
    await expect(notice).toHaveAttribute('data-stage', 'unknown')
    const resent = await captureWrite(page, 'POST', EXECUTIONS, async () => {
      await page.getByRole('button', { name: '続きから作る', exact: true }).click()
    })

    await expect(page).toHaveURL(/\/-\/personal\/a-[0-9a-f]{8}$/)
    const app = { displayName, path: new URL(page.url()).pathname.slice(1) }
    await waitForAppPage(page, app)
    await expect(page.getByTestId('app-meta')).toContainText('所属グループなし')

    // Exactly the first request again, under its key.
    expect(executes).toHaveLength(2)
    const [first, second] = executes
    expect(second!.headers()['idempotency-key']).toBe(first!.headers()['idempotency-key']!)
    expect(resent.body).toEqual(first!.postDataJSON())
    const plan: unknown = first!.postDataJSON()
    expect(plan).toMatchObject({
      plan: {
        source: { template: { repository: 'appthrust/template-biz-inventory', ref: 'main' }, destination: { repositoryName: 'inventory', visibility: 'private' } },
        stack: { application: { name: 'inventory' }, source: { kind: 'application-source-repository' }, publish: { subdomain: 'inventory', access: { mode: 'Authenticated' } } },
        authorizer: 'builder-console',
      },
    })
    // One draft, one plan, one operation linked once and bound once; no repository or stack made by the console.
    expect(writes).toEqual([
      'POST /api/console/apps',
      `POST ${LIFECYCLE}/validations`,
      `POST ${EXECUTIONS}`,
      `POST ${EXECUTIONS}`,
      'PATCH /api/console/apps/{id}',
      'POST /api/console/apps/{id}/bind',
    ])
  })

  test('a blocked launch says so, keeps saying so after a reload, and goes on only when the user continues @mock @story', async ({ page, mock }, testInfo) => {
    test.setTimeout(60_000)
    await mock.console('leave-groups')
    await mock.platform('lifecycle', { holdAt: 'source', block: true })
    const { writes } = recordWrites(page)
    await reachPersonalConfirm(page)

    await page.getByRole('button', { name: '作る', exact: true }).click()
    const notice = page.getByTestId('create-launch')
    await expect(notice).toHaveAttribute('data-stage', 'blocked')
    await expect(page.getByText(createText.launch.blocked.title, { exact: true })).toBeVisible()
    await expect(page.getByTestId('create-launch-stage')).toHaveText(createText.launch.stageNow(createText.launch.stage.blocked))
    await expect(page.getByRole('button', { name: createText.launch.cancel, exact: true })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('launch-blocked.png'), fullPage: true })

    // A reload reads the operation by its id (never advancing it) and shows the same stop.
    const read = page.waitForResponse((response) => response.request().method() === 'GET' && /\/application-lifecycle\/executions\/alc-[a-z0-9]+$/.test(new URL(response.url()).pathname))
    await reloadWizard(page)
    expect((await read).status()).toBe(200)
    await expect(notice).toHaveAttribute('data-stage', 'blocked')
    await expect(page.getByText(createText.launch.blocked.title, { exact: true })).toBeVisible()

    // The cause is gone; the user chooses to go on.
    await mock.platform('lifecycle', {})
    await captureWrite(page, 'POST', /\/application-lifecycle\/executions\/alc-[a-z0-9]+\/resume$/, async () => {
      await page.getByRole('button', { name: '続きから作る', exact: true }).click()
    })
    await expect(page).toHaveURL(/\/-\/personal\/a-[0-9a-f]{8}$/)
    await waitForAppPage(page, { displayName, path: new URL(page.url()).pathname.slice(1) })
    expect(writes).toEqual([
      'POST /api/console/apps',
      `POST ${LIFECYCLE}/validations`,
      `POST ${EXECUTIONS}`,
      'PATCH /api/console/apps/{id}',
      `POST ${EXECUTIONS}/{id}/resume`,
      'POST /api/console/apps/{id}/bind',
    ])
  })

  test('cancelling asks first, then clears the launch and its draft only once Platform says it is cancelled @mock @story', async ({ page, mock }) => {
    test.setTimeout(60_000)
    await mock.console('leave-groups')
    await mock.platform('lifecycle', { holdAt: 'source', block: true })
    const { writes } = recordWrites(page)
    await reachPersonalConfirm(page)
    await page.getByRole('button', { name: '作る', exact: true }).click()
    await expect(page.getByTestId('create-launch')).toHaveAttribute('data-stage', 'blocked')

    await page.getByRole('button', { name: createText.launch.cancel, exact: true }).click()
    const confirm = page.getByRole('group', { name: createText.launch.cancel, exact: true })
    await expect(confirm).toContainText(createText.launch.cancelConfirm)
    // Changing one's mind sends nothing.
    await confirm.getByRole('button', { name: createText.launch.cancelNo, exact: true }).click()
    await expect(confirm).toHaveCount(0)
    await page.getByRole('button', { name: createText.launch.cancel, exact: true }).click()
    const removed = await captureWrite(page, 'DELETE', /^\/api\/console\/apps\/[^/]+$/, async () => {
      await page.getByRole('group', { name: createText.launch.cancel, exact: true }).getByRole('button', { name: createText.launch.cancelYes, exact: true }).click()
    })
    expect(new URL(removed.request.url()).pathname).toMatch(/^\/api\/console\/apps\/a-[0-9a-f]{8}$/)
    await expect(page.getByTestId('create-launch-cancelled')).toHaveText(createText.launch.cancelled.body)
    await expect(page.getByTestId('create-launch')).toHaveCount(0)
    // Nothing of it is kept: the next 作る starts a new launch.
    await expect(page.getByRole('button', { name: '作る', exact: true })).toBeEnabled()
    expect(writes).toEqual([
      'POST /api/console/apps',
      `POST ${LIFECYCLE}/validations`,
      `POST ${EXECUTIONS}`,
      'PATCH /api/console/apps/{id}',
      `POST ${EXECUTIONS}/{id}/cancel`,
      'DELETE /api/console/apps/{id}',
    ])
  })
})
