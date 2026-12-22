import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openInbox, roadmapRow, trackBrowserErrors } from './demo.mjs'

// Regressions for the dashboard's sidebar counts after bulk actions, the
// header search box, and Advanced search labels.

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
const toolbarButton = (page, name) => page.getByRole('group', { name: 'Toolbar' }).getByRole('button', { name, exact: true }).filter({ visible: true })
const folder = (page, name) => page.locator('.db-folder-item-content')
  .filter({ visible: true })
  .filter({ has: page.locator('.db-folder-text', { hasText: new RegExp(`^${name}$`) }) })
  .first()
const countPill = (page, name) => folder(page, name).locator('.db-folder-count')
// The dashboard polls counts every 15 seconds. A refresh that shows up well
// inside that window came from the action itself.
const soon = { timeout: 4_000 }
const headerSearch = (page) => page.getByRole('textbox', { name: 'Search mail', exact: true }).first()

async function pillNumber(locator) {
  await expect(locator).toHaveText(/^\d+$/)
  return Number(await locator.textContent())
}

async function folderTotal(page, name) {
  const pill = countPill(page, name)
  if (await pill.count() === 0) return 0
  const title = (await pill.getAttribute('title')) || ''
  const match = title.match(/Total:\s*(\d+)/)
  return match ? Number(match[1]) : 0
}

async function selectFromMenu(page, scope) {
  await page.getByRole('button', { name: 'Open selection options' }).click()
  await page.getByRole('menuitem', { name: scope, exact: true }).click()
}

test('marking every unread message read updates the Inbox unread count at once', async ({ page }) => {
  expect(await pillNumber(countPill(page, 'Inbox'))).toBeGreaterThan(0)
  await selectFromMenu(page, 'All unread')
  await toolbarButton(page, 'Mark as read').click()
  await expect(page.locator('.db-mail-item.unread')).toHaveCount(0)
  await expect(countPill(page, 'Inbox')).toHaveCount(0, soon)
})

test('a bulk archive moves the sidebar counts as soon as it is applied', async ({ page }) => {
  const inboxTotal = await rows(page).count()
  const archiveBefore = await folderTotal(page, 'Archive')
  for (const subject of ['Coffee next week?', 'Icon set — second pass']) {
    await row(page, subject).getByRole('button', { name: /^(Select mail|Enter selection mode)$/ }).click()
  }
  await toolbarButton(page, 'Archive').click()
  await expect(rows(page)).toHaveCount(inboxTotal - 2)
  // Skip the undo window instead of waiting ten seconds for it.
  await page.getByRole('button', { name: 'Apply now', exact: true }).click()
  await expect.poll(() => folderTotal(page, 'Inbox'), soon).toBe(inboxTotal - 2)

  // The destination folder lists the moved messages straight away.
  await folder(page, 'Archive').click()
  await expect(row(page, 'Coffee next week?')).toBeVisible()
  await expect(row(page, 'Icon set — second pass')).toBeVisible()
  expect(await rows(page).count()).toBeGreaterThanOrEqual(archiveBefore + 2)
})

test('emptying the search box returns to the folder', async ({ page }) => {
  const total = await rows(page).count()
  const search = headerSearch(page)
  await search.fill('roadmap')
  await search.press('Enter')
  await expect(rows(page)).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Clear search' }).first()).toBeVisible()

  await search.fill('')
  await expect(rows(page)).toHaveCount(total)
  await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Advanced search' })).toHaveCount(0)
})

test('Escape in the search box leaves search results and restores the folder', async ({ page }) => {
  const total = await rows(page).count()
  const search = headerSearch(page)
  await search.fill('roadmap')
  await search.press('Enter')
  await expect(rows(page)).toHaveCount(2)

  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(rows(page)).toHaveCount(total)
  await expect(roadmapRow(page)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(0)
})

test('Enter in an empty search box opens Advanced search only when no results are shown', async ({ page }) => {
  const total = await rows(page).count()
  const search = headerSearch(page)
  const dialog = page.getByRole('dialog', { name: 'Advanced search' })

  // Results from Advanced search leave the header box empty.
  await page.getByRole('button', { name: 'Advanced search' }).first().click()
  await dialog.getByLabel('Subject', { exact: true }).fill('roadmap')
  await dialog.getByRole('button', { name: 'Search', exact: true }).last().click()
  await expect(dialog).toBeHidden()
  await expect(rows(page)).toHaveCount(2)

  await search.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(rows(page)).toHaveCount(total)

  await search.press('Enter')
  await expect(dialog).toBeVisible()
})

test('Advanced search fields are labelled and pass axe', async ({ page }) => {
  await page.getByRole('button', { name: 'Advanced search' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Advanced search' })
  for (const name of ['From', 'To', 'Cc', 'Subject', 'Keywords']) {
    await expect(dialog.getByRole('textbox', { name, exact: true })).toBeVisible()
  }
  await expect(dialog.getByLabel('Start', { exact: true })).toHaveAttribute('type', 'date')
  await expect(dialog.getByLabel('End', { exact: true })).toHaveAttribute('type', 'date')
  await expect(dialog.getByRole('group', { name: 'Date' })).toBeVisible()
  await expect(dialog.getByRole('group', { name: 'Search in' })).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: 'Read status' })).toHaveValue('all')
  await expect(dialog.getByRole('textbox', { name: 'Search mail' })).toBeVisible()

  await dialog.getByLabel('From', { exact: true }).fill('ada@example.test')
  await expect(dialog.getByRole('textbox', { name: 'From', exact: true })).toHaveValue('ada@example.test')

  const { violations } = await new AxeBuilder({ page }).include('.db-advanced-search-panel').analyze()
  expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical')
    .map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))).toEqual([])
  const unlabelled = violations.filter(({ id }) => id === 'label' || id === 'select-name')
  expect(unlabelled).toEqual([])
})
