import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openSection, openSettings, trackBrowserErrors } from './demo.mjs'

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

test('Calendar loads demo events, switches views, and creates a new event', async ({ page }) => {
  await openSection(page, 'Calendar')
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeVisible()
  await expect(page.getByText('Roadmap review with Priya').first()).toBeVisible()

  await page.getByRole('button', { name: 'New event', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'New event', exact: true })
  await expect(editor).toBeVisible()
  await editor.getByPlaceholder('Add a title').fill('QA hardening sync')
  await editor.getByPlaceholder('Add a location').fill('Room 5')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toBeHidden()

  // Switch to Agenda view so the newly created event is never hidden behind Month "+N more".
  await page.getByRole('button', { name: 'Agenda', exact: true }).click()
  await expect(page.getByText('QA hardening sync').first()).toBeVisible()
})

test('Contacts filters by list and creates a new contact', async ({ page }) => {
  await openSection(page, 'Contacts')
  const newContactBtn = page.getByRole('button', { name: 'New contact', exact: true }).first()
  await expect(newContactBtn).toBeVisible()
  await expect(page.getByText('Omar Haddad').first()).toBeVisible()

  await page.getByRole('button', { name: /Friends/ }).first().click()
  await expect(page.getByText('Omar Haddad').first()).toBeVisible()

  await newContactBtn.click()
  await page.getByPlaceholder('First', { exact: true }).fill('Ayla')
  await page.getByPlaceholder('Last', { exact: true }).fill('Demir')
  await page.getByRole('button', { name: /Add email/ }).click()
  await page.getByPlaceholder('name@example.com').fill('ayla.demir@example.com')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Ayla Demir').first()).toBeVisible()
})

test('Tasks (Todo) toggles completion and creates a new task', async ({ page }) => {
  await openSection(page, 'Todo')
  await expect(page.getByRole('button', { name: 'New task', exact: true })).toBeVisible()
  await expect(page.getByText('Revise Q3 roadmap deck')).toBeVisible()

  const taskRow = page.locator('.td-task', { hasText: 'Revise Q3 roadmap deck' }).first()
  const toggleBtn = taskRow.getByRole('button', { name: 'Toggle complete', exact: true })
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
  await toggleBtn.click()
  await page.getByRole('button', { name: /Completed/ }).click()
  await expect(page.locator('.td-task', { hasText: 'Revise Q3 roadmap deck' }).first()
    .getByRole('button', { name: 'Toggle complete', exact: true })).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: 'New task', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'New task', exact: true })
  await expect(editor).toBeVisible()
  await editor.getByPlaceholder('Task title', { exact: true }).fill('Prepare release notes')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor).toBeHidden()
  await expect(page.getByText('Prepare release notes')).toBeVisible()
})

test('Outbox displays scheduled messages and cancels one', async ({ page }) => {
  const compose = await openCompose(page)
  const recipient = compose.getByPlaceholder('recipient@example.com')
  await recipient.fill('priya@example.com')
  await recipient.press('Enter')
  await compose.getByPlaceholder('Subject', { exact: true }).fill('Scheduled check-in')
  await compose.locator('.ProseMirror').fill('Checking in tomorrow morning.')

  const scheduleInput = compose.locator('input[type="datetime-local"]')
  await expect(scheduleInput).toBeVisible()
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
  const isoLocal = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
  await scheduleInput.fill(isoLocal)
  await compose.getByRole('button', { name: 'Schedule send', exact: true }).click()
  await expect(compose).toBeHidden()

  const outboxBtn = page.getByRole('button', { name: 'Outbox 1', exact: true })
  await expect(outboxBtn).toBeVisible()
  await outboxBtn.click()
  const outbox = page.getByRole('dialog', { name: 'Outbox', exact: true })
  await expect(outbox).toBeVisible()
  await expect(outbox.getByText('Scheduled check-in')).toBeVisible()

  await outbox.getByRole('button', { name: 'Cancel scheduled send', exact: true }).click()
  await expect(outbox.getByText('Scheduled check-in')).toBeHidden()
})

test('Settings navigates sidebar tabs and switches between Light and Dark themes', async ({ page }) => {
  const settings = await openSettings(page)

  await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
  const themeSection = settings.locator('.sp-section', {
    has: page.getByRole('heading', { name: 'Theme', exact: true }),
  })
  await expect(themeSection).toBeVisible()
  const saveThemeBtn = themeSection.getByRole('button', { name: 'Save', exact: true })

  await themeSection.getByRole('button', { name: /^Light/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await saveThemeBtn.click()
  await expect(saveThemeBtn).toBeDisabled()

  await themeSection.getByRole('button', { name: /^Dark/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await saveThemeBtn.click()
  await expect(saveThemeBtn).toBeDisabled()

  await settings.getByRole('button', { name: 'General', exact: true }).click()
  await expect(settings.getByRole('heading', { name: 'Language', exact: true })).toBeVisible()

  await settings.getByRole('button', { name: 'Email', exact: true }).click()
  await expect(settings.getByRole('heading', { name: 'Inbox rules', exact: true })).toBeVisible()

  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('Switches interface language to Arabic (RTL) cleanly', async ({ page }) => {
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr')

  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'General', exact: true }).click()
  const langSection = settings.locator('.sp-section', {
    has: page.getByLabel('Interface language', { exact: true }),
  })
  const select = langSection.getByLabel('Interface language', { exact: true })
  await expect(select).toBeVisible()
  await select.selectOption('ar')
  await langSection.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(langSection.getByText('Language preference saved. Reload to apply.')).toBeVisible()

  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')
  await expect(page.locator('.db-mail-subject').first()).toBeVisible()

  await page.locator('.db-account-btn').click()
  await page.getByRole('button', { name: 'الإعدادات', exact: true }).click()
  const localizedSettings = page.getByRole('dialog', { name: 'الإعدادات', exact: true })
  await localizedSettings.getByRole('textbox', { name: 'البحث في الإعدادات…' }).fill('النسخ الاحتياطي التلقائي')
  await expect(localizedSettings.getByRole('region', { name: 'النسخ الاحتياطي التلقائي' })).toBeVisible()
})
