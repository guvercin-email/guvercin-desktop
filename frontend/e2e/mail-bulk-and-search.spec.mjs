import { expect, test } from '@playwright/test'
import { openInbox, roadmapRow, trackBrowserErrors } from './demo.mjs'

// Search and multi-selection in the message list. Bulk actions are applied to
// the list at once, while the sidebar counts follow on the next refresh, so
// these tests check the list itself.

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

const rows = (page) => page.locator('.db-mail-item')
const row = (page, subject) => rows(page).filter({ has: page.locator('.db-mail-subject', { hasText: subject }) })
const toolbarButton = (page, name) => page.getByRole('button', { name, exact: true }).filter({ visible: true })

async function selectFromMenu(page, scope) {
  await page.getByRole('button', { name: 'Open selection options' }).click()
  await page.getByRole('menuitem', { name: scope, exact: true }).click()
}

test('search narrows the list, reports no results, and Clear search restores the folder', async ({ page }) => {
  const total = await rows(page).count()
  const search = page.getByPlaceholder('Search...', { exact: true }).first()
  await search.fill('roadmap')
  await search.press('Enter')
  await expect(page.locator('.db-mail-subject')).toHaveText([
    /Re: Q3 roadmap — final review before Friday/,
    /Q3 roadmap — draft for review/,
  ])

  await search.fill('no-such-message-anywhere')
  await search.press('Enter')
  await expect(rows(page)).toHaveCount(0)
  await expect(page.getByText('No results found.').first()).toBeVisible()

  await page.getByRole('button', { name: 'Clear search' }).first().click()
  await expect(rows(page)).toHaveCount(total)
  await expect(roadmapRow(page)).toBeVisible()
})

test('advanced search combines unread and attachment filters', async ({ page }) => {
  await page.getByRole('button', { name: 'Advanced search' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Advanced search' })
  await dialog.locator('select').selectOption('unread')
  await dialog.getByRole('checkbox', { name: 'Has attachments' }).check()
  await dialog.getByRole('button', { name: 'Search', exact: true }).last().click()
  await expect(dialog).toBeHidden()

  await expect(row(page, 'Icon set — second pass')).toBeVisible()
  await expect(rows(page).first()).toBeVisible()
  for (const item of await rows(page).all()) await expect(item).toHaveClass(/\bunread\b/)
  await expect(row(page, 'Coffee next week?')).toHaveCount(0)
})

test('marking every unread message read clears all unread markers', async ({ page }) => {
  const unread = page.locator('.db-mail-item.unread')
  const before = await unread.count()
  expect(before).toBeGreaterThan(1)
  await selectFromMenu(page, 'All unread')
  await expect(page.locator('.db-mail-item.checked')).toHaveCount(before)
  // At the suite's 1280px viewport "Read" sits in the toolbar's overflow menu.
  await page.getByRole('button', { name: 'More actions', exact: true }).first().click()
  await toolbarButton(page, 'Read').click()
  await expect(unread).toHaveCount(0)
})

test('two hand-picked messages move to Trash together and the rest stay', async ({ page }) => {
  const total = await rows(page).count()
  for (const subject of ['Coffee next week?', 'Icon set — second pass']) {
    await row(page, subject).getByRole('button', { name: /^(Select mail|Enter selection mode)$/ }).click()
  }
  await expect(page.locator('.db-mail-item.checked')).toHaveCount(2)
  await toolbarButton(page, 'Move to Trash').click()
  await expect(row(page, 'Coffee next week?')).toHaveCount(0)
  await expect(row(page, 'Icon set — second pass')).toHaveCount(0)
  await expect(rows(page)).toHaveCount(total - 2)
  await expect(roadmapRow(page)).toBeVisible()
})

test('select all and archive empties the inbox', async ({ page }) => {
  await selectFromMenu(page, 'Select all')
  await expect(page.locator('.db-mail-item.checked')).toHaveCount(await rows(page).count())
  await toolbarButton(page, 'Archive').click()
  await expect(rows(page)).toHaveCount(0)
  await expect(page.getByText('This folder is empty').first()).toBeVisible()
})
