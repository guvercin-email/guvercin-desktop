import { existsSync } from 'node:fs'
import { defineConfig, devices } from '@playwright/test'

const systemBrowsers = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
]
const executablePath = process.platform === 'darwin' && !process.env.CI
  ? systemBrowsers.find((path) => existsSync(path))
  : undefined
const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:4174'
const { hostname, port } = new URL(baseURL)

export default defineConfig({
  testDir: './e2e',
  outputDir: './.playwright.local',
  forbidOnly: Boolean(process.env.CI),
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    locale: 'en-US',
    // Tracing injects scripts into the sandboxed HTML mail iframe.
    screenshot: 'only-on-failure',
    launchOptions: { executablePath },
  },
  webServer: {
    command: `npm run dev:demo -- --host ${hostname} --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
  },
})
