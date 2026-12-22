import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSection, openSettings } from './demo.mjs'

async function expectAccessible(builder) {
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
  await test.step('Inbox', () => expectAccessible(new AxeBuilder({ page })))
  await openRoadmapMessage(page)
  await test.step('Reading pane', () => {
    // The sandboxed document contains sender-provided HTML.
    const reader = new AxeBuilder({ page }).exclude('iframe[title="mail-content"]')
    return expectAccessible(reader)
  })
})

test('Settings has no serious or critical violations', async ({ page }) => {
  await openSettings(page)
  await expectAccessible(new AxeBuilder({ page }))
})

test('Compose has no serious or critical violations', async ({ page }) => {
  await openCompose(page)
  await expectAccessible(new AxeBuilder({ page }))
})

test('Calendar has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Calendar')
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeVisible()
  await expectAccessible(new AxeBuilder({ page }))
})

test('Contacts has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Contacts')
  await expect(page.getByRole('button', { name: 'New contact', exact: true }).first()).toBeVisible()
  await expectAccessible(new AxeBuilder({ page }))
})

test('Tasks (Todo) has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Todo')
  await expect(page.getByRole('button', { name: 'New task', exact: true })).toBeVisible()
  await expectAccessible(new AxeBuilder({ page }))
})

test('Outbox dialog has no serious or critical violations', async ({ page }) => {
  await page.getByRole('button', { name: /^Outbox( \d+)?$/ }).click()
  await expect(page.getByRole('dialog', { name: 'Outbox', exact: true })).toBeVisible()
  await expectAccessible(new AxeBuilder({ page }))
})

test('Subscriptions dialog has no serious or critical violations', async ({ page }) => {
  await page.getByRole('button', { name: 'Subscriptions', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Subscriptions', exact: true })
  const lumen = dialog.getByRole('listitem').filter({ hasText: 'digest@lumen.design' })
  await expect(lumen).toBeVisible()
  await test.step('List', () => expectAccessible(new AxeBuilder({ page })))
  await lumen.getByRole('button', { name: 'Move to Trash', exact: true }).click()
  await expect(lumen.getByRole('group')).toContainText('Move all messages from Lumen Design Digest to Trash?')
  await test.step('Trash confirmation', () => expectAccessible(new AxeBuilder({ page })))
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('Light and Dark modes have no serious or critical violations', async ({ page }) => {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
  await settings.getByRole('button', { name: /^Light/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await test.step('Light Settings', () => expectAccessible(new AxeBuilder({ page })))

  await settings.getByRole('button', { name: /^Dark/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await test.step('Dark Settings', () => expectAccessible(new AxeBuilder({ page })))

  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
  await test.step('Dark Inbox', () => expectAccessible(new AxeBuilder({ page })))
})
