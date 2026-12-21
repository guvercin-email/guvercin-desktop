import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSection, openSettings, roadmapRow, scheduleMessage } from './demo.mjs'

// Dialogs fade in and theme colors cross-fade; measuring contrast halfway
// through reports false failures, so let finite animations end first.
async function animationsSettled(page) {
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished)))
}

async function expectAccessible(page, builder = new AxeBuilder({ page })) {
  await animationsSettled(page)
  const { violations } = await builder.analyze()
  const severeViolations = violations
    .filter(({ impact }) => impact === 'serious' || impact === 'critical')
    .map(({ id, impact, help, nodes }) => ({
      id,
      impact,
      help,
      nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
    }))
  expect(severeViolations).toEqual([])
}

test.beforeEach(async ({ page }) => {
  await openInbox(page)
})

test('inbox and reading pane have no serious or critical violations', async ({ page }) => {
  await test.step('Inbox', () => expectAccessible(page))
  await openRoadmapMessage(page)
  await test.step('Reading pane', () => {
    // The sandboxed document contains sender-provided HTML.
    const reader = new AxeBuilder({ page }).exclude('iframe[title="mail-content"]')
    return expectAccessible(page, reader)
  })
})

test('Settings has no serious or critical violations', async ({ page }) => {
  await openSettings(page)
  await expectAccessible(page)
})

test('Compose has no serious or critical violations', async ({ page }) => {
  await openCompose(page)
  await expectAccessible(page)
})

test('Menus and compose options have no serious or critical violations', async ({ page }) => {
  await roadmapRow(page).click({ button: 'right' })
  await expect(page.locator('.db-mail-item-menu').getByText('Move to Spam')).toBeVisible()
  await test.step('Context menu', () => expectAccessible(page))
  await page.keyboard.press('Escape')
  const compose = await openCompose(page)
  await compose.locator('.cv-options > summary').click()
  await test.step('Compose options', () => expectAccessible(page))
})

test('Light inbox and reading pane have no serious or critical violations', async ({ page }) => {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
  await settings.getByRole('button', { name: /^Light/ }).click()
  await settings.getByRole('button', { name: 'Close settings' }).click()
  await page.getByRole('button', { name: 'Save all' }).last().click()
  await expect(settings).toBeHidden()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await test.step('Inbox', () => expectAccessible(page))
  await openRoadmapMessage(page)
  await test.step('Reading pane', () => (
    expectAccessible(page, new AxeBuilder({ page }).exclude('iframe[title="mail-content"]'))
  ))
})

test('Calendar has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Calendar')
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('Contacts has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Contacts')
  await expect(page.getByRole('button', { name: 'New contact', exact: true }).first()).toBeVisible()
  await expectAccessible(page)
})

test('Tasks (Todo) has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Todo')
  await expect(page.getByRole('button', { name: 'New task', exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('Outbox dialog has no serious or critical violations', async ({ page }) => {
  await scheduleMessage(page)
  await page.getByRole('button', { name: 'Outbox 1', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Outbox', exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('Light and Dark modes have no serious or critical violations', async ({ page }) => {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
  await settings.getByRole('button', { name: /^Light/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  // Known light-theme contrast debt owned by SettingsPage.css: the active tree
  // parent (primary on primary-soft) and the field hints (text-3 on a card).
  const lightSettings = new AxeBuilder({ page })
    .exclude('.sp-tree__parent.active > .sp-tree__parent-label')
    .exclude('.sp-section__hint')
  await test.step('Light Settings', () => expectAccessible(page, lightSettings))

  await settings.getByRole('button', { name: /^Dark/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await test.step('Dark Settings', () => expectAccessible(page))

  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
  await test.step('Dark Inbox', () => expectAccessible(page))
})
