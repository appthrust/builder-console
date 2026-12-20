import { textJa as buildText } from '../../src/features/build/copy'
import { textJa as createText } from '../../src/features/create/copy'
import { captureWrite, expect, freeUrlNameChecks, seed, test, withExpectedFailures } from '../support/fixtures'
import { fillAppDetails, openCreateWizard, pickBusinessTemplate, pickImage, waitForAppPage } from '../support/create-wizard'

// Only members of a group create apps there, from every entry (APT-1128). A member chooses among their own groups.
// Where the Project requires a group, someone who belongs to no group cannot start any entry, and the mock refuses the
// writes like the server. Where a group is optional, they may still make a private app of their own (自分だけ) from a
// ひな形, at its reserved address; every other entry keeps needing a group.

const BUILD_SESSIONS = '/api/console/v1/build-sessions'
const headers = { connection: 'close' }

test.describe('Creating needs a group membership @create', () => {
  test('the top bar creates in the selected membership unless the displayed group is eligible @mock @story', async ({ page, mock }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    const create = page.getByRole('banner').getByRole('link', { name: '＋ 新しいアプリ' })
    await page.goto(`/${seed.groups.soumu.path}`)
    await expect(page.getByRole('button', { name: /表示中: 総務部/ })).toBeVisible()
    await create.click()
    await expect(page).toHaveURL(url => url.searchParams.get('group') === seed.groups.teamA.path)
    await withExpectedFailures([freeUrlNameChecks(1)], async () => {
      const checked = page.waitForResponse(response => {
        const url = new URL(response.url())
        return url.pathname === '/api/console/resolve' && url.searchParams.get('path') === `/${seed.groups.teamA.path}/inventory`
      })
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await expect(page.getByLabel(/^所属グループ/)).toHaveText(seed.groups.teamA.name)
      expect((await checked).status()).toBe(404)
    })

    await mock.console('caller', { personId: 'p-sato', role: 'Editor' })
    await page.goto(`/${seed.groups.teamA.path}`)
    await expect(create).toHaveAttribute('href', `/new?group=${encodeURIComponent(seed.groups.teamA.path)}`)
    await page.goto(`/${seed.groups.soumu.path}`)
    await expect(create).toHaveAttribute('href', `/new?group=${seed.groups.sales.path}`)
    await mock.console('leave-groups')
    await page.reload()
    await expect(create).toHaveAttribute('href', '/new')
  })

  test('a member chooses only among the groups they belong to, whatever group the link names @mock @story', async ({ page, request }, testInfo) => {
    // The server's rule: a group the caller does not belong to is refused, for a Console administrator too.
    const refused = await request.post('/api/console/apps', { headers, data: { displayName: 'Not mine', slug: 'not-mine', groupId: seed.groups.soumu.id } })
    expect(refused.status()).toBe(400)
    expect(await refused.json()).toMatchObject({ message: 'groupId must be one of your directory groups' })

    // 山田 (a Console administrator) belongs to 営業1課 only; the link asks for 総務部, which he only looks at.
    await page.goto(`/new?group=${seed.groups.soumu.path}`)
    await expect(page.getByRole('heading', { name: 'どんなアプリを作りますか？' })).toBeVisible()
    await expect(page.getByTestId('create-no-group')).toHaveCount(0)
    await expect(page.getByTestId('create-excel2app')).toHaveAttribute('href', '/-/excel2app')
    await page.screenshot({ path: testInfo.outputPath('new-app-member.png'), fullPage: true })
    const group = page.getByLabel(/^所属グループ/)
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await pickImage(page, 'ghcr.io/acme/demo:1.0.0')
      await expect(group).toHaveText(seed.groups.teamA.name)
      // Leaving the name field for the group checks the URL name is free; that check answers within this step.
      await fillAppDetails(page, { displayName: 'Group rule' })
      const nameChecked = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/console/resolve')
      await group.click()
      await expect(page.getByRole('option')).toHaveText([seed.groups.teamA.name])
      await page.keyboard.press('Escape')
      await nameChecked
    })
  })

  test('explicit sharing stays independent until the user restores owner tracking @mock @story', async ({ page, mock }) => {
    await mock.console('caller', { personId: 'p-sato', role: 'Editor' })
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(`/new?group=${seed.groups.teamA.path}`)
    const next = page.getByRole('button', { name: '次へ', exact: true })
    const preview = page.getByTestId('share-preview')
    const changeOwner = async (name: string) => {
      await page.getByRole('button', { name: '戻る', exact: true }).click()
      await page.getByLabel(/^所属グループ/).click()
      await page.getByRole('option', { name, exact: true }).click()
      await next.click()
    }
    // Initial blur and Next, then blur, owner change and Next for each switch, plus the restored share check.
    await withExpectedFailures([freeUrlNameChecks(2 + 3 + 1 + 3)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await next.click()
      const other = page.getByRole('checkbox', { name: '営業2課' })
      await other.click()
      await other.click()
      await changeOwner('営業2課')
      await expect(preview).toContainText('営業1課 に公開')
      await page.getByRole('button', { name: '所属グループ（営業2課）に合わせる' }).click()
      await expect(other).toBeChecked()
      await expect(page.getByRole('checkbox', { name: '営業1課' })).not.toBeChecked()
      await expect(preview).toContainText('営業2課 に公開')
      await page.reload()
      await expect(preview).toContainText('営業2課 に公開')
      await expect(next).toBeEnabled()
      await changeOwner('営業1課')
      await expect(preview).toContainText('営業1課 に公開')
      await expect(other).not.toBeChecked()
    })
  })

  test('membership is inherited downwards: a member of a parent group chooses it and every group below it @mock @story', async ({ page, mock }) => {
    // 佐藤 manages 営業本部 (and is a member of 営業企画部 below it); 総務部 is not hers.
    await mock.console('caller', { personId: 'p-sato', role: 'Editor' })
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await pickImage(page, 'ghcr.io/acme/demo:1.0.0')
      await fillAppDetails(page, { displayName: 'Group rule' })
      const nameChecked = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/console/resolve')
      await page.getByLabel(/^所属グループ/).click()
      await expect(page.getByRole('option')).toHaveText([seed.groups.sales.name, seed.groups.salesEast.name, seed.groups.teamA.name, '営業2課', seed.groups.planning.name])
      await nameChecked
    })
  })

  test('where a group is required, someone who belongs to no group can start no entry, and nothing is created @mock @story', async ({ page, request, mock }, testInfo) => {
    await mock.console('require-department', { required: true })
    await mock.console('leave-groups')
    const writes: string[] = []
    page.on('request', (sent) => {
      const path = new URL(sent.url()).pathname
      if (sent.method() !== 'GET' && !path.includes('/__mock/') && (path.endsWith('/application-drafts') || path === '/api/console/apps' || path === BUILD_SESSIONS)) writes.push(`${sent.method()} ${path}`)
    })

    await openCreateWizard(page)
    const notice = page.getByTestId('create-no-group')
    await expect(notice).toContainText(buildText.page.noGroup.title)
    await expect(notice).toContainText(buildText.page.noGroup.body)
    await expect(notice.getByRole('link', { name: buildText.page.noGroup.directory, exact: true })).toHaveAttribute('href', '/company')
    await page.getByLabel('やりたいことを書く', { exact: true }).fill('備品の貸し出しを記録したい')
    // AI, AI customization, business templates, existing code, Excel.
    await expect(page.getByRole('button', { name: 'AI と作る', exact: true })).toBeDisabled()
    const customize = page.getByRole('button', { name: 'AI でカスタマイズ', exact: true })
    await expect(customize.first()).toBeVisible()
    for (const button of await customize.all()) await expect(button).toBeDisabled()
    const templates = page.locator('[data-testid^="template-"]')
    await expect(templates.first()).toBeVisible()
    for (const template of await templates.all()) await expect(template).toBeDisabled()
    await expect(page.getByRole('button', { name: /作ったコードから/ })).toBeDisabled()
    await expect(page.getByTestId('create-excel2app')).toBeDisabled()
    await expect(page.getByTestId('create-excel2app')).not.toHaveAttribute('href', /./)
    // Framework template and container image.
    await page.getByRole('button', { name: '詳しい人向け', exact: true }).click()
    await expect(page.getByRole('button', { name: '空のアプリを選ぶ', exact: true })).toBeDisabled()
    await expect(page.getByLabel('コンテナイメージ', { exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'このイメージで次へ', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: '次へ', exact: true })).toBeDisabled()
    // The guidance stands once, not again under every entry.
    await expect(page.getByText(buildText.page.noGroup.body, { exact: true })).toHaveCount(1)
    // A full-page capture from the top keeps the sticky shell in place.
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: testInfo.outputPath('new-app-no-group.png'), fullPage: true })

    // The Excel page opened directly does not open its upload (which makes the draft).
    await page.goto('/-/excel2app')
    await expect(page.getByTestId('excel2app-no-group')).toContainText(buildText.page.noGroup.body)
    await expect(page.getByTestId('excel2app-drop')).toHaveCount(0)
    expect(writes).toEqual([])

    // The server's rules, as another client would meet them: no app and no AI session in any group.
    const app = await request.post('/api/console/apps', { headers, data: { displayName: 'No group', slug: 'no-group', groupId: seed.groups.teamA.id } })
    expect(app.status()).toBe(400)
    const personal = await request.post('/api/console/apps', { headers, data: { displayName: 'No group', slug: 'no-group' } })
    expect(personal.status()).toBe(400)
    expect(await personal.json()).toMatchObject({ error: 'department_required' })
    const session = await request.post(BUILD_SESSIONS, { headers: { ...headers, 'Idempotency-Key': `story-${crypto.randomUUID()}` }, data: { kind: 'new-app', groupId: seed.groups.teamA.id, intent: '備品の貸し出しを記録したい', locale: 'ja' } })
    expect(session.status()).toBe(404)
    expect(await session.json()).toMatchObject({ error: 'not_found', message: 'Build group is not accessible' })
  })

  test('where a group is optional, someone without one makes a private app of their own from a ひな形, at its reserved address @mock @story', async ({ page, mock }) => {
    // The wizard, the create calls and three app-page loads, like the template story.
    test.setTimeout(60_000)
    await mock.console('leave-groups')
    const displayName = '在庫管理'
    const description = '品物の在庫と入出庫を、ひとつの画面で管理します。'

    // A deep link to a group the caller does not belong to changes nothing.
    await page.goto(`/new?group=${seed.groups.soumu.path}`)
    await expect(page.getByRole('heading', { name: 'どんなアプリを作りますか？' })).toBeVisible()
    await expect(page.getByTestId('create-no-group')).toHaveCount(0)
    // Only the ひな形 entries go on: existing code, Excel and AI keep needing a group, and say why.
    await expect(page.getByRole('button', { name: /作ったコードから/ })).toBeDisabled()
    await expect(page.getByTestId('create-excel2app')).toBeDisabled()
    await expect(page.getByText(createText.personal.templateOnly, { exact: true }).first()).toBeVisible()

    await pickBusinessTemplate(page, 'biz-inventory-postgres')
    const owner = page.getByLabel(/^所属グループ/)
    await expect(owner).toHaveText(createText.personal.option)
    await expect(page.getByText(createText.personal.hint, { exact: true })).toBeVisible()
    await owner.click()
    await expect(page.getByRole('option')).toHaveText([createText.personal.option])
    await page.keyboard.press('Escape')
    // No group path can be taken, so no console path is checked; only Platform's names are.
    const consoleChecks: string[] = []
    page.on('request', (sent) => { if (new URL(sent.url()).pathname === '/api/console/resolve') consoleChecks.push(sent.url()) })
    await page.getByRole('button', { name: '次へ', exact: true }).click()
    await expect(page.getByRole('heading', { name: '誰に見せますか？' })).toBeVisible()
    expect(consoleChecks).toEqual([])

    // It is made for its creator only; sharing it is a later choice in its settings.
    const scopes = page.getByRole('radiogroup', { name: '公開範囲', exact: true })
    await expect(scopes.getByRole('radio', { name: /^自分だけ / })).toBeChecked()
    for (const other of [/^グループ/, /^全社 /, /^社外にも /]) await expect(scopes.getByRole('radio', { name: other })).toBeDisabled()
    await expect(page.getByTestId('share-preview')).toContainText('自分だけに公開')
    await expect(page.getByText(`※ ${createText.personal.shareLater}`, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '次へ', exact: true }).click()
    await expect(page.getByRole('heading', { name: '確認して作る', exact: true })).toBeVisible()
    await expect(page.getByTestId('confirm-summary')).toHaveText(createText.personal.summary(displayName, '自分だけに公開'))

    // It is launched through Platform's application lifecycle (app-create-lifecycle covers it in depth): the console
    // makes no repository or stack of its own.
    const legacyCreates: string[] = []
    page.on('request', (sent) => {
      const path = new URL(sent.url()).pathname
      if (sent.method() === 'POST' && /\/application-(source-repositories|stacks)$/.test(path)) legacyCreates.push(path)
    })
    const lifecycle = `/api/v1/projects/${seed.projectId}/application-lifecycle/executions`
    let draft: unknown
    const execute = await captureWrite(page, 'POST', lifecycle, async () => {
      draft = (await captureWrite(page, 'POST', '/api/console/apps', async () => {
        await page.getByRole('button', { name: '作る', exact: true }).click()
      })).body
    })
    // No group is named, and nobody else is let in.
    expect(draft).toEqual({ displayName, description, tags: [], slug: 'inventory', share: { scope: 'private', groupIds: [], extraPersonIds: [] } })
    expect(execute.request.headers()['idempotency-key']).toMatch(/\S/)

    await expect(page).toHaveURL(/\/-\/personal\/a-[0-9a-f]{8}$/)
    const path = new URL(page.url()).pathname.slice(1)
    const app = { displayName, path }
    await waitForAppPage(page, app)
    await expect(page.getByTestId('app-meta')).toContainText('所属グループなし')
    expect(legacyCreates).toEqual([])
    // The reserved address is the app's own: a reload and its own list lead back to it.
    await page.reload()
    await waitForAppPage(page, app)
    await page.goto('/mine')
    const listed = page.getByRole('table').getByRole('link', { name: displayName })
    await expect(listed).toHaveAttribute('href', `/${path}`)
    await listed.click()
    await waitForAppPage(page, app)
  })
})
