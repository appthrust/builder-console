import { defineConfig } from '@playwright/test'

// This story uses real, pre-authenticated sessions. Keep it out of *.spec.ts
// discovery, the mock server, the reset fixture and the mock artifact reporters.
export default defineConfig({
  testDir: './stories',
  testMatch: '**/application-iam-handoff.live.ts',
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  reporter: 'list',
  use: {
    screenshot: 'off', trace: 'off', video: 'off',
    launchOptions: process.env.APPTHRUST_E2E_CHROME_EXECUTABLE_PATH
      ? { executablePath: process.env.APPTHRUST_E2E_CHROME_EXECUTABLE_PATH }
      : undefined,
  },
})
