import { expect, freeUrlNameChecks, seed, test, withExpectedFailures } from '../support/fixtures'
import {
  continueToShare,
  fillAppDetails,
  openCreateWizard,
  pickBusinessTemplate,
  pickImage,
  pickExistingRepository,
  pickShareScope,
  submitCreateWizard,
  waitForAppPage,
} from '../support/create-wizard'

test.describe('App create from an existing repository @create', () => {
  test('missing repository guidance stays beside search even with expanded results @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await openCreateWizard(page)
    await page.getByRole('button', { name: /作ったコードから/ }).click()
    const search = page.getByRole('searchbox')
    const error = page.getByText('置き場を選んでください。', { exact: true })
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await fillAppDetails(page, { displayName: 'QA Validation' })
      await page.getByRole('button', { name: '次の 2 件を表示' }).click()
      await page.getByRole('button', { name: '次へ', exact: true }).click()
      await expect(search).toBeFocused()
      await expect(search).toHaveAccessibleDescription('置き場を選んでください。')
      await expect(error).toBeInViewport({ ratio: 1 })
      await search.fill('customer')
      await page.getByRole('button', { name: 'acme/customer-book' }).click()
      await expect(error).toHaveCount(0)
      await expect(page.getByRole('textbox', { name: 'アプリの名前 必須' })).toHaveValue('QA Validation')
    })
  })

  test('tabbing back through repository results reveals the search above the list @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await openCreateWizard(page)
    await page.getByRole('button', { name: /作ったコードから/ }).click()
    const search = page.getByRole('searchbox')
    await search.fill('acme')
    const options = page.getByTestId('repository-options').getByRole('button')
    await expect(options.last()).toBeVisible()
    await options.last().focus()
    for (let i = await options.count(); i > 0; i--) await page.keyboard.press('Shift+Tab')
    await expect(search).toBeFocused()
    await expect.poll(() => search.evaluate(input => {
      const rect = input.getBoundingClientRect()
      return rect.bottom <= innerHeight && document.elementFromPoint(rect.left + rect.width / 2, rect.top + 2) === input
    })).toBe(true)
    await search.fill('no-match-160')
    await expect(page.getByText(/見つかりませんでした/)).toBeVisible()
    await search.press('Escape')
    await expect(search).toHaveValue('')
    await expect(options.first()).toBeVisible()
  })

  test('mobile users can browse and select the last repository without knowing its name @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    await page.getByRole('button', { name: /作ったコードから/ }).click()
    const more = page.getByRole('button', { name: '次の 2 件を表示' })
    await more.click()
    await expect(page.getByRole('button', { name: /expense-checker/ })).toBeFocused()
    await expect(more).toHaveCount(0)
    const last = page.getByRole('button', { name: /meeting-room-finder/ })
    const label = last.getByText('acme/meeting-room-finder', { exact: true })
    expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.keyboard.press('Tab')
    await expect(last).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('picked-repository')).toContainText('acme/meeting-room-finder')
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await continueToShare(page)
      await page.getByRole('button', { name: '戻る', exact: true }).click()
      await page.getByRole('button', { name: '選び直す' }).click()
      await expect(last).toBeVisible()
      await page.reload()
      await expect(last).toBeVisible()
      const search = page.getByRole('searchbox')
      await search.fill('expense')
      await expect(page.getByRole('button', { name: /expense-checker/ })).toBeVisible()
      await expect(last).toHaveCount(0)
      await search.clear()
      await expect(more).toBeVisible()
    })
  })

  test('repository search survives navigation and restores only the canonical GitHub link @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    const existing = page.getByRole('button', { name: /作ったコードから/ })
    await existing.click()
    const search = page.getByRole('searchbox')
    const options = page.getByTestId('repository-options')
    await search.fill('customer')
    await page.getByRole('button', { name: '戻る', exact: true }).click()
    await existing.click()
    await expect(search).toHaveValue('customer')
    await expect(options.getByRole('button')).toHaveCount(1)
    const link = 'https://github.com/acme/sales-dashboard'
    await search.fill(`${link}.git?tab=readme#overview`)
    await expect(options).toContainText('acme/sales-dashboard')
    await page.reload()
    await expect(search).toHaveValue(link)
    await expect(options).toContainText('acme/sales-dashboard')
    await search.fill('')
    await page.reload()
    await expect(search).toHaveValue('')
    await expect(options).toContainText('acme/customer-book')
  })

  test('generated repository names follow the source while custom names survive switching @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
    const back = page.getByRole('button', { name: '戻る', exact: true })
    const existing = page.getByRole('button', { name: /作ったコードから/ })
    await withExpectedFailures([freeUrlNameChecks(7)], async () => {
      await pickExistingRepository(page, 'acme/sales-dashboard')
      await expect(name).toHaveValue('sales-dashboard')
      await back.click()
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await expect(name).toHaveValue('在庫管理')
      await expect(page.getByTestId('url-name')).toHaveText('inventory')
      await back.click()
      await existing.click()
      await expect(name).toHaveValue('sales-dashboard')
      await back.click()
      await pickImage(page, 'ghcr.io/acme/demo:1')
      await expect(name).toHaveValue('')
      await name.fill('手入力')
      await back.click()
      await existing.click()
      await expect(name).toHaveValue('手入力')
      await expect(page.getByTestId('url-name')).toHaveText('sales-dashboard')
    })
  })

  test('GitHub links select only an exact connected repository @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await openCreateWizard(page)
    await page.getByRole('button', { name: /作ったコードから/ }).click()
    const search = page.getByRole('searchbox', { name: '作ったものの置き場（GitHub）' })
    const options = page.getByTestId('repository-options')
    const url = 'https://github.com/acme/sales-dashboard'
    await search.fill('sales-dash')
    await expect(options).toContainText('acme/sales-dashboard')
    await search.fill('https://github.com/acme/sales-dash')
    await expect(page.getByText(/見つかりませんでした/)).toBeVisible()
    await search.fill(`${url}/?tab=readme#overview`)
    await expect(options).toContainText('acme/sales-dashboard')
    await search.fill('https://github.com.example.org/acme/sales-dashboard')
    await search.press('Enter')
    await expect(page.getByText(/見つかりませんでした/)).toBeVisible()
    await search.fill(`${url}.git`)
    await expect(options).toContainText('acme/sales-dashboard')
    await search.evaluate(element => element.scrollIntoView({ block: 'start' }))
    await search.press('Enter')
    await expect(page.getByTestId('picked-repository')).toContainText('acme/sales-dashboard')
    const change = page.getByRole('button', { name: '選び直す' })
    await expect.poll(() => change.evaluate(button => {
      const rect = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + 1))
    })).toBe(true)
    await withExpectedFailures([freeUrlNameChecks(1)], async () => {
      const checked = page.waitForResponse(response => {
        const url = new URL(response.url())
        return url.pathname === '/api/console/resolve' && url.searchParams.get('path') === `/${seed.groups.teamA.path}/sales-dashboard`
      })
      await change.click()
      await expect(search).toBeFocused()
      expect((await checked).status()).toBe(404)
    })
  })

  test('Enter never picks a previous search and switching repositories keeps only a custom name @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    await page.getByRole('button', { name: /作ったコードから/ }).click()
    const search = page.getByRole('searchbox', { name: '作ったものの置き場（GitHub）' })
    const options = page.getByTestId('repository-options')
    const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
    const change = page.getByRole('button', { name: '選び直す' })
    await search.fill('sales-dashboard')
    await expect(options.getByRole('button')).toHaveCount(1)
    await search.fill('customer-book')
    await search.press('Enter')
    await expect(options).toContainText('acme/customer-book')
    await search.press('Enter')
    await expect(name).toHaveValue('customer-book')
    await expect(name).toBeFocused()
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await change.click()
      await search.fill('sales-dashboard')
      await options.getByRole('button', { name: 'acme/sales-dashboard' }).click()
      await expect(name).toHaveValue('sales-dashboard')
      await name.fill('営業管理')
      await change.click()
      await search.fill('customer-book')
      await options.getByRole('button', { name: 'acme/customer-book' }).click()
      await expect(name).toHaveValue('営業管理')
      await expect(page.getByTestId('url-name')).toHaveText('customer-book')
    })
  })

  test('adopts a seeded GitHub repository and opens its app with the saved details @mock @story', async ({ page, mock: _mock }) => {
    const repositoryName = 'acme/sales-dashboard'
    const displayName = '営業ダッシュボード'
    const description = '営業の実績をまとめて確認します。'
    const tags = ['営業', '集計']
    const group = seed.groups.teamA

    await openCreateWizard(page)
    let slug = ''
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await pickExistingRepository(page, repositoryName)
      await fillAppDetails(page, { displayName, description, tags })
      slug = await continueToShare(page)
    })
    expect(slug).toBe('sales-dashboard')
    await pickShareScope(page, '全社')
    await expect(page.getByTestId('confirm-summary')).toContainText(`「${displayName}」を ${group.name} のアプリとして作り、全社に公開します`)
    await expect(page.getByText(repositoryName, { exact: true })).toBeVisible()
    // The image location is Platform's answer to the adoption validation, never computed here.
    await expect(page.getByText('ghcr.io/acme/sales-dashboard', { exact: true })).toBeVisible()

    const writes = await submitCreateWizard(page, 'repository')
    const draft = writes.draft.body
    if (!draft || typeof draft !== 'object' || !('displayName' in draft) || !('groupId' in draft) || !('share' in draft)) {
      throw new Error('Console create did not send app details and sharing')
    }
    expect(draft).toEqual({
      displayName,
      description,
      tags,
      groupId: group.id,
      slug,
      share: { scope: 'company', groupIds: [], extraPersonIds: [] },
    })

    const repository = writes.repository?.body
    if (!repository || typeof repository !== 'object' || !('existing' in repository) || !('sourceConnectionId' in repository)) {
      throw new Error('Repository adoption did not send its existing repository and source connection')
    }
    // Adoption names its connection and repository only; Platform derives the image path and its access.
    expect(repository).toEqual({
      sourceConnectionId: 'github-source-207cb7ce',
      existing: { repository: repositoryName, ref: 'develop' },
    })

    const stack = writes.stack.body
    if (!stack || typeof stack !== 'object' || !('source' in stack) || !('application' in stack)) {
      throw new Error('Stack create did not send its application and source')
    }
    expect(stack).toMatchObject({
      templateId: 'nextjs-postgres',
      application: { name: slug },
      branch: { id: 'production', role: 'production', createIfMissing: true },
      source: { kind: 'application-source-repository', sourceRepositoryId: 'sales-dashboard-src' },
      publish: { enabled: true, customDomain: 'commerce.appthrust.test', hostnamePattern: 'wildcard', subdomain: slug },
    })

    const bind = writes.bind.body
    if (!bind || typeof bind !== 'object' || !('stackId' in bind) || !('appName' in bind)) {
      throw new Error('Console bind did not send its stack and application name')
    }
    expect(bind).toEqual({ stackId: slug, appName: slug })

    const app = { displayName, slug, groupPath: group.path }
    await waitForAppPage(page, app)
    await expect(page.getByTestId('source-link')).toHaveAttribute('href', `https://github.com/${repositoryName}`)
    await page.reload()
    await waitForAppPage(page, app)
    await expect(page.getByText(description, { exact: true })).toBeVisible()
    for (const tag of tags) await expect(page.getByText(tag, { exact: true })).toBeVisible()
    await expect(page.getByTestId('source-link')).toHaveAttribute('href', `https://github.com/${repositoryName}`)
  })
})
