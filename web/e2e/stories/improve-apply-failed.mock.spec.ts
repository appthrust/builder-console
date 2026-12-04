import { test, expect, seed } from '../support/fixtures'

// The owner accepted an improvement proposal and applying it to the app stopped (ApplyFailed). The session is not a
// dead end: the proposer keeps talking in it, and 「もう一度提案する」 sends the same proposal again (one run with
// nothing left to make), after which it waits for the owner's review again.
const project = `/api/v1/projects/${seed.projectId}`
const STOPPED = { title: '提案をアプリに反映できませんでした', reason: 'アプリへの反映が途中で止まりました。ここで続けて直すことも、いまの内容のままもう一度提案して、所有者に確認してもらうこともできます。' }

test.describe('improvement after a stopped apply @improve', () => {
  test('the proposer keeps talking and sends the proposal again; it then awaits review @mock @story', async ({ page, request, mock }, testInfo) => {
    test.setTimeout(90_000)
    // 山田 (an owner of 見積作成, so also its reviewer) improves it, accepts the proposal, and its apply stops.
    const created = await (await request.post(`${project}/application-drafts`, { data: { kind: 'improvement', applicationStackId: seed.apps.mitsumori.slug, title: seed.apps.mitsumori.name, intent: '一覧に絞り込みを足したい' } })).json()
    const draftId = created.id as string
    const draftPath = `${project}/application-drafts/${draftId}`
    for (const message of ['一覧に絞り込みを足したい', '状態で絞り込みたい']) {
      expect((await request.post(`${draftPath}/conversation-turns`, { data: { message } })).ok()).toBe(true)
      await mock.advance()
    }
    expect((await request.post(`${draftPath}/implementation-runs`, { data: {} })).ok()).toBe(true)
    for (let i = 0; i < 12; i++) await mock.advance()
    const proposalPath = `${project}/source-change-proposals/${(await (await request.get(draftPath)).json()).proposalId as string}`
    await mock.platform('proposal-apply', { outcome: 'failed' })
    expect((await request.post(`${proposalPath}/decisions`, { data: { decision: 'Accept' } })).ok()).toBe(true)
    await expect.poll(async () => (await (await request.get(proposalPath)).json()).phase, { timeout: 10_000 }).toBe('ApplyFailed')
    const starts: number[] = []
    page.on('response', (response) => {
      if (response.request().method() === 'POST' && new URL(response.url()).pathname === `${draftPath}/implementation-runs`) starts.push(response.status())
    })

    await page.goto(`/-/improve/${draftId}`)
    const stopped = page.getByRole('status').filter({ hasText: STOPPED.title })
    await expect(stopped).toContainText(STOPPED.reason)
    const resubmit = stopped.getByRole('button', { name: 'もう一度提案する', exact: true })
    await expect(resubmit).toBeEnabled()
    await expect(page.getByText('基盤の担当者')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('apply-failed-desktop.png'), fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(resubmit).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('apply-failed-390.png'), fullPage: true })
    await page.setViewportSize({ width: 1280, height: 900 })

    // The proposer writes in the session; the AI answers, and the proposal can still be sent again.
    const composer = page.getByRole('textbox')
    await expect(composer).toBeEnabled()
    await composer.fill('並び替えも足せますか')
    await composer.press('Enter')
    await expect(page.getByText('「並び替えも足せますか」ですね', { exact: false })).toBeVisible({ timeout: 15_000 })
    await expect(resubmit).toBeEnabled()

    // Sent again as it is: one run, then the proposal awaits the owner's review.
    await resubmit.click()
    const outcome = page.getByTestId('proposal-outcome').last()
    await expect(outcome.getByText('確認待ち', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(STOPPED.title)).toHaveCount(0)
    await expect(page.getByRole('textbox')).toBeDisabled()
    expect(starts).toEqual([202])
    expect((await (await request.get(proposalPath)).json()).phase).toBe('Proposed')
    await page.screenshot({ path: testInfo.outputPath('apply-failed-resubmitted.png'), fullPage: true })
  })
})
