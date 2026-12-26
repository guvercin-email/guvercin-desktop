import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSettings, roadmapSubject, scheduleMessage } from './demo.mjs'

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

// The sidebar hides these two while they are empty.
const prepareSidebarEntry = {
  Outbox: async (page) => {
    await scheduleMessage(page)
  },
  'Waiting for reply': async (page) => {
    await page.locator('.db-folder-text', { hasText: /^Sent Items$/ }).click()
    await page.locator('.db-mail-subject').first().click()
    await page.locator('.db-reader-header').getByRole('button', { name: 'More actions' }).click()
    await page.getByRole('button', { name: 'Track reply' }).click()
  },
}

for (const name of ['Outbox', 'Attachments', 'Waiting for reply', 'Import mail']) {
  test(`${name} dialog takes focus and closes on Escape`, async ({ page }) => {
    await prepareSidebarEntry[name]?.(page)
    const trigger = page.getByRole('button', { name: new RegExp(`^${name}( \\d+)?$`) })
    await trigger.press('Enter')
    const dialog = page.getByRole('dialog', { name, exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator(':focus')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(trigger).toBeFocused()
  })
}

test('an empty Outbox opens from the sync status and hands focus back', async ({ page }) => {
  await expect(page.locator('.db-folder-item--outbox')).toHaveCount(0)
  const sync = page.getByRole('button', { name: /^Sync and network status/ })
  await sync.focus()
  const outboxButton = page.locator('.db-sync-popover').getByRole('button', { name: 'Outbox', exact: true })
  await outboxButton.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Outbox', exact: true })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.locator('.db-sync-indicator :focus')).toHaveCount(1)
})

test('manages a newsletter and opens its latest message from the demo Subscriptions hub', async ({ page }) => {
  const trigger = page.getByRole('button', { name: 'Subscriptions', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Subscriptions' })
  const lumen = dialog.getByRole('listitem').filter({ hasText: 'digest@lumen.design' })
  await dialog.getByRole('searchbox').fill('lumen.design')
  await expect(dialog.getByRole('listitem')).toHaveCount(1)
  await lumen.getByRole('button', { name: 'Unsubscribe', exact: true }).click()
  await expect(lumen.getByText('Unsubscribed', { exact: true })).toBeVisible()
  await lumen.getByRole('button', { name: 'Archive all', exact: true }).click()
  await expect(dialog.getByText('Moved 2 messages to Archive', { exact: true })).toBeVisible()
  await lumen.getByRole('button', { name: 'Lumen Design Digest', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('.db-mail-content-subject')).toHaveText('Five type pairings that survive dark mode')

  await trigger.click()
  const trash = lumen.getByRole('button', { name: 'Move to Trash', exact: true }).first()
  await trash.click()
  await lumen.getByRole('group').getByRole('button', { name: 'Move to Trash', exact: true }).click()
  await expect(dialog.getByText('Moved 2 messages to Trash', { exact: true })).toBeVisible()
  await expect(lumen).toHaveCount(0)
})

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
  await expect(editor).toHaveCSS('white-space', 'pre-wrap')
  await compose.getByPlaceholder('recipient@example.com').fill('priya@example.com')
  await compose.getByPlaceholder('recipient@example.com').press('Enter')
  await subject.fill('Roadmap follow-up')
  await editor.fill('I will send the updated deck on Thursday.')
  await expect(editor).toHaveText('I will send the updated deck on Thursday.')

  await compose.getByRole('button', { name: 'Discard', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: 'Leave message' })
  await confirmation.getByRole('button', { name: 'Discard draft', exact: true }).click()
  await expect(compose).toBeHidden()
  await expect(confirmation).toBeHidden()
  await expect(page.getByRole('button', { name: 'New Mail', exact: true })).toBeVisible()
})

test('Dashboard compose recovery omits Bcc and attachment bytes in both surfaces and stays out of localStorage', async ({ page }) => {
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
    // The demo has no encrypted store: recovery lives in this browser session
    // only, and never in plaintext localStorage.
    const readRecovery = () => page.evaluate((surface) => {
      const accountId = localStorage.getItem('current_account_id')
      return sessionStorage.getItem(`compose_recovery_${accountId}_${surface}`)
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
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('compose_recovery_')))).toEqual([])
  }
})

test('uses the ribbon for an open mail tab, an imported mail tab, and a compose tab', async ({ page }) => {
  const ribbon = page.locator('.db-mail-ribbon')
  const action = (name) => ribbon.getByRole('button', { name, exact: true })
  const tab = (name) => ribbon.getByRole('tab', { name, exact: true })

  await openRoadmapMessage(page)
  if (!await action('Open in Tab').isVisible()) await action('More actions').click()
  await action('Open in Tab').click()
  await expect(page.locator('.mail-tab-content .db-mail-content-subject')).toHaveText(roadmapSubject)
  for (const name of ['Reply', 'Forward', 'Archive', 'Delete']) await expect(action(name)).toBeEnabled()
  await tab('File').click()
  await action('Source').click()
  await expect(page.getByRole('dialog', { name: 'Raw message source' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('.mail-tab-item.active .mail-tab-close').click()

  const subject = 'Imported ribbon test'
  await page.evaluate((subject) => {
    const demoFetch = window.fetch
    window.fetch = (input, options) => {
      if (new URL(input).pathname.endsWith('/import-preview') && options?.method === 'POST') {
        return Promise.resolve(Response.json({
          mail: { id: -1, subject, mailbox: 'Imported', isImported: true },
          content: { id: -1, subject, plain_body: 'Imported body.' },
        }))
      }
      return demoFetch(input, options)
    }
  }, subject)
  await tab('File').click()
  const chooser = page.waitForEvent('filechooser')
  await action('Import').click()
  await (await chooser).setFiles({
    name: 'ribbon.eml', mimeType: 'message/rfc822', buffer: Buffer.from(`Subject: ${subject}\r\n\r\nImported body.\r\n`),
  })
  await page.getByRole('button', { name: 'Move to tab', exact: true }).click()
  await expect(page.locator('.mail-tab-content .db-mail-content-subject')).toHaveText(subject)
  await expect(action('Source')).toBeEnabled()
  await expect(action('Close tab')).toBeEnabled()
  await expect(action('Archive')).toHaveCount(0)
  await action('Edit').click()

  const compose = page.locator('.compose-view')
  await expect(compose.getByPlaceholder('Subject', { exact: true })).toHaveValue(subject)
  await page.getByRole('button', { name: 'Open in new tab', exact: true }).click()
  await expect(page.locator('.mail-tab-content .db-compose-format-dock')).toBeVisible()
  for (const name of ['Send', 'Discard', 'Open in Window']) await expect(action(name)).toBeEnabled()
  await compose.getByPlaceholder('Subject', { exact: true }).fill('Edited import')
  await action('Discard').click()
  await expect(page.getByRole('dialog', { name: 'Leave message' })).toBeVisible()
})

test('exports an open message through the File ribbon', async ({ page }) => {
  await openRoadmapMessage(page)
  await page.evaluate(() => { window.showSaveFilePicker = undefined })
  const ribbon = page.locator('.db-mail-ribbon')
  await ribbon.getByRole('tab', { name: 'File', exact: true }).click()
  await ribbon.getByRole('button', { name: 'Download as', exact: true }).click()
  const pendingDownload = page.waitForEvent('download')
  await ribbon.getByRole('button', { name: 'EML', exact: true }).click()
  const download = await pendingDownload
  expect(download.suggestedFilename()).toMatch(/\.eml$/)
  expect(await download.failure()).toBeNull()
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

test('finds the Updates and Mail storage cards in Settings', async ({ page }) => {
  const settings = await openSettings(page)
  const search = settings.getByRole('textbox', { name: 'Search settings…' })

  await search.fill('Updates')
  await expect(settings.getByRole('heading', { name: 'Updates', exact: true })).toBeVisible()
  await expect(settings.getByText('Updates are installed by the desktop app.')).toBeVisible()

  await search.fill('Mail storage')
  const storage = settings.getByRole('region', { name: 'Mail storage' })
  await expect(storage).toBeVisible()
  await expect(storage.getByText('Account database')).toBeVisible()
  await expect(storage.getByRole('button', { name: 'Clean up storage' })).toBeDisabled()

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

test('submits an import once and keeps the dialog open while the import runs', async ({ page }) => {
  await page.evaluate(() => {
    const demoFetch = window.fetch
    window.importCalls = 0
    window.fetch = async (input, options) => {
      if (/\/api\/offline\/\d+\/import\/eml$/.test(new URL(input).pathname)) {
        window.importCalls++
        await new Promise((resolve) => { window.finishImport = resolve })
      }
      return demoFetch(input, options)
    }
  })

  const trigger = page.getByRole('button', { name: 'Import mail', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Import mail', exact: true })
  const message = 'From: sender@example.test\r\nTo: demo@example.test\r\nSubject: Round 2 import\r\n\r\nMail body\r\n'
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'round-two.eml', mimeType: 'message/rfc822', buffer: Buffer.from(message),
  })
  await dialog.locator('form').evaluate((form) => {
    form.requestSubmit()
    form.requestSubmit()
  })
  await expect(dialog.getByText('Importing mail…')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.importCalls)).toBe(1)
  await page.evaluate(() => window.finishImport())
  await expect(dialog.getByRole('status')).toContainText('1 imported')
  await dialog.locator('.mail-import-modal__actions').getByRole('button', { name: 'Close' }).click()
  await expect(trigger).toBeFocused()
})

test('renders an inline attachment for the active mail and preserves it when toggling dark mode', async ({ page }) => {
  await page.evaluate(() => {
    const demoFetch = window.fetch
    window.inlineImageRequests = 0
    window.fetch = async (input, options) => {
      const path = new URL(input)
      if (/\/api\/(offline|mail)\/\d+\/(local-content|content)\/[^/]+$/.test(path.pathname)) {
        const response = await demoFetch(input, options)
        if (!response.ok) return response
        const content = await response.json()
        const src = `${path.pathname}/attachments/0${path.search}`
        content.html_body += `<img src="${src.replaceAll('&', '&amp;')}" alt="Inline roadmap chart">`
        content.attachments = [{ id: '0', filename: 'chart.gif', content_type: 'image/gif', size: 43, is_inline: true }]
        return Response.json(content)
      }
      if (path.pathname.endsWith('/attachments/0')) {
        window.inlineImageRequests++
        const bytes = Uint8Array.from(atob('R0lGODlhAQABAIABAAAAAP///yH5BAEAAAEALAAAAAABAAEAAAICTAEAOw=='), (char) => char.charCodeAt(0))
        return new Response(bytes, { headers: { 'Content-Type': 'image/gif' } })
      }
      return demoFetch(input, options)
    }
  })

  const frame = await openRoadmapMessage(page)
  const chart = frame.contentFrame().getByAltText('Inline roadmap chart')
  await expect.poll(() => chart.evaluate((img) => img.naturalWidth)).toBe(1)
  await page.getByRole('button', { name: 'View in light mode' }).click()
  await expect.poll(() => chart.evaluate((img) => img.naturalWidth)).toBe(1)
  expect(await page.evaluate(() => window.inlineImageRequests)).toBe(1)
})
