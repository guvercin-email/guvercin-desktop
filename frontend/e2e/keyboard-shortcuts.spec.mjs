import { expect, test } from '@playwright/test'
import { openInbox, openSettings, trackBrowserErrors } from './demo.mjs'

// Keyboard engine: one user-editable keymap for every shortcut, international
// layouts (Turkish-Q dotless ı and AltGr/Option #, non-Latin letters through
// their physical key), cursor retention after triage, and the detached compose
// exit prompt that offers no Send action.

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page), 'Demo browser errors').toEqual([])
})

const rows = (page) => page.locator('.db-mail-list > li.db-mail-item').filter({ visible: true })
const rowSubject = (row) => row.locator('.db-mail-subject').first()
const readerSubject = (page) => page.locator('.db-mail-content-subject')

// Synthetic key events carry `code`, which Playwright's keyboard cannot set for
// characters outside the US layout.
async function sendKey(page, init) {
  await page.evaluate((eventInit) => {
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...eventInit }))
  }, init)
}

async function subjects(page, count) {
  const list = rows(page)
  await expect(list.nth(count - 1)).toBeVisible()
  const texts = []
  for (let index = 0; index < count; index += 1) texts.push((await rowSubject(list.nth(index)).innerText()).trim())
  return texts
}

async function blurToPage(page) {
  await page.evaluate(() => document.activeElement?.blur?.())
}

test('Arabic and Turkish-Q layouts reach J, G I and # through the same keymap', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept())
  await openInbox(page)
  const [first, second] = await subjects(page, 2)
  await blurToPage(page)

  // Arabic-101: the J key types "ت"; it still means "next message".
  await sendKey(page, { key: 'ت', code: 'KeyJ' })
  await expect(readerSubject(page)).toHaveText(first)
  // Russian: the J key types "о".
  await sendKey(page, { key: 'о', code: 'KeyJ' })
  await expect(readerSubject(page)).toHaveText(second)

  // Turkish-Q: G then the I key (which types the dotless "ı") goes to Inbox.
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(page.locator('.db-folder-item.selected')).toContainText('Sent')
  await blurToPage(page)
  await sendKey(page, { key: 'g', code: 'KeyG' })
  await sendKey(page, { key: 'ı', code: 'KeyI' })
  await expect(page.locator('.db-folder-item.selected')).toContainText('Inbox')

  // Turkish-Q on Windows: AltGr+3 types "#" and arrives as Ctrl+Alt. It deletes,
  // and the next row opens instead of the list starting over.
  await rows(page).filter({ hasText: second }).first().click()
  await expect(readerSubject(page)).toHaveText(second)
  const [, , third] = await subjects(page, 3)
  await blurToPage(page)
  // On macOS the same key is Option+3.
  const isMac = await page.evaluate(() => /Mac/.test(navigator.platform))
  await sendKey(page, { key: '#', code: 'Digit3', altKey: true, ctrlKey: !isMac })
  await expect(page.getByText('Moved 1 message to Trash', { exact: true })).toBeVisible()
  await expect(readerSubject(page)).toHaveText(third)
})

test('after a removal with nothing open, J continues below the removed row', async ({ page }) => {
  await openInbox(page)
  const [, , third, fourth] = await subjects(page, 4)
  const target = rows(page).filter({ hasText: third }).first()
  await target.click({ button: 'right' })
  await page.locator('.db-submenu-popover__item').filter({ hasText: 'Archive' }).click()
  await expect(page.getByText(/^Moved 1 message to /)).toBeVisible()
  await expect(rows(page).filter({ hasText: third })).toHaveCount(0)
  await blurToPage(page)
  await page.keyboard.press('j')
  await expect(readerSubject(page)).toHaveText(fourth)
  await page.keyboard.press('k')
  await expect(readerSubject(page)).not.toHaveText(fourth)
})

test('closing a message with Escape keeps the cursor on its row for J and K', async ({ page }) => {
  await openInbox(page)
  const [, second, third, fourth] = await subjects(page, 4)
  await rows(page).filter({ hasText: third }).first().click()
  await expect(readerSubject(page)).toHaveText(third)
  await blurToPage(page)
  await page.keyboard.press('Escape')
  await expect(readerSubject(page)).toHaveCount(0)
  await page.keyboard.press('j')
  await expect(readerSubject(page)).toHaveText(fourth)

  await page.keyboard.press('Escape')
  await expect(readerSubject(page)).toHaveCount(0)
  await page.keyboard.press('k')
  await expect(readerSubject(page)).toHaveText(third)
  await page.keyboard.press('k')
  await expect(readerSubject(page)).toHaveText(second)
})

test('searching Settings for the shortcuts panel lists every shortcut, a shortcut name filters them', async ({ page }) => {
  await openInbox(page)
  const settings = await openSettings(page)
  const search = settings.getByRole('textbox', { name: 'Search settings…' })
  const list = settings.locator('.sp-shortcut-list')
  await search.fill('Keyboard shortcuts')
  await expect(settings.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toBeVisible()
  await expect(list.getByText('No shortcuts match your search.')).toHaveCount(0)
  await expect(list.getByRole('checkbox', { name: 'Archive', exact: true })).toBeVisible()
  await expect(list.getByRole('checkbox', { name: 'Next message', exact: true })).toBeVisible()

  // "send" finds the panel through its keywords, so only matching rows stay.
  await search.fill('send')
  await expect(list.getByRole('checkbox', { name: 'Send message', exact: true })).toBeVisible()
  await expect(list.getByRole('checkbox', { name: 'Archive', exact: true })).toHaveCount(0)
})

test('turning a shortcut off or clearing its keys in Settings really disables it (WCAG 2.1.4)', async ({ page }) => {
  await openInbox(page)
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'General', exact: true }).click()
  await expect(settings.getByRole('heading', { name: 'Keyboard Shortcuts', exact: true })).toBeVisible()
  const archiveRow = settings.locator('.sp-shortcut-row').filter({ has: page.getByRole('checkbox', { name: 'Archive', exact: true }) })
  await archiveRow.getByRole('checkbox', { name: 'Archive', exact: true }).uncheck()

  // Clear removes every key of "Delete" (Delete, #, and Backspace on macOS);
  // the recorder then binds Backspace on any platform instead of clearing.
  const deleteRow = settings.locator('.sp-shortcut-row').filter({ has: page.getByRole('checkbox', { name: 'Delete', exact: true }) })
  await deleteRow.getByRole('button', { name: 'Clear: Delete', exact: true }).click()
  await expect(deleteRow.getByText('Not set', { exact: true })).toBeVisible()
  await deleteRow.getByRole('button', { name: 'Not set', exact: true }).click()
  await page.keyboard.press('Backspace')
  await expect(deleteRow.locator('kbd', { hasText: 'Backspace' })).toBeVisible()
  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()

  const [first, second] = await subjects(page, 2)
  await blurToPage(page)
  await page.keyboard.press('j')
  await expect(readerSubject(page)).toHaveText(first)
  await page.keyboard.press('e')
  await page.keyboard.press('Shift+#')
  await page.keyboard.press('Delete')
  await page.waitForTimeout(300)
  await expect(page.getByText(/^Moved 1 message to /)).toHaveCount(0)
  await expect(readerSubject(page)).toHaveText(first)

  await page.keyboard.press('Backspace')
  await expect(page.getByText('Moved 1 message to Trash', { exact: true })).toBeVisible()
  await expect(readerSubject(page)).toHaveText(second)

  // The help lists the keymap as it is now.
  await page.keyboard.press('?')
  const help = page.getByRole('dialog', { name: 'Keyboard Shortcuts' })
  await expect(help.getByText('Next message', { exact: true })).toBeVisible()
  await expect(help.getByText('Archive', { exact: true })).toHaveCount(0)
  await expect(help.getByText('Go to Inbox', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
})

test('the detached compose exit prompt has no Send button and Escape keeps editing', async ({ page }) => {
  await page.addInitScript(() => {
    window.__GUV_DETACHED__ = { kind: 'compose', label: 'compose-e2e' }
  })
  await page.goto('/')
  const subject = page.getByPlaceholder('Subject', { exact: true })
  await expect(subject).toBeVisible()
  await subject.fill('Half-written thought')
  await page.getByRole('button', { name: 'Discard', exact: true }).first().click()

  const prompt = page.getByRole('dialog', { name: 'Leave message' })
  await expect(prompt).toBeVisible()
  const labels = (await prompt.getByRole('button').allInnerTexts()).map((label) => label.trim())
  expect(labels).toEqual(['Save to Drafts', 'Continue Editing', 'Discard draft'])
  await expect(prompt.getByRole('button', { name: 'Save to Drafts', exact: true })).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  await expect(subject).toHaveValue('Half-written thought')
  await expect(page.getByText('Mail sent successfully!')).toHaveCount(0)

  // Recovery for the detached window stays out of plaintext localStorage.
  await page.waitForTimeout(1500)
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('compose_recovery_')))).toEqual([])
})
