import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openInbox, openSection, openSettings, roadmapRow, roadmapSubject, trackBrowserErrors } from './demo.mjs'

const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const browserErrors = new WeakMap()
const button = (scope, name) => scope.getByRole('button', { name, exact: true })

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Europe/Istanbul' })

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  // The demo seeds mail and events relative to the clock at first load.
  await page.clock.setFixedTime(new Date('2026-12-23T12:00:00+03:00'))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

async function expectWcagAA(page, selector) {
  await expect(page.locator(selector)).toBeVisible()
  // Wait for theme transitions and dialog animations before measuring contrast.
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished)))
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_AA).include(selector).analyze()
  expect(violations.map(({ id, impact, help, nodes }) => ({
    id, impact, help, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  })), `WCAG AA in ${selector}`).toEqual([])
}

async function selectPanel(settings, category, panel) {
  await button(settings, category).click()
  await button(settings, panel).click()
}

for (const theme of ['light', 'dark']) {
  test.describe(`v0.10 Wave 1–3 · WCAG AA (${theme})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.evaluate((name) => {
        localStorage.setItem('theme_mode', 'manual')
        localStorage.setItem('theme_name', name)
        window.dispatchEvent(new Event('guvercin-theme-changed'))
      }, theme)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    })

    test('Escape closes the local CSV preview and restores focus inside Attachments', async ({ page }) => {
      await button(page, 'Attachments').click()
      const hub = page.getByRole('dialog', { name: 'Attachments', exact: true })
      const filename = 'headcount-plan.csv'
      const card = hub.getByRole('listitem').filter({ hasText: filename })
      const preview = button(card, 'Preview')
      await expect(preview).toBeVisible()
      await expectWcagAA(page, '.attachments-hub')

      await preview.click()
      const dialog = page.getByRole('dialog', { name: `Preview · ${filename}`, exact: true })
      const table = dialog.getByRole('table', { name: filename })
      await expect(table.getByRole('columnheader')).toHaveText(['Team', 'Q3', 'Q4'])
      await expect(table.getByRole('row').filter({ hasText: 'Engineering' }).getByRole('cell'))
        .toHaveText(['Engineering', '8', '9'])
      await expect(button(dialog, 'Close')).toBeFocused()
      await expectWcagAA(page, '.attachment-preview')

      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(hub).toBeVisible()
      await expect(preview).toBeFocused()
    })

    test('pinning and unpinning moves a folder between Folders and Favorites', async ({ page }) => {
      const folder = (list) => button(page.getByRole('list', { name: list, exact: true }), 'Receipts')
      const regular = folder('Folders')
      const favorite = folder('Favorites')
      const menu = page.getByRole('menu', { name: 'Receipts', exact: true })

      await regular.click({ button: 'right' })
      await menu.getByRole('menuitemcheckbox', { name: 'Pin to Favorites', checked: false }).click()
      await expect(favorite).toBeFocused()
      await expect(regular).toHaveCount(0)
      await expectWcagAA(page, '.db-favorites')

      await favorite.click({ button: 'right' })
      await menu.getByRole('menuitemcheckbox', { name: 'Unpin from Favorites', checked: true }).click()
      await expect(regular).toBeFocused()
      await expect(favorite).toHaveCount(0)
    })

    test('Read later saves a message and the Reading list returns focus after Escape', async ({ page }) => {
      await roadmapRow(page).click({ button: 'right' })
      await button(page.locator('.db-mail-item-menu'), 'Read later').click()
      const trigger = page.getByRole('button', { name: /^Reading list\b/ })
      await trigger.press('Enter')
      const dialog = page.getByRole('dialog', { name: 'Reading list', exact: true })
      await expect(dialog.getByRole('button', { name: roadmapSubject })).toBeEnabled()
      await expect(dialog.getByText('Saved on this device: 1')).toBeVisible()
      await expectWcagAA(page, '.reading-queue')

      await button(dialog, 'Done').click()
      await expect(dialog.getByText('Use Read later to save messages here.')).toBeVisible()
      await expect(button(dialog, 'Close')).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(trigger).toBeFocused()
    })

    test('Receipt radar filters cached receipts with the keyboard', async ({ page }) => {
      await button(page, 'Receipts & renewals').click()
      const dialog = page.getByRole('dialog', { name: 'Receipt radar' })
      const tab = (name) => dialog.getByRole('tab', { name, exact: true })
      const panel = dialog.getByRole('tabpanel')
      const receipt = panel.getByRole('listitem').filter({ hasText: 'Your receipt from Studio Quarter' })
      await expect(tab('All')).toHaveAttribute('aria-selected', 'true')
      await expect(receipt).toContainText('240.00 USD')
      await expectWcagAA(page, '.rr-modal')

      // The demo inbox has receipts but no renewals or trials.
      await tab('All').press('End')
      await expect(tab('Renewals & Trials')).toBeFocused()
      await expect(panel).toHaveAccessibleName('Renewals & Trials')
      await expect(receipt).toHaveCount(0)
      await expect(panel.getByRole('status')).toHaveText('No matching messages')
      await page.keyboard.press('ArrowLeft')
      await expect(tab('Receipts')).toHaveAttribute('aria-selected', 'true')
      await expect(receipt).toBeVisible()
    })

    test('Theme Studio checks contrast live and Cancel discards the draft', async ({ page }) => {
      const settings = await openSettings(page)
      await selectPanel(settings, 'Appearance', 'Theme')
      const launch = button(settings, 'Open Theme Studio')
      await launch.click()
      const studio = page.getByRole('dialog', { name: 'Theme studio', exact: true })
      const meter = studio.getByRole('table', { name: 'WCAG AA contrast' })
      const pair = meter.getByRole('row').filter({ hasText: 'Primary text on background' })
      const ink = studio.getByRole('textbox', { name: 'Primary text HEX' })
      const original = await ink.inputValue()
      const background = await studio.getByRole('textbox', { name: 'Background HEX' }).inputValue()
      await expect(studio.getByRole('status')).toHaveText('5 of 5 contrast checks passed.')
      await expect(button(studio, 'Apply')).toBeEnabled()
      await expectWcagAA(page, '.theme-studio')

      await ink.fill(background)
      await expect(pair.getByRole('cell')).toHaveText(['1.00:1', '4.5:1', 'Fail'])
      await expect(button(studio, 'Apply')).toBeDisabled()
      await ink.fill(theme === 'light' ? '#000000' : '#ffffff')
      await expect(pair.getByRole('cell', { name: 'Pass' })).toBeVisible()
      await expect(button(studio, 'Apply')).toBeEnabled()
      await button(studio, 'Cancel').click()
      await expect(studio).toBeHidden()
      await expect(launch).toBeFocused()
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      await expect(settings.getByRole('region', { name: 'Unsaved settings' })).toHaveCount(0)
      await launch.click()
      await expect(ink).toHaveValue(original)
    })

    test('Notifications saves the digest window and quiet-hours VIP bypass', async ({ page }) => {
      const settings = await openSettings(page)
      await selectPanel(settings, 'Email', 'Notifications')
      const digest = settings.getByRole('combobox', { name: 'Group new mail notifications' })
      const quiet = settings.getByRole('checkbox', { name: 'Silence notifications during quiet hours' })
      const bypass = settings.getByRole('checkbox', { name: 'Allow VIP senders during quiet hours' })
      await expect(digest.getByRole('option')).toHaveText(['Off', '1 minute', '5 minutes', '15 minutes'])
      await digest.selectOption({ label: '5 minutes' })
      await expect(bypass).toBeDisabled()
      await quiet.check()
      await bypass.check()
      const vip = settings.getByPlaceholder('name@example.com')
      await vip.fill('priya@example.com')
      await vip.press('Enter')
      await expectWcagAA(page, '.sp-section:has(#sp-digest-window)')
      await button(settings, 'Save').click()
      await expect(settings.getByText('Notification preferences saved.')).toBeVisible()

      await button(settings, 'Close settings').click()
      await expect(settings).toBeHidden()
      await selectPanel(await openSettings(page), 'Email', 'Notifications')
      await expect(digest).toHaveValue('300')
      await expect(quiet).toBeChecked()
      await expect(bypass).toBeChecked()
      await expect(settings.getByText('priya@example.com', { exact: true })).toBeVisible()
    })

    test('Local Diagnostics shows offline travel readiness for cached mail and events', async ({ page }) => {
      const settings = await openSettings(page)
      await selectPanel(settings, 'Security', 'Encryption')
      await expect(settings.getByRole('heading', { name: 'Local Diagnostics', exact: true })).toBeVisible()
      const card = settings.getByRole('region', { name: 'Offline travel readiness' })
      // The demo checks each mailbox and reads cached bodies in batches of three.
      await expect(card.getByRole('status')).toHaveText('Ready for offline travel', { timeout: 15_000 })
      await expect(card.locator('dt')).toHaveText([
        'Cached messages in the last 30 days', 'Full message bodies', 'Headers only',
        'Cached calendar events in the next 14 days',
      ])
      const positive = /^[1-9]\d*$/
      await expect(card.locator('dd')).toHaveText([positive, positive, '0', positive])
      await expectWcagAA(page, '.travel-readiness')
    })

    test('Calendar keeps a local action item when the meeting is reopened', async ({ page }) => {
      await openSection(page, 'Calendar')
      await button(page, 'Agenda').click()
      const title = 'Roadmap review with Priya'
      const event = page.getByRole('button', { name: new RegExp(title) })
      await event.click()
      const detail = page.getByRole('dialog', { name: title, exact: true })
      const notes = detail.getByRole('region', { name: 'Meeting notes' })
      await expect(notes.getByText('Local only — not shared with attendees')).toBeVisible()
      const actions = notes.getByRole('group', { name: 'Action Items' })
      const input = actions.getByRole('textbox', { name: 'New action item' })
      const item = 'Send Priya the revised deck'
      await expect(button(actions, 'Add')).toBeDisabled()
      await input.fill(item)
      await button(actions, 'Add').click()
      await expect(input).toHaveValue('')
      const checkbox = actions.getByRole('checkbox', { name: item })
      await expect(checkbox).toBeVisible()
      await expect(checkbox).not.toBeChecked()
      await expectWcagAA(page, '.meeting-notes')

      await checkbox.check()
      await button(detail, 'Close').click()
      await expect(detail).toBeHidden()
      await event.click()
      await expect(checkbox).toBeChecked()
    })
  })
}
