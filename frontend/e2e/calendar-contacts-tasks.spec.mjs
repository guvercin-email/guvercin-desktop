import { expect, test } from '@playwright/test'
import { openInbox, openSection, trackBrowserErrors } from './demo.mjs'

// Edit and delete round trips for the three non-mail workspaces. Deletions ask
// through `confirmDialog`, which falls back to `window.confirm` in the browser
// build, so each test records and accepts the confirmation it expects.

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

function acceptConfirmations(page) {
  const messages = []
  page.on('dialog', (dialog) => {
    messages.push(dialog.message())
    void dialog.accept()
  })
  return messages
}

async function openCalendarAgenda(page) {
  await openSection(page, 'Calendar')
  // Wait for the calendar list: a new event takes its default calendar from it.
  await expect(page.locator('label').filter({ hasText: /^Work/ }).first()).toBeVisible()
  await page.getByRole('button', { name: 'Agenda', exact: true }).click()
}

const agendaItems = (page, title) => page.locator('.cal-agenda-item')
  .filter({ has: page.locator('.cal-agenda-title', { hasText: title }) })

test('Calendar edits an event title and deletes the event', async ({ page }) => {
  const confirmations = acceptConfirmations(page)
  await openCalendarAgenda(page)
  await agendaItems(page, 'Roadmap review with Priya').first().click()
  const popover = page.getByRole('dialog', { name: 'Roadmap review with Priya' })
  await popover.getByRole('button', { name: 'Edit', exact: true }).click()

  const editor = page.getByRole('dialog', { name: 'Edit event', exact: true })
  await editor.getByPlaceholder('Add a title').fill('Roadmap review (moved)')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toBeHidden()
  await expect(agendaItems(page, 'Roadmap review (moved)')).toHaveCount(1)
  await expect(agendaItems(page, 'Roadmap review with Priya')).toHaveCount(0)

  await agendaItems(page, 'Roadmap review (moved)').click()
  await page.getByRole('dialog', { name: 'Roadmap review (moved)' })
    .getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(agendaItems(page, 'Roadmap review (moved)')).toHaveCount(0)
  expect(confirmations).toEqual(['Delete this event?'])
})

test('Calendar deletes one occurrence of a weekly event, then the whole series', async ({ page }) => {
  const confirmations = acceptConfirmations(page)
  await openCalendarAgenda(page)
  await page.getByRole('button', { name: 'New event', exact: true }).last().click()
  const editor = page.getByRole('dialog', { name: 'New event', exact: true })
  await editor.getByPlaceholder('Add a title').fill('Weekly QA sync')
  await editor.locator('select').filter({ has: page.locator('option[value="weekly"]') }).selectOption('weekly')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toBeHidden()

  const occurrences = agendaItems(page, 'Weekly QA sync')
  await expect(occurrences.first()).toBeVisible()
  const total = await occurrences.count()
  expect(total).toBeGreaterThan(2)

  await occurrences.nth(1).click()
  await page.getByRole('dialog', { name: 'Weekly QA sync' })
    .getByRole('button', { name: 'Delete this occurrence', exact: true }).click()
  await expect(occurrences).toHaveCount(total - 1)

  await occurrences.first().click()
  await page.getByRole('dialog', { name: 'Weekly QA sync' })
    .getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(occurrences).toHaveCount(0)
  expect(confirmations).toEqual([
    'Delete only this occurrence?',
    'Delete the whole repeating series “Weekly QA sync”?',
  ])
})

test('Contacts searches, edits a contact, and deletes it', async ({ page }) => {
  const confirmations = acceptConfirmations(page)
  await openSection(page, 'Contacts')
  // In Contacts the header search box filters the address book.
  const search = page.getByRole('searchbox', { name: 'Search', exact: true })
  const list = page.getByRole('complementary').filter({ hasText: /\d+ contacts?/ })
  const details = page.locator('section')
  await expect(list.getByText('Omar Haddad')).toBeVisible()
  await search.fill('haddad')
  await expect(list.getByText('Priya Raman')).toHaveCount(0)
  await expect(list.getByText('Omar Haddad')).toBeVisible()
  await search.fill('')
  await expect(list.getByText('Priya Raman')).toBeVisible()

  await list.getByText('Omar Haddad').click()
  await details.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByPlaceholder('Last', { exact: true }).fill('Haddad-Nasser')
  await page.getByPlaceholder('Phone number').first().fill('+971 50 555 0199')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(list.getByText('Omar Haddad-Nasser')).toBeVisible()
  await expect(details.getByText('+971 50 555 0199')).toBeVisible()

  await details.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(list.getByText('Omar Haddad-Nasser')).toHaveCount(0)
  expect(confirmations).toHaveLength(1)
})

test('Contacts will not save a malformed email address', async ({ page }) => {
  await openSection(page, 'Contacts')
  const list = page.getByRole('complementary').filter({ hasText: /\d+ contacts?/ })
  await expect(list.getByText('Omar Haddad')).toBeVisible()
  await page.getByRole('button', { name: 'New contact', exact: true }).first().click()
  await page.getByPlaceholder('First', { exact: true }).fill('Typo')
  await page.getByPlaceholder('Last', { exact: true }).fill('Tester')
  await page.getByRole('button', { name: /Add email/ }).click()
  const email = page.getByPlaceholder('name@example.com')
  await email.fill('typo@@example.test')

  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(email).toHaveAttribute('aria-invalid', 'true')
  await expect(email).toBeFocused()
  const message = 'Enter a valid email address, like name@example.com.'
  await expect(page.locator('.cs-field-error')).toHaveText(message)
  await expect(page.getByText(message, { exact: true }).filter({ visible: true })).not.toHaveCount(0)
  await expect(list.getByText('Typo Tester')).toHaveCount(0)

  await email.fill('typo@example.test')
  await expect(email).not.toHaveAttribute('aria-invalid', 'true')
  await expect(page.locator('.cs-field-error')).toHaveCount(0)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(list.getByText('Typo Tester')).toBeVisible()
})

test('Tasks adds and completes a subtask, then deletes the task', async ({ page }) => {
  const confirmations = acceptConfirmations(page)
  await openSection(page, 'Todo')
  const row = page.locator('.td-task', { hasText: 'Revise Q3 roadmap deck' }).first()
  await row.click()
  const editor = page.getByRole('dialog', { name: 'Edit task', exact: true })
  const subtasks = editor.getByRole('textbox', { name: 'Subtask title', exact: true })
  await expect(subtasks).toHaveCount(3)

  await editor.getByPlaceholder('Add a subtask').fill('Rehearse the demo')
  await editor.getByPlaceholder('Add a subtask').press('Enter')
  await expect(subtasks).toHaveCount(4)
  await expect(subtasks.nth(3)).toHaveValue('Rehearse the demo')
  const lastToggle = editor.getByRole('checkbox', { name: 'Toggle complete', exact: true }).last()
  await expect(lastToggle).not.toBeChecked()
  await lastToggle.check()
  await expect(lastToggle).toBeChecked()
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toBeHidden()

  await row.click()
  await expect(subtasks).toHaveCount(4)
  await expect(subtasks.nth(3)).toHaveValue('Rehearse the demo')
  await expect(editor.getByRole('checkbox', { name: 'Toggle complete', exact: true }).last()).toBeChecked()

  await editor.getByRole('button', { name: 'Delete task', exact: true }).click()
  await expect(editor).toBeHidden()
  await expect(page.locator('.td-task', { hasText: 'Revise Q3 roadmap deck' })).toHaveCount(0)
  expect(confirmations).toHaveLength(1)
})
