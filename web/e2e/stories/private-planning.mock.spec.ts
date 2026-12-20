import { captureWrite, expect, seed, test } from '../support/fixtures'

const drafts = `/api/v1/projects/${seed.projectId}/application-drafts`
const intent = '備品の貸出先と返却日を記録したい'

for (const member of [true, false]) {
  test(`a private plan can be saved and reopened without sending it to AI, membership=${member} @mock @story`, async ({ page, mock }) => {
    if (!member) await mock.console('leave-groups')
    await mock.platform('planning', { save: 'available', consult: 'region', implement: 'connection' })
    const writes: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith(drafts) && request.method() !== 'GET') writes.push(`${request.method()} ${path}`)
    })
    await page.goto('/new')
    await page.locator('#create-start-intent').fill(intent)
    const save = await captureWrite(page, 'POST', drafts, () => page.getByRole('button', { name: '下書きとして保存' }).click())
    expect(save.body).toMatchObject({ planningOnly: true, kind: 'creation', intent })
    const plan = page.getByTestId('private-plan')
    await expect(plan.locator('#private-plan-intent')).toHaveValue(intent)
    await expect(plan).toContainText('処理地域の条件を満たすモデルがありません')
    await expect(plan.getByRole('button', { name: '相談する', exact: true })).toBeDisabled()
    await expect(plan.getByRole('button', { name: '作り始める', exact: true })).toBeDisabled()
    const id = await plan.getAttribute('data-draft-id')
    await plan.locator('#private-plan-intent').fill(`${intent}。備考も必要`)
    const edit = await captureWrite(page, 'PATCH', `${drafts}/${id}`, () => plan.getByRole('button', { name: '保存する', exact: true }).click())
    expect(edit.request.headers()['if-match']).toMatch(/^".+"$/)
    await expect(plan).toContainText('保存しました。AI には送っていません。')
    await page.reload()
    await expect(plan.locator('#private-plan-intent')).toHaveValue(`${intent}。備考も必要`)
    expect(writes).toEqual([`POST ${drafts}`, `PATCH ${drafts}/${id}`])
    if (process.env.PLATFORM_E2E_EVIDENCE_DIR) await page.screenshot({ path: `${process.env.PLATFORM_E2E_EVIDENCE_DIR}/private-plan-${member}.png`, fullPage: true })
  })
}

test('consultation consent does not authorize implementation @mock @story', async ({ page }) => {
  await page.goto('/new')
  await page.locator('#create-start-intent').fill(intent)
  await page.getByRole('button', { name: '下書きとして保存' }).click()
  const plan = page.getByTestId('private-plan')
  await expect(plan.locator('#private-plan-intent')).toHaveValue(intent)
  await plan.locator('#private-plan-question').fill('どの項目が必要ですか')
  const send = plan.getByRole('button', { name: '相談する', exact: true })
  await expect(send).toBeDisabled()
  await plan.locator('#private-plan-consult-consent').click()
  await expect(send).toBeEnabled()
  await plan.locator('#private-plan-question').fill('別の質問')
  await expect(send).toBeDisabled()
  await plan.locator('#private-plan-question').fill('どの項目が必要ですか')
  await expect(send).toBeDisabled()
  await plan.locator('#private-plan-consult-consent').click()
  const reply = await captureWrite(page, 'POST', /\/conversation-turns$/, () => send.click())
  expect(reply.body).toMatchObject({ message: 'どの項目が必要ですか', kind: 'conversation' })
  expect(reply.request.headers()['if-match']).toMatch(/^".+"$/)
  await expect(plan.getByTestId('private-plan-turn')).toHaveCount(1)
  await expect(plan.getByRole('button', { name: '作り始める', exact: true })).toBeDisabled()
  await expect(plan.locator('#private-plan-intent')).toHaveValue(intent)
})

test('the approved mobile draft starts one generation pinned to the transition response @mock @story', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 640 })
  await page.goto('/new')
  await page.locator('#create-start-intent').fill(intent)
  await page.getByRole('button', { name: '下書きとして保存' }).click()
  const plan = page.getByTestId('private-plan')
  await expect(plan.locator('#private-plan-intent')).toHaveValue(intent)
  const id = await plan.getAttribute('data-draft-id')
  const path = `${drafts}/${id}`
  const start = plan.getByRole('button', { name: '作り始める', exact: true })
  await expect(start).toBeDisabled()
  await plan.locator('#private-plan-implement-consent').click()
  await start.scrollIntoViewIfNeeded()
  await expect(start).toBeInViewport()
  if (process.env.PLATFORM_E2E_EVIDENCE_DIR) await page.screenshot({ path: `${process.env.PLATFORM_E2E_EVIDENCE_DIR}/private-plan-mobile.png` })
  const changed = page.waitForResponse(response => response.request().method() === 'PATCH' && new URL(response.url()).pathname === path)
  const generation = await captureWrite(page, 'POST', `${path}/creation-plan-generations`, () => start.click())
  const transition = await changed
  expect(transition.ok()).toBe(true)
  expect(transition.request().postDataJSON()).toEqual({ startImplementation: true })
  expect(transition.headers().etag).toMatch(/^".+"$/)
  expect(generation.request.headers()['if-match']).toBe(transition.headers().etag)
  expect(generation.body).toMatchObject({ expectedSpecSha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
})
