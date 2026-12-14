import { expect, test, withExpectedFailures } from '../support/fixtures'
import { verifyPublishedApp } from '../support/published-app'

const url = 'https://inventory.commerce.appthrust.test/'
const inventory = 'コピー用紙 A4'
const contentType = 'text/html; charset=utf-8'
const starting = { 'X-AppThrust-Startup-Screen': 'starting' }
const startupFailure = { method: 'GET', path: '/', status: 503, count: 1, reason: 'the published app is starting' } as const

test.describe('Opening the published inventory app @mock @story', () => {
  test('a warm app opens directly', async ({ page }) => {
    await page.route(url, route => route.fulfill({ contentType, body: `<p>${inventory}</p>` }))
    await verifyPublishedApp(page, url, inventory)
  })

  test('the startup page polls and reloads into the app without a manual retry', async ({ page }) => {
    let polled = false
    await page.route(url, route => {
      if (route.request().headers()['x-appthrust-startup-poll'] === '1') {
        polled = true
        return route.fulfill({ body: 'ready' })
      }
      if (polled) return route.fulfill({ contentType, body: `<p>${inventory}</p>` })
      return route.fulfill({ status: 503, headers: starting, contentType, body: `
        <p>Starting your app</p><script>
          fetch(location.href, { headers: { 'X-AppThrust-Startup-Poll': '1' } }).then(() => location.reload())
        </script>` })
    })
    await withExpectedFailures([startupFailure], async () => {
      await verifyPublishedApp(page, url, inventory)
    })
  })

  test('an ordinary 503 is not a startup screen even if the text matches', async ({ page }) => {
    await page.route(url, route => route.fulfill({ status: 503, contentType, body: 'アプリを起動しています' }))
    await withExpectedFailures([{ ...startupFailure, reason: 'the upstream is unavailable' }], async () => {
      await expect(verifyPublishedApp(page, url, inventory)).rejects.toThrow('HTTP 503')
    })
  })

  test('an ordinary 503 after the startup screen fails even with the expected text', async ({ page }) => {
    await page.route(url, route => route.fulfill({ status: 503, contentType, body: `<p>${inventory}</p>` }))
    await page.route(url, route => route.fulfill({
      status: 503, headers: starting, contentType, body: '<script>location.reload()</script>',
    }), { times: 1 })
    await withExpectedFailures([{ ...startupFailure, count: 2, reason: 'the app fails after startup' }], async () => {
      await expect(verifyPublishedApp(page, url, inventory)).rejects.toThrow('HTTP 503')
    })
  })

  test('a ready poll without a document reload still times out', async ({ page }) => {
    await page.route(url, route => route.request().isNavigationRequest()
      ? route.fulfill({ status: 503, headers: starting, contentType, body: `<p>${inventory}</p><script>fetch(location.href)</script>` })
      : route.fulfill({ body: 'ready' }))
    await withExpectedFailures([startupFailure], async () => {
      await expect(verifyPublishedApp(page, url, inventory, 1_000)).rejects.toThrow(/timeout/i)
    })
  })

  test('a 200 redirected back to the console cannot satisfy the proof', async ({ page, baseURL }) => {
    const location = new URL('/api/console/me', baseURL).href
    await page.route(url, route => route.fulfill({ status: 302, headers: { location } }))
    await expect(verifyPublishedApp(page, url, inventory)).rejects.toThrow('did not reach the published URL')
    expect(page.url()).toBe(location)
  })

  test('a successful document must show the expected content', async ({ page }) => {
    await page.route(url, route => route.fulfill({ contentType, body: `<p hidden>${inventory}</p>` }))
    await expect(verifyPublishedApp(page, url, inventory, 1_000)).rejects.toThrow(/timeout/i)
  })
})
