import { isDeepStrictEqual } from 'node:util'
import { expect, test } from '@playwright/test'
import {
  audit, continuity, handoffInput, minePath, openActor, personalApp, requireProof, target,
  type Actor, type Handoff,
} from '../support/application-iam-handoff'
import { verifyPublishedApp } from '../support/published-app'

// Run individually with `bun x playwright test --config e2e/playwright.iam.config.ts`.
// Private directory: pinned review.json and two already signed-in browser states
// (former.json, owner.json). Keep those files outside the checkout and reports.
// hidden → external migration and activation.json → approve (the only writes) →
// before-removal → external Console removal → after-removal. The fixture owner
// retains the request and grant through comparison and owns eventual cleanup.
test.describe('Personal application ownership handoff @live @story', () => {

  const write = process.env.APPTHRUST_E2E_IAM_HANDOFF_PHASE === 'approve'
  test(`the former owner needs a new app-user grant and Platform keeps it without Console ${write ? '@write' : '@read'}`, async ({ browser }) => {
    const run = handoffInput()
    const owner = await openActor(browser, run, 'owner')
    try {
      const former = await openActor(browser, run, 'former')
      try {
        await Promise.all([owner.identify(), former.identify()])
        const access = await target(run, owner)
        if (run.phase === 'hidden') {
          await test.step('Legacy personal app is hidden after the owner change', async () => {
            await personalApp(run, owner)
            await former.identify(run.consoleOrigin)
            await former.get(`/api/console/apps/${run.mapping.consoleAppId}`, run.consoleOrigin, 404)
            const legacy = await former.get(`/api/console/access-requests/mine?appName=${run.name}`, run.consoleOrigin)
            requireProof(isDeepStrictEqual(legacy, { appName: run.name, exists: false }) &&
              isDeepStrictEqual(await former.mine(), { exists: false }), 'Legacy or Platform self-service disclosed the private app')
            const page = await former.context.newPage()
            const response = await page.goto(run.mapping.origin)
            requireProof(response?.ok() && page.url() === `${run.consoleOrigin}/-/request-access/${run.name}?reason=unknown_app`,
              'The normal URL did not lead to the legacy non-disclosure page')
            await expect(page.getByRole('heading', { name: 'このアプリは見つかりません', exact: true })).toBeVisible()
            await expect(page.getByRole('button', { name: 'アクセスをリクエスト', exact: true })).toHaveCount(0)
            await expect(page.getByText(run.expectedText, { exact: true })).toHaveCount(0)
            former.clean()
            run.record('hidden', { since: new Date().toISOString() })
          })
        } else if (run.phase === 'approve') {
          await test.step('Only a verified migration opens this member request', async () => {
            const personalURL = await personalApp(run, owner)
            await audit(run, owner)
            await requestAndApprove(run, former, owner, personalURL)
          })
        } else {
          await test.step(`Platform-only readback: ${run.phase}`, async () => {
            const mine = await former.mine()
            requireProof(mine.exists && mine.state === 'granted' && mine.returnUrl === run.mapping.origin,
              'The former owner no longer has access to the original URL')
            if (run.phase === 'after-removal') {
              await verifyPublishedApp(await former.context.newPage(), run.mapping.origin, run.expectedText)
              former.clean()
            }
            await continuity(run, owner, access)
          })
        }
      } finally { await former.context.close() }
    } finally { await owner.context.close() }
  })
})

async function requestAndApprove(run: Extract<Handoff, { phase: 'approve' }>, former: Actor, owner: Actor, personalURL: string) {
  const { origin, project, app } = run.mapping
  const mine = await former.mine()
  requireProof(mine.exists && mine.state === 'available' && mine.returnUrl === origin && !mine.id,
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
  const message = `Access for ${run.name}`
  await card.locator('[data-application-access-message]').fill(message)
  await former.identify()
  run.record('write-started', { plan: run.plan })
  const submitted = await former.click(card.locator('[data-application-access-submit]'), run.dashboardOrigin + minePath, { target: origin, message })
  const requestId = submitted.resource.id
  requireProof(submitted.operation.type === 'applications.access.requests.submit' && submitted.resource.state === 'pending' &&
    submitted.resource.message === message, 'Expected a new pending member request')
  await expect(card).toHaveAttribute('data-application-access-state', 'pending')
  const pending = await former.mine()
  requireProof(pending.exists && pending.id === requestId && pending.state === 'pending', 'Request did not persist on Platform')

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
  await owner.identify(run.consoleOrigin)
  const url = `${run.consoleOrigin}${run.access}/requests/${encodeURIComponent(requestId)}/approve`
  const decision = await owner.click(row.getByRole('button', { name: '利用を承認', exact: true }), url, {})
  requireProof(decision.operation.type === 'applications.access.requests.approve' && decision.resource.id === requestId &&
    decision.operation.resource.projectId === project && decision.operation.resource.applicationId === app &&
    ['applying', 'approved'].includes(decision.resource.state), 'Wrong approval or target')
  await expect.poll(async () => {
    const current = await former.mine()
    return current.exists && current.state === 'granted' && current.returnUrl === origin
  }, { timeout: 30_000, intervals: [500, 1_000, 2_000] }).toBe(true)
  const opened = await former.context.newPage()
  await verifyPublishedApp(opened, origin, run.expectedText)
  former.clean()
  owner.clean()
  run.record('approved', { plan: run.plan, requestId, submitId: submitted.operation.id, approveId: decision.operation.id })
}
