import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, trackBrowserErrors } from './demo.mjs'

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

for (const theme of ['light', 'dark']) {
  test.describe(`Wave 7 · ${theme} · WCAG AA`, () => {
    test('Command Palette v2 filters commands, navigates and closes on Escape', async ({ page }) => {
      // DashboardPage still imports v1. Exercise v2 with the real dashboard
      // shortcut and actions until the dashboard switches to the v2 module.
      await page.route(url => url.pathname === '/src/components/CommandPalette.jsx', route =>
        route.fulfill({
          contentType: 'application/javascript',
          body: "export { default } from '/src/components/CommandPaletteV2.jsx'",
        }))
      await openInbox(page)
      await useTheme(page, theme)
      const trigger = button(page, 'New Mail')
      await trigger.press('ControlOrMeta+k')
      const dialog = page.getByRole('dialog', { name: 'Command Palette', exact: true })
      const input = dialog.getByRole('combobox', { name: 'Type a command or search...' })
      const results = dialog.getByRole('listbox', { name: 'Search results' })
      const options = results.getByRole('option')
      await expect(input).toBeFocused()
      await input.fill('> Subscriptions')
      await expect(options).toHaveCount(1)
      await expect(options).toContainText('Subscriptions')
      await input.fill('> mail')
      await expect(options.nth(1)).toBeVisible()
      async function expectActive(index) {
        const option = options.nth(index)
        await expect(option).toHaveAttribute('aria-selected', 'true')
        await expect(input).toHaveAttribute('aria-activedescendant', await option.getAttribute('id'))
        await expect(input).toBeFocused()
      }
      await expectActive(0)
      await input.press('ArrowDown')
      await expectActive(1)
      await expectWcagAA(page, '.cp-v2')
      await input.press('ArrowUp')
      await expectActive(0)
      await input.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(trigger).toBeFocused()
    })

    test('Variable templates preview required fields and insert into the draft', async ({ page }) => {
      await openInbox(page)
      await useTheme(page, theme)
      const compose = await openCompose(page)
      const trigger = button(compose, 'Variable templates')
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: 'Templates', exact: true })
      await dialog.getByRole('combobox', { name: 'Template' }).selectOption({ label: 'Out of office' })
      const insert = button(dialog, 'Insert into draft')
      await expect(insert).toBeDisabled()
      await dialog.getByRole('textbox', { name: 'Return date' }).fill('Friday')
      await dialog.getByRole('textbox', { name: 'Backup contact' }).fill('Priya')
      await dialog.getByRole('textbox', { name: 'Sender name' }).fill('Alex')
      const preview = dialog.getByRole('region', { name: 'Preview' })
      await expect(preview).toContainText('Out of office until Friday')
      await expect(preview).toContainText('please contact Priya')
      await expectWcagAA(page, '.template-fill')
      await insert.click()
      await expect(dialog).toBeHidden()
      await expect(compose.getByPlaceholder('Subject', { exact: true })).toHaveValue('Out of office until Friday')
      await expect(compose.locator('.ProseMirror')).toContainText('please contact Priya')
      await trigger.click()
      await button(dialog, 'Cancel').click()
      await expect(dialog).toBeHidden()
      await expect(compose.locator('.ProseMirror')).toContainText('please contact Priya')
    })

    test('Local AI gates cited actions on model selection and tone on a draft', async ({ page }) => {
      await openInbox(page)
      await useTheme(page, theme)
      await openRoadmapMessage(page)
      const trigger = button(page, 'Local AI')
      await expect(trigger).toHaveCount(0)
      async function enable(model) {
        await page.evaluate(model => {
          localStorage.setItem('guvercin.localAi', JSON.stringify({ enabled: true, provider: 'ollama', model }))
          window.dispatchEvent(new Event('guvercin:local-ai-preferences'))
        }, model)
        await trigger.press('Enter')
        await expect(trigger).toHaveAttribute('aria-expanded', 'true')
      }
      await enable('')
      const actions = page.locator('.lai-v2')
      await expect(actions).toHaveCount(0)
      await expect(button(page.locator('.local-ai-panel'), 'Draft Reply')).toBeDisabled()
      await enable('guvercin-demo')
      await expect(actions).toHaveAccessibleName('Local AI')
      await expect(actions.getByText('Demo mode')).toBeVisible()
      for (const name of ['Action Items', 'Find meeting times', 'Cited summary']) {
        await expect(button(actions, name)).toBeVisible()
        await expect(button(actions, name)).toBeEnabled()
      }
      const polish = button(actions, 'Polish tone')
      await expect(polish).toBeVisible()
      await expect(polish).toBeDisabled()
      await button(actions, 'Action Items').press('Enter')
      await expect(button(actions, 'Add to Todo')).toBeEnabled()
      await expectWcagAA(page, '.lai-v2')
      await button(page.locator('.local-ai-panel'), 'Draft Reply').click()
      await expect(polish).toBeEnabled()
      await actions.getByRole('combobox', { name: 'Reply tone' }).selectOption('friendly')
      await polish.press('Enter')
      await expect(actions.locator('[aria-live="polite"]')).toContainText('Hi!')
    })
  })
}

test('Newsletter dark-mode contrast rescue stays selected until turned off', async ({ page }) => {
  await openInbox(page)
  await useTheme(page, 'dark')
  await page.locator('.db-mail-subject', { hasText: 'Five type pairings that survive dark mode' }).click()
  const body = page.locator('iframe[title="mail-content"]').contentFrame().getByText(/twenty-two font pairings/)
  await expect(body).toBeVisible()
  const trigger = button(page, 'Reading options')
  await trigger.click()
  const panel = page.getByRole('dialog', { name: 'Reading options' })
  const rescue = panel.getByRole('checkbox', { name: 'Dark-mode contrast rescue' })
  await expect(rescue).not.toBeChecked()
  await rescue.check()
  await expect(rescue).toBeChecked()
  await expectWcagAA(page, '.reader-type__panel')
  await rescue.press('Escape')
  await expect(panel).toBeHidden()
  await trigger.click()
  await expect(rescue).toBeChecked()
  await rescue.uncheck()
  await expect(rescue).not.toBeChecked()
  await expect(body).toBeVisible()
})

test('The unmodified demo opens the command palette from the keyboard', async ({ page }) => {
  await openInbox(page)
  await button(page, 'Subscriptions').press('ControlOrMeta+k')
  const dialog = page.getByRole('dialog', { name: 'Command Palette', exact: true })
  const input = dialog.getByRole('combobox')
  await expect(input).toBeFocused()
  await input.fill('Subscriptions')
  await expect(dialog.getByRole('option', { name: /Subscriptions/ })).toBeVisible()
  await input.press('Escape')
  await expect(dialog).toBeHidden()
})
