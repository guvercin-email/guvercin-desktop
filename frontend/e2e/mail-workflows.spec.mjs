import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSettings, roadmapSubject } from './demo.mjs'

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  const errors = []
  browserErrors.set(page, errors)
  page.on('pageerror', (error) => errors.push(`Uncaught: ${error.stack || error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`Console: ${message.text()} ${JSON.stringify(message.location())}`)
  })
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page), 'Demo browser errors').toEqual([])
})

test('reads HTML mail and toggles the conversation and color scheme', async ({ page }) => {
  const frame = await openRoadmapMessage(page)
  await expect(page.locator('.db-mail-content-subject')).toHaveText(roadmapSubject)
  const conversation = page.getByRole('button', { name: 'Conversation', exact: true })
  await conversation.click()
  const strip = page.getByRole('region', { name: 'Conversation', exact: true })
  await expect(conversation).toHaveAttribute('aria-pressed', 'true')
  await expect(strip.getByText('Conversation across folders')).toBeVisible()
  await expect(strip.getByText('Sent', { exact: true })).toBeVisible()
  await conversation.click()
  await expect(conversation).toHaveAttribute('aria-pressed', 'false')
  await expect(strip).toBeHidden()

  await expect(frame).toHaveCSS('color-scheme', 'dark')
  await page.getByRole('button', { name: 'View in light mode' }).click()
  await expect(frame).toHaveCSS('color-scheme', 'light')
  await page.getByRole('button', { name: 'Adapt to dark mode' }).click()
  await expect(frame).toHaveCSS('color-scheme', 'dark')
})

for (const name of ['Outbox', 'Attachments', 'Waiting for reply', 'Import mail']) {
  test(`${name} dialog takes focus and closes on Escape`, async ({ page }) => {
    const trigger = page.getByRole('button', { name: new RegExp(`^${name}( \\d+)?$`) })
    await trigger.press('Enter')
    const dialog = page.getByRole('dialog', { name, exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator(':focus')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    if (name === 'Outbox') {
      // The native Outbox dialog returns keyboard control to the inbox.
      await page.keyboard.press('Tab')
      await expect(page.locator(':focus')).toBeFocused()
    } else {
      await expect(trigger).toBeFocused()
    }
  })
}

test('opens keyboard help with ? and closes it with Escape', async ({ page }) => {
  await page.keyboard.press('?')
  const dialog = page.getByRole('dialog', { name: 'Keyboard Shortcuts' })
  await expect(dialog.getByText('Next message', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('writes and discards a draft', async ({ page }) => {
  const compose = await openCompose(page)
  const subject = compose.getByPlaceholder('Subject', { exact: true })
  const editor = compose.locator('.ProseMirror')
  await compose.getByPlaceholder('recipient@example.com').fill('priya@example.com')
  await compose.getByPlaceholder('recipient@example.com').press('Enter')
  await subject.fill('Roadmap follow-up')
  await editor.fill('I will send the updated deck on Thursday.')
  await expect(editor).toHaveText('I will send the updated deck on Thursday.')

  await compose.getByRole('button', { name: 'Discard', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: 'Leave message' })
  await confirmation.getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(compose).toBeHidden()
  await expect(confirmation).toBeHidden()
  await expect(page.getByRole('button', { name: 'New Mail', exact: true })).toBeVisible()
})

test('Dashboard compose recovery omits Bcc and attachment bytes in both surfaces', async ({ page }) => {
  const compose = await openCompose(page)
  await compose.getByRole('button', { name: 'BCC', exact: true }).click()
  const bcc = compose.getByPlaceholder('bcc@example.com')
  await bcc.fill('blind@example.test')
  await bcc.press('Enter')
  await compose.getByPlaceholder('Subject', { exact: true }).fill('Recover this draft')
  await compose.locator('.ProseMirror').fill('Keep this message body.')
  const payload = Buffer.from('private attachment payload')
  await compose.locator('input[type="file"]').first().setInputFiles({
    name: 'private.txt',
    mimeType: 'text/plain',
    buffer: payload,
  })
  await expect(compose.getByText('private.txt', { exact: true })).toBeVisible()

  for (const surface of ['inline', 'tab']) {
    if (surface === 'tab') {
      await page.getByRole('button', { name: 'Open in new tab', exact: true }).click()
    }
    const readRecovery = () => page.evaluate((surface) => {
      const accountId = localStorage.getItem('current_account_id')
      return localStorage.getItem(`compose_recovery_${accountId}_${surface}`)
    }, surface)
    await expect.poll(async () => JSON.parse(await readRecovery())?.draft).toMatchObject({
      subject: 'Recover this draft',
      htmlBody: expect.stringContaining('Keep this message body.'),
      bcc: '',
      bccRecipients: [],
      attachments: [{ name: 'private.txt', strippedFromRecovery: true }],
    })
    const stored = await readRecovery()
    expect(stored).not.toContain('blind@example.test')
    expect(stored).not.toContain(payload.toString('base64'))
  }
})

test('finds PGP, Backup, Ollama, and Diagnostics cards in Settings', async ({ page }) => {
  const settings = await openSettings(page)
  const search = settings.getByRole('textbox', { name: 'Search settings…' })
  for (const [query, heading] of [
    ['PGP', 'OpenPGP Public Keys'],
    ['Backup', 'Encrypted Profile Backup (.guvercin-backup)'],
    ['Ollama', 'Local AI (Ollama — Offline Only)'],
    ['Diagnostics', 'Local Diagnostics'],
  ]) {
    await search.fill(query)
    await expect(settings.getByRole('heading', { name: 'Search Results' })).toBeVisible()
    await expect(settings.getByRole('heading', { name: heading, exact: true })).toBeVisible()
  }
  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
})

test('loads PGP keys and uses the Local AI demo from Settings', async ({ page }) => {
  const settings = await openSettings(page)
  const search = settings.getByRole('textbox', { name: 'Search settings…' })
  await search.fill('PGP')
  const pgp = settings.getByRole('region', { name: 'OpenPGP Public Keys' })
  await expect(pgp.getByText('Ada Lovelace', { exact: true })).toBeVisible()
  await expect(pgp.getByText('GnuPG not installed', { exact: true })).toBeVisible()
  await expect(pgp.getByRole('alert')).toHaveCount(0)

  await search.fill('Ollama')
  await settings.getByRole('switch', { name: 'Enable Local AI' }).click()
  await settings.getByRole('button', { name: 'Test & Load Models' }).click()
  const model = settings.getByLabel('Model', { exact: true })
  await expect(model).toBeEnabled()
  await model.selectOption('guvercin-demo')
  await settings.getByRole('button', { name: 'Close settings' }).click()

  await openRoadmapMessage(page)
  await page.getByRole('button', { name: 'Local AI', exact: true }).click()
  await page.getByRole('button', { name: 'Summarize', exact: true }).click()
  await expect(page.getByText(/^Demo summary:/)).toBeVisible()
})
