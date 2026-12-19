import type { Route } from '@playwright/test'
import { test, expect, seed, captureWrite, withExpectedFailures } from '../support/fixtures'

test.describe('App delete @app', () => {
  test('a long name wraps on mobile and IME Enter does not delete the app @mock @story', async ({ page, request }) => {
    const app = seed.apps.mitsumori
    const displayName = 'QA64abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    expect((await request.patch(`/api/console/apps/${app.id}`, { data: { displayName } })).ok()).toBe(true)
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    await page.getByRole('region', { name: '危険な操作' }).getByRole('button', { name: '削除する', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const input = dialog.getByRole('textbox')
    await input.fill(displayName)
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    const deletes: string[] = []
    page.on('request', req => {
      if (req.method() === 'DELETE') deletes.push(req.url())
    })
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 })
    await expect(dialog.getByRole('button', { name: '完全に削除する' })).toBeEnabled()
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await expect(dialog).toHaveCount(0)
    expect(deletes).toEqual([])
  })

  test('renaming an app and restoring its name never restores deletion consent @mock @story', async ({ page, request }) => {
    const app = seed.apps.mitsumori
    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    await page.getByRole('region', { name: '危険な操作' }).getByRole('button', { name: '削除する', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const confirm = dialog.getByRole('button', { name: '完全に削除する' })
    await dialog.getByRole('textbox').fill(app.name)
    await expect(confirm).toBeEnabled()
    for (const displayName of ['新しい見積', app.name]) {
      expect((await request.patch(`/api/console/apps/${app.id}`, { data: { displayName } })).ok()).toBe(true)
      await expect(dialog.getByRole('heading')).toContainText(`「${displayName}」`, { timeout: 10_000 })
      await expect(dialog.getByRole('textbox')).toHaveValue('')
      await expect(confirm).toBeDisabled()
    }
    await dialog.getByRole('textbox').fill(app.name)
    await expect(confirm).toBeEnabled()
  })

  test('Back closes a typed deletion confirmation and Forward requires a new name @mock @story', async ({ page }) => {
    const app = seed.apps.mitsumori
    const path = `/${app.groupPath}/${app.slug}`
    const deletes: string[] = []
    page.on('request', req => {
      if (req.method() === 'DELETE') deletes.push(req.url())
    })
    await page.goto(path)
    await page.getByRole('link', { name: '設定', exact: true }).click()
    const trigger = page.getByRole('region', { name: '危険な操作' }).getByRole('button', { name: '削除する', exact: true })
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: `「${app.name}」を削除しますか？` })
    const input = dialog.getByRole('textbox')
    const confirm = dialog.getByRole('button', { name: '完全に削除する' })
    await input.fill(app.name)
    await expect(confirm).toBeEnabled()
    await page.goBack()
    await expect(page).toHaveURL(path)
    await expect(dialog).toHaveCount(0)
    await page.goForward()
    await expect(trigger).toBeVisible()
    await expect(dialog).toHaveCount(0)
    await trigger.click()
    await expect(input).toHaveValue('')
    await expect(confirm).toBeDisabled()
    expect(deletes).toEqual([])
  })

  test('deletes the stack, its source binding and the app, keeps the GitHub repository, and retires its URL @mock @story', async ({ page, mock, request }) => {
    void mock
    const app = seed.apps.keihi
    const appPath = `/${app.groupPath}/${app.slug}`
    const groupPath = `/${app.groupPath}`
    const groupApps = `${groupPath}/-/apps`
    const main = page.getByRole('main')

    await page.goto('/mine')
    await expect(page.getByRole('heading', { level: 1, name: '自分のアプリ', exact: true })).toBeVisible()
    await expect(main.getByRole('table').getByRole('link', { name: new RegExp(app.name) })).toBeVisible()
    await page.goto(groupApps)
    await expect(page.getByRole('heading', { level: 1, name: seed.groups.teamA.name, exact: true })).toBeVisible()
    await expect(main.getByRole('link', { name: new RegExp(app.name) })).toBeVisible()

    await page.goto(`${appPath}/-/settings`)
    await expect(page.getByRole('heading', { level: 1, name: app.name, exact: true })).toBeVisible()
    // Wait for the joined Platform view before deletion so useDeleteApp includes the seeded stack.
    await expect(page.getByTestId('env-table').getByRole('row').filter({ hasText: 'APP_TITLE' })).toContainText(app.slug)
    await page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `「${app.name}」を削除しますか？`, exact: true })
    await expect(dialog).toContainText('アプリと URL、保存されたデータを削除します。元に戻せません。')
    await expect(dialog).toContainText(`GitHub の置き場（acme/${app.slug}）は消さずに残ります。`)
    await dialog.getByLabel(`確認のため「${app.name}」と入力してください。`, { exact: true }).fill(app.name)

    // Stack first, then the source binding the console made for it, then the console record (the index) last.
    const sources = `/api/v1/projects/${seed.projectId}/application-source-repositories`
    const consoleDelete = await captureWrite(page, 'DELETE', `/api/console/apps/${app.id}`, async () => {
      const sourceDelete = await captureWrite(page, 'DELETE', `${sources}/${app.slug}-src`, async () => {
        const platformDelete = await captureWrite(
          page,
          'DELETE',
          `/api/v1/projects/${seed.projectId}/application-stacks/${app.slug}`,
          () => dialog.getByRole('button', { name: '完全に削除する', exact: true }).click()
        )
        expect(platformDelete.body).toBeNull()
        expect((await platformDelete.request.response())?.status()).toBe(202)
      })
      expect(sourceDelete.body).toBeNull()
      expect(await sourceDelete.request.headerValue('idempotency-key')).toBeTruthy()
      expect((await sourceDelete.request.response())?.status()).toBe(202)
    })
    expect(consoleDelete.body).toBeNull()
    expect((await consoleDelete.request.response())?.status()).toBe(204)
    const remaining: unknown = await (await request.get(sources)).json()
    expect(JSON.stringify(remaining)).not.toContain(`"${app.slug}-src"`)
    expect(JSON.stringify(remaining)).toContain(`"${seed.apps.mitsumori.slug}-src"`)

    await expect(page).toHaveURL(groupPath)
    await expect(page.getByRole('heading', { level: 1, name: seed.groups.teamA.name, exact: true })).toBeVisible()
    await expect(main.getByRole('link', { name: seed.apps.mitsumori.name, exact: true })).toBeVisible()
    await expect(main.getByRole('link', { name: new RegExp(app.name) })).toHaveCount(0)
    await page.goto(groupApps)
    await expect(main.getByRole('link', { name: new RegExp(seed.apps.nippo.name) })).toBeVisible()
    await expect(main.getByRole('link', { name: new RegExp(app.name) })).toHaveCount(0)

    await page.goto('/mine')
    await expect(page.getByRole('heading', { level: 1, name: '自分のアプリ', exact: true })).toBeVisible()
    await expect(main.getByRole('table').getByRole('link', { name: new RegExp(seed.apps.mitsumori.name) })).toBeVisible()
    await expect(main.getByRole('link', { name: new RegExp(app.name) })).toHaveCount(0)

    await withExpectedFailures([{ method: 'GET', path: '/api/console/resolve', status: 404, count: 1, reason: 'the deleted app\'s URL resolves to nothing' }], async () => {
      await page.goto(appPath)
      await expect(page.getByRole('heading', { level: 1, name: 'ページが見つかりません', exact: true })).toBeVisible()
    })
    await expect(main.getByText(appPath, { exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: app.name, exact: true })).toHaveCount(0)
  })

  // APT-1234: Platform refuses to delete an app that still has work areas (412 `branch_has_active_delivery`, the
  // blockers counted by kind). Only that answer is rewritten in the browser; once they are gone the same dialog
  // deletes the app.
  test('a deletion stopped by the app\'s remaining work areas says what blocks it and what to do, never the platform\'s message @mock @story', async ({ page, mock }, testInfo) => {
    void mock
    const app = seed.apps.keihi
    const stackPath = `/api/v1/projects/${seed.projectId}/application-stacks/${app.slug}`
    const deletes: number[] = []
    await page.route(`**${stackPath}`, (route: Route) => {
      if (route.request().method() !== 'DELETE') return route.continue()
      deletes.push(412)
      return route.fulfill({ status: 412, json: { error: { code: 'failed_precondition', message: 'application branch still has active delivery consumers', details: {
        reason: 'branch_has_active_delivery',
        activeConsumers: [{ kind: 'DevWorkspace', count: 2 }],
        nextActions: ['Stop or delete the listed delivery consumers, then retry the Application Branch deletion.'],
      } } } })
    })

    await page.goto(`/${app.groupPath}/${app.slug}/-/settings`)
    await expect(page.getByRole('heading', { level: 1, name: app.name, exact: true })).toBeVisible()
    await expect(page.getByTestId('env-table').getByRole('row').filter({ hasText: 'APP_TITLE' })).toContainText(app.slug)
    await page.getByRole('region', { name: '危険な操作', exact: true }).getByRole('button', { name: '削除する', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `「${app.name}」を削除しますか？`, exact: true })
    await dialog.getByLabel(`確認のため「${app.name}」と入力してください。`, { exact: true }).fill(app.name)
    const confirm = dialog.getByRole('button', { name: '完全に削除する', exact: true })

    await withExpectedFailures([{ method: 'DELETE', path: stackPath, status: 412, count: 1, reason: 'the app still has work areas' }], async () => {
      await confirm.click()
      const refusal = dialog.getByRole('alert')
      await expect(refusal).toContainText('このアプリにはまだ残っているものがあるため、削除できませんでした')
      await expect(refusal).toContainText('このアプリの作業場所が 2 か所残っています。')
      await expect(refusal).toContainText('この画面からは片づけられません。基盤の担当者に片づけてもらってから、もう一度「完全に削除する」を押してください。')
    })
    for (const word of ['application branch', 'delivery consumers', 'DevWorkspace', '操作に失敗しました']) await expect(dialog.getByText(word)).toHaveCount(0)
    expect(deletes).toEqual([412])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('delete-blocked.png'), fullPage: true })

    // The work areas are gone: the same dialog deletes the app.
    await page.unroute(`**${stackPath}`)
    await confirm.click()
    await expect(page).toHaveURL(`/${app.groupPath}`)
    await expect(page.getByRole('main').getByRole('link', { name: new RegExp(app.name) })).toHaveCount(0)
  })
})
