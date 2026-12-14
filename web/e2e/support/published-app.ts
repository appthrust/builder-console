import type { Page } from '@playwright/test'

/** Use a fresh page in the actor's signed-in context. The app, not the probe, must reload the startup screen. */
export async function verifyPublishedApp(page: Page, publishedUrl: string, expectedText: string, timeout = 65_000) {
  const target = new URL(publishedUrl)
  target.hash = ''
  const deadline = performance.now() + timeout
  const remaining = () => {
    const ms = deadline - performance.now()
    if (ms <= 0) throw new Error('Published app verification timeout')
    return ms
  }
  let response = await page.goto(target.href, { waitUntil: 'commit', timeout: remaining() })
  while (true) {
    if (!response || response.url() !== target.href) throw new Error('Navigation did not reach the published URL')
    if (response.status() === 200) break
    if (response.status() !== 503 || response.headers()['x-appthrust-startup-screen'] !== 'starting') {
      throw new Error(`Published app returned HTTP ${response.status()}`)
    }
    // waitForURL would match the current document. Only a new top-level navigation can prove the reload;
    // the startup page's own fetch can already return 200 while the user still sees the spinner.
    response = await page.mainFrame().waitForNavigation({ waitUntil: 'commit', timeout: remaining() })
  }
  await page.getByText(expectedText, { exact: true }).first().waitFor({ state: 'visible', timeout: remaining() })
  if (page.url().split('#')[0] !== target.href) throw new Error('App content appeared outside the published URL')
}
