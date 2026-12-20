import { expect, freeUrlNameChecks, seed, test, withExpectedFailures } from '../support/fixtures'
import {
  continueToShare,
  fillAppDetails,
  openCreateWizard,
  pickBusinessTemplate,
  pickShareScope,
  submitLaunchWizard,
  waitForAppPage,
} from '../support/create-wizard'

test.describe('App create from a business template @create', () => {
  test('explicit template reselection translates defaults without rewriting saved edits @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    const account = await page.context().newPage()
    await account.goto('/-/account')
    const name = page.locator('#create-name')
    const description = page.locator('#create-description')
    const inventory = page.getByTestId('template-biz-inventory-postgres')
    await withExpectedFailures([freeUrlNameChecks(6)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await account.getByRole('radio', { name: 'English' }).click()
      await page.reload()
      await expect(name).toHaveValue('在庫管理')
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      await inventory.click()
      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(name).toHaveValue('Inventory')
      await expect(description).toHaveValue(/Track stock/)
      await description.fill('Custom notes')
      await account.getByRole('radio', { name: '日本語' }).click()
      await page.reload()
      await expect(name).toHaveValue('Inventory')
      await page.getByRole('button', { name: '戻る', exact: true }).click()
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await expect(name).toHaveValue('在庫管理')
      await expect(description).toHaveValue('Custom notes')
    })
    await account.close()
  })

  test('restored field errors use the current language and clear independently @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await page.getByRole('button', { name: '変える', exact: true }).click()
      await page.locator('#create-url').fill('bad_url')
      await page.locator('#create-name').fill('   ')
      await page.getByRole('button', { name: '次へ', exact: true }).click()
      await expect(page.locator('#create-name-error')).toBeVisible()
      await expect(page.locator('#create-url-error')).toBeVisible()
    })
    const account = await page.context().newPage()
    await account.goto('/-/account')
    await account.getByRole('radio', { name: 'English' }).click()
    await expect(account.getByRole('heading', { name: 'Account settings' })).toBeVisible()
    await account.close()
    await page.reload()
    await expect(page.locator('#create-name-error')).toHaveText('Enter an app name.')
    await expect(page.locator('#create-url-error')).toContainText('Use lowercase')
    await page.locator('#create-name').fill('New Ledger')
    await page.reload()
    await expect(page.locator('#create-name')).toHaveValue('New Ledger')
    await expect(page.locator('#create-name-error')).toHaveCount(0)
    await expect(page.locator('#create-url-error')).toBeVisible()
    await page.locator('#create-url').fill('new-ledger')
    await expect(page.locator('#create-url-error')).toHaveCount(0)
  })

  test('reverse keyboard navigation keeps details and sharing controls below the header @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await openCreateWizard(page)
    const backTo = async (id: string) => {
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press('Shift+Tab')
        const current = await page.evaluate(() => {
          const target = document.activeElement!
          const rect = target.getBoundingClientRect()
          return {
            id: target.id,
            visible: rect.top >= document.querySelector('header')!.getBoundingClientRect().bottom && rect.bottom <= innerHeight,
          }
        })
        expect(current.visible, current.id).toBe(true)
        if (current.id === id) return
      }
      throw new Error(`Keyboard did not reach ${id}`)
    }
    await withExpectedFailures([freeUrlNameChecks(5)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await fillAppDetails(page, { displayName: 'QA Stock', description: '備品', tags: ['経費', '総務'] })
      await page.getByRole('button', { name: '変える', exact: true }).click()
      await page.getByRole('textbox', { name: 'URL になる名前' }).fill('qa-stock-161')
      const next = page.getByRole('button', { name: '次へ', exact: true })
      await next.focus()
      await backTo('create-name')
      await next.click()
      await expect(page.getByTestId('share-preview')).toBeVisible()
    })
    await page.locator('#share-public').focus()
    await backTo('share-group')
  })

  test('restored share and confirm links recheck a taken URL before allowing creation @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    await withExpectedFailures([
      freeUrlNameChecks(7),
      {
        method: 'POST',
        path: '/api/v1/projects/{projectId}/application-source-repositories/validate',
        status: 409,
        count: 3,
        reason: 'mitsumori exists on both direct visits and on blur before accepting the suggestion',
      },
    ], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await page.getByRole('button', { name: '変える', exact: true }).click()
      await page.getByRole('textbox', { name: 'URL になる名前' }).fill('mitsumori')
      const suggestion = page.getByTestId('url-name-suggestion')
      for (const step of ['share', 'confirm']) {
        await page.goto(`/new?step=${step}`)
        await expect(page).toHaveURL(/step=details/)
        await expect(suggestion).toContainText('mitsumori-2')
      }
      const conflict = page.waitForResponse(response => response.url().endsWith('/application-source-repositories/validate') && response.status() === 409)
      await page.getByRole('textbox', { name: 'URL になる名前' }).press('Tab')
      await conflict
      await suggestion.click()
      const next = page.getByRole('button', { name: '次へ', exact: true })
      await next.click()
      await expect(page.getByTestId('share-preview')).toBeVisible()
      await next.click()
      await expect(page.getByTestId('confirm-summary')).toBeVisible()
      await page.reload()
      await expect(page.getByRole('button', { name: '作る', exact: true })).toBeEnabled()
      await expect(page.getByText('https://mitsumori-2.commerce.appthrust.test', { exact: true })).toBeVisible()
    })
  })

  test('wizard links return to missing inputs before sharing or confirmation @mock @story', async ({ page }) => {
    await page.goto('/new?step=confirm')
    await expect(page).toHaveURL(/step=start/)
    await withExpectedFailures([freeUrlNameChecks(5)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
      await name.fill('   ')
      await page.goto('/new?step=confirm')
      await expect(page).toHaveURL(/step=details/)
      await expect(name).toHaveAttribute('aria-invalid', 'true')
      await name.fill('Team Stock')
      await page.getByRole('button', { name: '変える', exact: true }).click()
      const url = page.getByRole('textbox', { name: 'URL になる名前' })
      await url.fill('help')
      await page.goto('/new?step=share')
      await expect(page).toHaveURL(/step=details/)
      await expect(url).toHaveValue('help')
      await expect(url).toHaveAttribute('aria-invalid', 'true')
      await url.fill('team-stock')
      await page.getByRole('button', { name: '戻る', exact: true }).click()
      await page.getByRole('button', { name: /作ったコードから/ }).click()
      await expect(page.getByRole('searchbox')).toBeVisible()
      await page.goto('/new?step=confirm')
      await expect(page).toHaveURL(/step=details/)
      await expect(page.getByRole('searchbox')).toHaveAttribute('aria-invalid', 'true')
      await expect(name).toHaveValue('Team Stock')
    })
  })

  test('empty group preview never promises the owner group or permits direct confirmation @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 480 })
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await continueToShare(page)
    })
    const preview = page.getByTestId('share-preview')
    await page.getByRole('checkbox', { name: '営業1課' }).click()
    await expect(preview).toContainText('グループを 1 つ以上選んでください')
    await page.getByRole('button', { name: '次へ', exact: true }).click()
    await expect(page.locator('[aria-invalid="true"]')).toBeFocused()
    await expect(page.locator('#share-groups-error')).toBeInViewport()
    await withExpectedFailures([freeUrlNameChecks(1)], async () => {
      await page.goto('/new?step=confirm')
      await expect(page).toHaveURL(/step=share/)
      await expect(page.getByRole('button', { name: '次へ', exact: true })).toBeEnabled()
    })
    await expect(preview).not.toContainText('営業1課')
    await page.getByRole('checkbox', { name: '営業2課' }).click()
    await expect(preview).toContainText('営業2課 に公開')
    await expect(page.getByRole('radio', { checked: true })).toHaveAccessibleName(/^グループ /)
    await page.getByRole('button', { name: '次へ', exact: true }).click()
    await expect(page.getByTestId('confirm-summary')).toContainText('営業2課 に公開')
  })

  test('blank app framework follows the selection through Back, reload and confirmation @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    await page.getByRole('button', { name: '詳しい人向け' }).click()
    const framework = page.getByRole('combobox', { name: 'フレームワークを選ぶ' })
    const next = page.getByRole('button', { name: '次へ', exact: true })
    await framework.click()
    await page.getByRole('option', { name: 'Next.js + PostgreSQL' }).click()
    await expect(page.getByTestId('template-biz-inventory-postgres')).toHaveAttribute('aria-pressed', 'false')
    await framework.click()
    await page.getByRole('option', { name: 'FastAPI + PostgreSQL' }).click()
    await expect(page.getByRole('button', { name: '空のアプリを選択中' })).toHaveAttribute('aria-pressed', 'true')
    await withExpectedFailures([freeUrlNameChecks(5)], async () => {
      await next.click()
      const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
      await name.fill('QA Framework')
      await page.getByRole('button', { name: '戻る', exact: true }).click()
      await expect(framework).toHaveText('FastAPI + PostgreSQL')
      await page.reload()
      await expect(framework).toHaveText('FastAPI + PostgreSQL')
      await framework.click()
      await page.getByRole('option', { name: 'Remix + PostgreSQL' }).click()
      await next.click()
      await expect(name).toHaveValue('QA Framework')
      await continueToShare(page)
    })
    await next.click()
    await expect(page.getByText('Remix + PostgreSQL', { exact: true })).toBeVisible()
  })

  test('mobile confirmation shows the submitted name and empty description without overflow @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    const name = 'Stock' + 'x'.repeat(90)
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await page.getByRole('textbox', { name: 'アプリの名前 必須' }).fill(`  ${name}  `)
      await page.getByLabel('説明（任意）', { exact: true }).fill('   ')
      await continueToShare(page)
    })
    await page.getByRole('button', { name: '次へ', exact: true }).click()
    await expect(page.getByTestId('confirm-summary')).toContainText(`「${name}」`)
    await expect(page.locator('dl > div').filter({ has: page.getByText('説明', { exact: true }) }).locator('dd')).toHaveText('—')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  })

  test('reselecting a template preserves edits and switching replaces only defaults @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
    const description = page.getByLabel('説明（任意）', { exact: true })
    const back = page.getByRole('button', { name: '戻る', exact: true })
    await withExpectedFailures([freeUrlNameChecks(8)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await name.fill('QA Stock')
      await back.click()
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await expect(name).toHaveValue('QA Stock')
      await back.click()
      await pickBusinessTemplate(page, 'biz-master-postgres')
      await expect(name).toHaveValue('QA Stock')
      await expect(description).toHaveValue(/取引先/)
      await description.fill('')
      await back.click()
      await expect(page.getByTestId('template-biz-master-postgres')).toBeVisible()
      await page.reload()
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await expect(name).toHaveValue('QA Stock')
      await expect(description).toHaveValue('')
      await expect(page.getByTestId('url-name')).toHaveText('qa-stock')
    })
  })

  test('tag drafts survive reload and Next adds distinct pasted tags @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(5)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      const input = page.getByLabel('タグ（任意）', { exact: true })
      const long = 'x'.repeat(90)
      await input.fill(long)
      await input.press('Enter')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
      await input.fill('経費, 総務、経費，出張')
      await page.getByRole('button', { name: `タグ「${long}」を外す` }).click()
      await expect(input).toBeFocused()
      await page.reload()
      await expect(input).toHaveValue('経費, 総務、経費，出張')
      await page.getByRole('button', { name: '次へ', exact: true }).click()
      await expect(page.getByRole('heading', { name: '誰に見せますか？' })).toBeVisible()
      await page.goBack()
      await expect(input).toHaveValue('')
      for (const tag of ['経費', '総務', '出張']) {
        await expect(page.getByRole('button', { name: `タグ「${tag}」を外す` })).toBeVisible()
      }
    })
  })

  test('URL conflict follows the owner group and accepting a suggestion keeps editing focus @mock @story', async ({ page, mock }) => {
    await mock.console('app-draft', {})
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(4)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await page.getByRole('button', { name: '変える', exact: true }).click()
      const input = page.getByRole('textbox', { name: 'URL になる名前' })
      const group = page.getByLabel(/^所属グループ/)
      const suggestion = page.getByTestId('url-name-suggestion')
      await input.fill('draft-stopped')
      await input.press('Tab')
      await expect(suggestion).toContainText('draft-stopped-2')
      await group.click()
      await page.getByRole('option', { name: /^自分だけ/ }).click()
      await expect(suggestion).toHaveCount(0)
      await expect(input).not.toHaveAttribute('aria-invalid', 'true')
      await expect(page.getByTestId('url-preview')).toContainText('draft-stopped.')
      await group.click()
      await page.getByRole('option', { name: seed.groups.teamA.name }).click()
      await expect(suggestion).toContainText('draft-stopped-2')
      await suggestion.press('Enter')
      await expect(input).toHaveValue('draft-stopped-2')
      await expect(input).toBeFocused()
      await page.getByRole('button', { name: '次へ', exact: true }).click()
      await expect(page.getByRole('heading', { name: '誰に見せますか？' })).toBeVisible()
    })
  })

  test('opening the URL editor does not pin an untouched suggestion @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(6)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
      const edit = page.getByRole('button', { name: '変える', exact: true })
      const input = page.getByRole('textbox', { name: 'URL になる名前' })
      await name.fill('Stock Ledger')
      await edit.click()
      await input.press('Escape')
      await expect(edit).toBeFocused()
      await name.fill('Stock Archive')
      await expect(page.getByTestId('url-name')).toHaveText('stock-archive')
      await edit.click()
      await name.fill('Stock Report')
      await expect(input).toHaveValue('stock-report')
      await page.reload()
      await expect(page.getByTestId('url-name')).toHaveText('stock-report')
      await edit.click()
      await input.fill('manual-stock')
      await input.press('Escape')
      await name.fill('Stock Ledger')
      await expect(input).toHaveValue('manual-stock')
    })
  })

  test('a pasted URL name is not truncated and automatic naming can be restored @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    const limit = 'a'.repeat(63)
    await withExpectedFailures([freeUrlNameChecks(4)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
      await name.fill(limit)
      await expect(page.getByTestId('url-name')).toHaveText(limit)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
      const edit = page.getByRole('button', { name: '変える', exact: true })
      await edit.click()
      const input = page.getByRole('textbox', { name: 'URL になる名前' })
      await input.fill(limit + 'b')
      await expect(input).toHaveValue(limit + 'b')
      await expect(input).toHaveAccessibleDescription(/63 文字まで/)
      await expect(page.getByTestId('url-preview')).toHaveCount(0)
      await page.getByRole('button', { name: '次へ', exact: true }).click()
      await expect(input).toHaveAttribute('aria-invalid', 'true')
      await name.fill('Stock Journal')
      await expect(input).toHaveValue(limit + 'b')
      await page.getByRole('button', { name: '自動で決め直す' }).click()
      await expect(edit).toBeFocused()
      await expect(page.getByTestId('url-name')).toHaveText('stock-journal')
      await expect(page.getByTestId('url-preview')).toContainText('stock-journal.')
      await name.fill('Stock Report')
      await expect(page.getByTestId('url-name')).toHaveText('stock-report')
    })
  })

  test('a wizard resumes for its author but not a different signed-in person @mock @story', async ({ page, mock }) => {
    await openCreateWizard(page)
    const name = page.getByRole('textbox', { name: 'アプリの名前 必須', exact: true })
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await name.fill('個人専用見積')
      await expect(name).toHaveValue('個人専用見積')
      await mock.console('caller', { personId: 'p-suzuki', role: 'Admin' })
      await expect(page.getByRole('banner')).toContainText('鈴木 一郎', { timeout: 15_000 })
      await expect(page.getByRole('heading', { name: 'どんなアプリを作りますか？' })).toBeVisible()
      await expect(name).toHaveCount(0)
      await mock.console('caller', { personId: seed.me.id, role: 'Admin' })
      await expect(page.getByRole('banner')).toContainText(seed.me.name, { timeout: 15_000 })
      await expect(name).toHaveValue('個人専用見積')
    })
  })

  test('a saved public choice cannot be submitted after losing administrator access @mock @story', async ({ page, mock }) => {
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await continueToShare(page)
    })
    await pickShareScope(page, '社外にも')
    const create = page.getByRole('button', { name: '作る', exact: true })
    await expect(create).toBeEnabled()
    await mock.console('caller', { personId: seed.me.id, role: 'Editor' })
    await expect(create).toBeDisabled({ timeout: 12_000 })
    await expect(page.getByText(/公開範囲を選び直してください/)).toBeVisible()
    await withExpectedFailures([freeUrlNameChecks(1)], async () => {
      const checked = page.waitForResponse(response => new URL(response.url()).pathname === '/api/console/resolve')
      await page.reload()
      expect((await checked).status()).toBe(404)
      await expect(create).toBeDisabled()
    })
    await page.getByRole('button', { name: '戻る', exact: true }).click()
    await expect(page.getByRole('button', { name: '次へ', exact: true })).toBeDisabled()
    await pickShareScope(page, '自分だけ')
    await expect(create).toBeEnabled()
  })

  test('creates the suggested inventory app for its group, publishes it, and finds it in mine @mock @story', async ({ page, mock, request }) => {
    // The wizard, six dependent create calls, two 5 s overview polls before v1 shows as running (about 11 s
    // alone) and three app-page loads: 21–30 s on GitHub runners on main (29.8 s on run 43599832937), 31.5 s
    // timed out on run 43596061108 against the 30 s default.
    test.setTimeout(60_000)
    const displayName = '在庫管理'
    const description = '品物の在庫と入出庫を、ひとつの画面で管理します。'
    const group = seed.groups.teamA

    await openCreateWizard(page)
    let slug = ''
    await withExpectedFailures([freeUrlNameChecks(2)], async () => {
      await pickBusinessTemplate(page, 'biz-inventory-postgres')
      await expect(page.getByRole('textbox', { name: 'アプリの名前 必須', exact: true })).toHaveValue(displayName)
      await expect(page.getByLabel('説明（任意）', { exact: true })).toHaveValue(description)
      // A kanji-only name takes the template's English word, not a random app-<hex>.
      await expect(page.getByTestId('url-name')).toHaveText('inventory')
      await expect(page.getByTestId('url-preview')).toContainText('https://inventory.commerce.appthrust.test')
      slug = await continueToShare(page)
    })
    expect(slug).toBe('inventory')
    await expect(page.getByRole('checkbox', { name: group.name, exact: true })).toBeChecked()
    await expect(page.getByTestId('share-preview')).toContainText(`${group.name} に公開`)
    await pickShareScope(page, group.name)
    await expect(page.getByTestId('confirm-summary')).toContainText(`「${displayName}」を ${group.name} のアプリとして作り`)
    // Where the repository and its image go is the Project's resolved destination (GHCR under acme by default).
    const destination = await (await request.get(`/api/v1/projects/${seed.projectId}/repository-destination`)).json()
    expect(destination).toMatchObject({ state: 'Resolved', destination: { registryNamespace: 'ghcr.io/acme' } })
    await expect(page.getByText(`acme/${slug}`, { exact: true })).toBeVisible()
    await expect(page.getByText(`ghcr.io/acme/${slug}`, { exact: true })).toBeVisible()

    // The older path's creates never happen: the lifecycle makes the repository and the stack.
    const legacyCreates: string[] = []
    page.on('request', (sent) => {
      const path = new URL(sent.url()).pathname
      if (sent.method() === 'POST' && /\/application-(source-repositories|stacks)$/.test(path)) legacyCreates.push(path)
    })
    const writes = await submitLaunchWizard(page)
    const draft = writes.draft.body
    if (!draft || typeof draft !== 'object' || !('displayName' in draft) || !('groupId' in draft) || !('share' in draft)) {
      throw new Error('Console create did not send app details and sharing')
    }
    expect(draft).toEqual({
      displayName,
      description,
      tags: [],
      groupId: group.id,
      slug,
      share: { scope: 'group', groupIds: [group.id], extraPersonIds: [] },
    })

    const plan = writes.validation.body
    if (!plan || typeof plan !== 'object' || !('source' in plan) || !('stack' in plan)) {
      throw new Error('Launch did not validate a plan with its source and stack')
    }
    // Only the template, the name and the revision shown: Platform picks the connection, registry and image path.
    expect(plan.source).toEqual({
      template: { repository: 'appthrust/template-biz-inventory', ref: 'main' },
      destination: { repositoryName: slug, visibility: 'private' },
      destinationRevision: destination.revision,
      build: { mode: 'observed-image', ref: 'main' },
    })
    // The stack takes the repository the operation makes; the app is published behind sign-in until its group access
    // applies. The plan names no group: who sees the app stays the Console's choice.
    expect(plan.stack).toMatchObject({
      templateId: 'biz-inventory-postgres',
      definitionRef: { name: 'web-postgres', version: 'v1' },
      application: { name: slug },
      branch: { id: 'production', role: 'production', createIfMissing: true },
      source: { kind: 'application-source-repository' },
      publish: { enabled: true, customDomain: 'commerce.appthrust.test', hostnamePattern: 'wildcard', subdomain: slug, access: { mode: 'Authenticated' } },
    })
    expect(JSON.stringify(plan)).not.toContain(group.id)
    expect(plan).toMatchObject({ authorizer: 'builder-console' })
    // The execute carries exactly the validated plan under a key; the draft records the operation it answered.
    expect(writes.execute.body).toMatchObject({ plan })
    expect(writes.execute.request.headers()['idempotency-key']).toMatch(/\S/)
    expect(writes.link.body).toEqual({ lifecycleOperationId: expect.stringMatching(/^alc-[a-z0-9]+$/) })

    const bind = writes.bind.body
    if (!bind || typeof bind !== 'object' || !('stackId' in bind) || !('appName' in bind)) {
      throw new Error('Console bind did not send its stack and application name')
    }
    // Exactly the stack and the Application the operation made.
    expect(bind).toEqual({ stackId: slug, appName: slug, applicationId: slug })
    expect(legacyCreates).toEqual([])

    const app = { displayName, slug, groupPath: group.path }
    await waitForAppPage(page, app)
    await expect(page.getByText(description, { exact: true })).toBeVisible()
    // The mock exposes the public URL only at stage 3 (置き場 → 最初の版 → URL → 公開中).
    for (let stage = 0; stage < 3; stage++) expect(await mock.advance()).toBeGreaterThan(0)
    await expect(page.getByTestId('overview-status-text')).toHaveText(/^最新の版 \(v1(?:・.*)?\) が動いています。$/, { timeout: 15_000 })
    await expect(page.getByText('公開中', { exact: true }).first()).toBeVisible()
    await expect(page.getByTestId('app-url')).toHaveAttribute('href', `https://${slug}.commerce.appthrust.test/`)
    await expect(page.getByTestId('app-meta')).toContainText(`限定（1 人・${group.name}）`)

    await page.reload()
    await waitForAppPage(page, app)
    await expect(page.getByTestId('app-url')).toHaveAttribute('href', `https://${slug}.commerce.appthrust.test/`)
    await expect(page.getByTestId('source-link')).toHaveAttribute('href', `https://github.com/acme/${slug}`)
    await page.goto('/mine')
    await expect(page.getByRole('heading', { name: '自分のアプリ', exact: true })).toBeVisible()
    const listedApp = page.getByRole('table').getByRole('link', { name: displayName })
    await expect(listedApp).toHaveAttribute('href', `/${group.path}/${slug}`)
    await listedApp.click()
    await waitForAppPage(page, app)
    await expect(page.getByTestId('app-url')).toHaveAttribute('href', `https://${slug}.commerce.appthrust.test/`)
  })
})
