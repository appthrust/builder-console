import { expect, freeUrlNameChecks, seed, test, withExpectedFailures } from '../support/fixtures'
import {
  continueToShare,
  fillAppDetails,
  openCreateWizard,
  pickImage,
  pickShareScope,
  submitCreateWizard,
  waitForAppPage,
} from '../support/create-wizard'

test.describe('App create from a container image @create', () => {
  test('an invalid first image choice cannot fall back to the default template @mock @story', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await openCreateWizard(page)
    await page.getByRole('button', { name: '詳しい人向け', exact: true }).click()
    const image = page.getByLabel('コンテナイメージ', { exact: true })
    const next = page.getByRole('button', { name: '次へ', exact: true })
    await image.fill('not an image')
    await page.getByRole('button', { name: 'このイメージで次へ' }).click()
    await expect(image).toHaveAttribute('aria-invalid', 'true')
    await expect(next).toBeDisabled()
    await page.reload()
    await expect(image).toHaveValue('not an image')
    await expect(image).toHaveAttribute('aria-invalid', 'true')
    await expect(next).toBeDisabled()
    await image.fill('ghcr.io/acme/qa-report:1.2.3')
    await withExpectedFailures([freeUrlNameChecks(1)], async () => {
      const available = page.waitForResponse(res => new URL(res.url()).pathname === '/api/console/resolve' && res.status() === 404)
      await next.click()
      await expect(page.getByRole('textbox', { name: 'アプリの名前 必須' })).toHaveValue('')
      await available
    })
  })

  test('kanji edits reuse the generated URL after a readable name and reload @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    let generated = ''
    await withExpectedFailures([freeUrlNameChecks(4)], async () => {
      await pickImage(page, 'ghcr.io/acme/demo:1')
      const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
      const url = page.getByTestId('url-name')
      await name.fill('備品管理')
      generated = await url.innerText()
      expect(generated).toMatch(/^app-[0-9a-f]{6}$/)
      await name.fill('備品管理表')
      await expect(url).toHaveText(generated)
      await name.fill('Stock List')
      await expect(url).toHaveText('stock-list')
      await page.reload()
      await expect(name).toHaveValue('Stock List')
      await name.fill('備品管理')
      await expect(url).toHaveText(generated)
      expect(await continueToShare(page)).toBe(generated)
    })
    await pickShareScope(page, '自分だけ')
    await expect(page.getByText(`https://${generated}.commerce.appthrust.test`, { exact: true })).toBeVisible()
  })

  test('returning to an image keeps custom details but cannot advance with an invalid reference @mock @story', async ({ page }) => {
    await openCreateWizard(page)
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await pickImage(page, 'ghcr.io/acme/demo:1')
      const name = page.getByRole('textbox', { name: 'アプリの名前 必須' })
      const description = page.getByLabel('説明（任意）', { exact: true })
      await expect(name).toHaveValue('')
      await expect(description).toHaveValue('')
      await name.fill('Warehouse')
      await page.getByRole('button', { name: '戻る', exact: true }).click()
      const image = page.getByLabel('コンテナイメージ', { exact: true })
      await expect(image).toHaveValue('ghcr.io/acme/demo:1')
      await image.fill('invalid')
      await page.reload()
      await expect(image).toHaveValue('invalid')
      await expect(image).toHaveAttribute('aria-invalid', 'true')
      const next = page.getByRole('button', { name: '次へ', exact: true })
      await expect(next).toBeDisabled()
      await page.getByRole('button', { name: '詳しい人向け', exact: true }).click()
      await expect(next).toBeDisabled()
      await page.getByRole('button', { name: '詳しい人向け', exact: true }).click()
      await image.fill('ghcr.io/acme/demo:2')
      await next.click()
      await expect(name).toHaveValue('Warehouse')
      await expect(description).toHaveValue('')
    })
  })

  test('creates an app from an image and reads back its source and details @mock @story', async ({ page, mock: _mock }) => {
    const imageRef = 'ghcr.io/acme/demo:1.0.0'
    const displayName = 'Image demo'
    const description = '既存のコンテナイメージを公開します。'
    const tags = ['デモ', 'コンテナ']
    const group = seed.groups.teamA

    await openCreateWizard(page)
    let slug = ''
    await withExpectedFailures([freeUrlNameChecks(3)], async () => {
      await pickImage(page, imageRef)
      await fillAppDetails(page, { displayName, description, tags })
      slug = await continueToShare(page)
    })
    expect(slug).toBe('image-demo')
    await pickShareScope(page, '自分だけ')
    await expect(page.getByTestId('confirm-summary')).toContainText(`「${displayName}」を ${group.name} のアプリとして作り、自分だけに公開します`)
    await page.getByRole('button', { name: '詳しい人向け', exact: true }).click()
    await expect(page.getByText(imageRef, { exact: true })).toBeVisible()

    const writes = await submitCreateWizard(page, 'image')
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
      share: { scope: 'private', groupIds: [], extraPersonIds: [] },
    })

    const stack = writes.stack.body
    if (!stack || typeof stack !== 'object' || !('source' in stack) || !('application' in stack)) {
      throw new Error('Stack create did not send its application and source')
    }
    expect(stack).toMatchObject({
      templateId: 'nextjs-postgres',
      definitionRef: { name: 'web-postgres', version: 'v1' },
      application: { name: slug },
      branch: { id: 'production', role: 'production', createIfMissing: true },
      source: { kind: 'sample-image', imageRef },
      publish: { enabled: true, customDomain: 'commerce.appthrust.test', hostnamePattern: 'wildcard', subdomain: slug },
    })

    const bind = writes.bind.body
    if (!bind || typeof bind !== 'object' || !('stackId' in bind) || !('appName' in bind)) {
      throw new Error('Console bind did not send its stack and application name')
    }
    expect(bind).toEqual({ stackId: slug, appName: slug })

    const app = { displayName, slug, groupPath: group.path }
    await waitForAppPage(page, app)
    await expect(page.getByText(description, { exact: true })).toBeVisible()
    await page.reload()
    await waitForAppPage(page, app)
    await expect(page.getByText(description, { exact: true })).toBeVisible()
    for (const tag of tags) await expect(page.getByText(tag, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '詳しい人向け（イメージ・ポート・ひな形）', exact: true }).click()
    await expect(page.getByText(imageRef, { exact: true })).toBeVisible()
  })
})
