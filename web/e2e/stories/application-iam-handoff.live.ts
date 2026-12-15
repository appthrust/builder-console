import { expect, test } from '@playwright/test'
import {
  audit, continuity, handoffInput, handoffMessage, hasRequestState, hiddenIntake, minePath,
  openActor, personalApp, privateStep, requirePrivateRunner, requireProof, target,
  type Actor, type Handoff,
} from '../support/application-iam-handoff'
import { verifyPublishedApp } from '../support/published-app'

// Run individually with `bun x playwright test --config e2e/playwright.iam.config.ts`.
// Private directory: pinned review.json and two already signed-in browser states
// (former.json, owner.json). Keep those files outside the checkout and reports.
// hidden → external migration and activation.json → externally pinned approval.json
// (APPTHRUST_E2E_IAM_HANDOFF_APPROVAL_SHA256) → approve (the only writes) →
// before-removal → external Console removal → after-removal. Keep the plan and
// approval pins through removal. The fixture owner owns eventual cleanup.
test.describe('Personal application ownership handoff @live @story', () => {

  const write = process.env.APPTHRUST_E2E_IAM_HANDOFF_PHASE === 'approve'
  let input: Handoff
  test.beforeAll(async ({}, info) => {
    requirePrivateRunner(info)
    input = await privateStep(async () => handoffInput())
  })
  test(`the former owner needs a new app-user grant and Platform keeps it without Console ${write ? '@write' : '@read'}`, async ({ browser }) => privateStep(async () => {
    const run = input
    const owner = await openActor(browser, run, 'owner')
    try {
      const former = await openActor(browser, run, 'former')
      try {
        await Promise.all([owner.identify(), former.identify()])
        const access = await target(run, owner)
        if (run.phase === 'hidden') {
          await test.step('Legacy personal app is hidden after the owner change', async () => {
            await personalApp(run, owner)
            await hiddenIntake(run, former)
            const page = await former.context.newPage()
            const response = await page.goto(run.mapping.origin)
            requireProof(response?.ok() && page.url() === `${run.consoleOrigin}/-/request-access/${run.name}?reason=unknown_app`,
              'The normal URL did not lead to the legacy non-disclosure page')
            await expect(page.getByRole('heading', { name: 'このアプリは見つかりません', exact: true })).toBeVisible()
            await expect(page.getByRole('button', { name: 'アクセスをリクエスト', exact: true })).toHaveCount(0)
            await expect(page.getByText(run.expectedText, { exact: true })).toHaveCount(0)
            former.clean()
            owner.clean()
            run.finish()
          })
        } else if (run.phase === 'approve') {
          await test.step('Only a verified migration opens this member request', async () => {
            const personalURL = await personalApp(run, owner)
            await requestAndApprove(run, former, owner, personalURL)
          })
        } else {
          await test.step(`Platform-only readback: ${run.phase}`, async () => {
            await verifyPublishedApp(await former.context.newPage(), run.mapping.origin, run.expectedText)
            await former.identify()
            former.clean()
            owner.clean()
            await continuity(run, owner, former, access)
          })
        }
      } finally { await former.context.close() }
    } finally { await owner.context.close() }
  }))
})

async function requestAndApprove(run: Extract<Handoff, { phase: 'approve' }>, former: Actor, owner: Actor, personalURL: string) {
  const { origin } = run.mapping
  requireProof(await hasRequestState(run, former, 'available'),
    'Former owner must be eligible but not granted or already pending')

  // Follow the real app denial link. Do not construct a request page and navigate
  // to it: that would miss a stale legacy authorizer or an unsafe return target.
  const page = await former.context.newPage()
  let denied = await page.goto(origin, { waitUntil: 'commit' })
  while (denied?.url() === `${origin}/` && denied.status() === 503 && denied.headers()['x-appthrust-startup-screen'] === 'starting') {
    denied = await page.mainFrame().waitForNavigation({ waitUntil: 'commit' })
  }
  requireProof(denied?.status() === 403 && denied.url() === `${origin}/` && page.url() === denied.url(),
    'Expected an app-enforced denial at the original URL')
  const link = page.getByRole('link')
  const requestURL = `${run.dashboardOrigin}/application-access/request?target=${encodeURIComponent(origin)}`
  requireProof(await link.getAttribute('href') === requestURL, 'Expected the exact Platform request link')
  await expect(page.getByText(run.expectedText, { exact: true })).toHaveCount(0)
  await link.click()
  await page.waitForURL(requestURL)
  const card = page.locator('[data-application-access-self-service="request"]')
  await expect(card).toHaveAttribute('data-application-access-state', 'available')
  await expect(card.locator('[data-application-access-target]')).toHaveText(new URL(origin).host)
  const message = handoffMessage(run)
  await card.locator('[data-application-access-message]').fill(message)
  await former.identify()
  await target(run, owner)
  run.start(await audit(run, owner))
  const submitted = await former.click(card.locator('[data-application-access-submit]'), run.dashboardOrigin + minePath, { target: origin, message })
  const { requestId } = submitted
  await expect(card).toHaveAttribute('data-application-access-state', 'pending')
  requireProof(await hasRequestState(run, former, { pending: requestId }), 'Request did not persist on Platform')

  const manage = await owner.context.newPage()
  await manage.goto(personalURL)
  await expect(manage.getByTestId('header-access-status')).toHaveText('利用者をアプリごとに管理')
  await manage.getByRole('button', { name: '共有', exact: true }).click()
  const requests = manage.getByRole('dialog', { name: '共有', exact: true })
    .getByRole('region', { name: 'アクセスのリクエスト', exact: true })
  const row = requests.getByTestId(`audience-request-${requestId}`)
  await expect(row.getByText(run.former.subject, { exact: true })).toBeVisible()
  await expect(row.getByText(`発行元 ${run.former.issuer}`, { exact: true })).toBeVisible()
  await expect(row.getByText(message, { exact: true })).toBeVisible()
  await target(run, owner)
  await personalApp(run, owner)
  const url = `${run.consoleOrigin}${run.access}/requests/${requestId}/approve`
  const decision = await owner.click(row.getByRole('button', { name: '利用を承認', exact: true }), url, {}, submitted)
  await expect.poll(() => hasRequestState(run, former, 'granted'), { timeout: 30_000, intervals: [500, 1_000, 2_000] }).toBe(true)
  const opened = await former.context.newPage()
  await verifyPublishedApp(opened, origin, run.expectedText)
  former.clean()
  owner.clean()
  run.finish({ requestId, request: submitted.request, submitId: submitted.operationId, approveId: decision.operationId })
}
