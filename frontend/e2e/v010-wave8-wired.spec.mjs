import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openInbox, openSection, openSettings, trackBrowserErrors } from './demo.mjs'

const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const browserErrors = new WeakMap()
const externalRequests = new WeakMap()
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Europe/Istanbul', serviceWorkers: 'block' })

test.beforeEach(async ({ page, context, baseURL }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  const requests = []
  externalRequests.set(page, requests)
  // Keep the demo server and its Vite socket available, including during startup.
  const origin = new URL(baseURL).origin
  const external = url => /^https?:$/.test(url.protocol) && url.origin !== origin
  context.on('request', request => {
    if (external(new URL(request.url()))) requests.push(request.url())
  })
  await context.route(external, route => route.abort())
  await context.routeWebSocket(url => url.origin !== origin.replace(/^http/, 'ws'), socket => {
    requests.push(socket.url())
    socket.close()
  })
})

test.beforeEach(async ({ page }) => {
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect.soft(externalRequests.get(page), 'External network requests').toEqual([])
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

async function useTheme(page, theme) {
  await page.evaluate((name) => {
    localStorage.setItem('theme_mode', 'manual')
    localStorage.setItem('theme_name', name)
    window.dispatchEvent(new Event('guvercin-theme-changed'))
  }, theme)
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
}

async function expectWcagAA(page, selector) {
  await expect(page.locator(selector)).toBeVisible()
  // Measure the final theme colors, after the cross-fade and dialog animations.
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map(animation => animation.finished)))
  const { violations, passes } = await new AxeBuilder({ page }).include(selector).withTags(WCAG_AA).analyze()
  expect(violations.map(({ id, impact, help, nodes }) => ({
    id, impact, help, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  })), selector).toEqual([])
  expect(passes.map(rule => rule.id), `Contrast measured in ${selector}`).toContain('color-contrast')
}

async function escapeDialog(page, dialog) {
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
}

for (const theme of ['light', 'dark']) {
  test(`Wave 8 · Command Palette opens both drawers by keyboard · ${theme}`, async ({ page }) => {
    await useTheme(page, theme)
    const palette = page.getByRole('dialog', { name: 'Command Palette', exact: true })
    const input = palette.getByRole('combobox')
    const trigger = button(page, 'New Mail')
    await trigger.focus()
    await page.keyboard.press('ControlOrMeta+k')
    await expect(input).toBeFocused()
    await expectWcagAA(page, '.cp-v2')
    await escapeDialog(page, palette)
    await expect(trigger).toBeFocused()

    for (const [command, title, selector] of [
      ['Attachment Hub', 'Attachment hub', '.ahd-drawer'],
      ['Scheduled Send Queue', 'Scheduled send queue', '.scheduled-send-drawer'],
    ]) {
      await page.keyboard.press('ControlOrMeta+k')
      await expect(input).toBeFocused()
      await input.fill(`> ${command}`)
      await expect(palette.getByRole('option', { selected: true })).toHaveText(command)
      await expectWcagAA(page, '.cp-v2')
      await input.press('Enter')
      await expect(palette).toBeHidden()
      const drawer = page.getByRole('dialog', { name: title, exact: true })
      await expect(drawer).toBeVisible()
      await expectWcagAA(page, selector)
      await escapeDialog(page, drawer)
      await expect(palette).toBeHidden()
    }
  })
}

for (const [category, panel, cards] of [
  ['Security', 'Encryption', ['OpenPGP Key Health', 'Privacy & tracker shield', 'Backup integrity & recovery kit']],
  ['Email', 'Identities & Snippets', ['Signature studio', 'Local email migration planner']],
]) {
  test(`Wave 8 · Settings renders the ${panel} cards`, async ({ page }) => {
    const settings = await openSettings(page)
    await button(settings, category).click()
    await button(settings, panel).click()
    for (const title of cards) {
      const disclosure = settings.locator('details').filter({ has: page.locator('summary').filter({ hasText: title }) })
      await disclosure.locator('summary').click()
      await expect(disclosure.getByRole('heading', { name: title, exact: true })).toBeVisible()
    }
  })
}

test('Wave 8 · Find duplicates opens the contact merge dialog', async ({ page }) => {
  await openSection(page, 'Contacts')
  const trigger = button(page, 'Find duplicates')
  await expect(trigger).toBeVisible()
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Duplicate contacts', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  await escapeDialog(page, dialog)
  await expect(trigger).toBeFocused()
})
