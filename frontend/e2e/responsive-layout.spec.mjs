import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSettings } from './demo.mjs'

const box = async (locator) => {
  await expect(locator).toBeVisible()
  return locator.boundingBox()
}
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width
  && a.y < b.y + b.height && b.y < a.y + a.height

async function expectNoPageScroll(page) {
  const overflow = await page.evaluate(() => {
    const { scrollWidth, clientWidth, scrollHeight, clientHeight } = document.scrollingElement
    return { x: scrollWidth - clientWidth, y: scrollHeight - clientHeight }
  })
  expect(overflow).toEqual({ x: 0, y: 0 })
}

test.describe('1000x700', () => {
  test.use({ viewport: { width: 1000, height: 700 } })

  test('the subject keeps its width and the body shows without scrolling', async ({ page }) => {
    await openInbox(page)
    const frame = await openRoadmapMessage(page)
    const subject = await box(page.locator('.db-mail-content-subject'))
    expect(subject.width).toBeGreaterThanOrEqual(300)
    const body = await box(frame)
    const ribbon = await box(page.locator('.db-mail-ribbon'))
    expect(body.y - ribbon.height).toBeLessThanOrEqual(200)
    expect(body.width).toBeGreaterThanOrEqual(300)
    const firstLine = await box(frame.contentFrame().getByText(/Thanks for turning the deck around/))
    expect(firstLine.y + firstLine.height).toBeLessThan(700)
    await expectNoPageScroll(page)
  })
})

test.describe('850x600', () => {
  test.use({ viewport: { width: 850, height: 600 } })

  test('the list stays usable, folders open in a drawer and the reader goes back', async ({ page }) => {
    await openInbox(page)
    const row = await box(page.locator('.db-mail-item').first())
    expect(row.width).toBeGreaterThanOrEqual(300)

    const sent = page.locator('.db-folder-text', { hasText: /^Sent Items$/ })
    await expect(sent).toBeHidden()
    const showMailboxes = page.getByRole('button', { name: 'Show mailboxes' })
    await showMailboxes.click()
    await expect(sent).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sent).toBeHidden()

    await openRoadmapMessage(page)
    const subject = await box(page.locator('.db-mail-content-subject'))
    expect(subject.width).toBeGreaterThanOrEqual(300)
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page.locator('.db-mail-item').first()).toBeVisible()
    await expectNoPageScroll(page)
  })

  test('the ribbon sits below the navbar and the right-hand controls stay on screen', async ({ page }) => {
    await openInbox(page)
    await openRoadmapMessage(page)
    const navbar = await box(page.locator('.db-navbar'))
    const ribbon = await box(page.locator('.db-mail-ribbon'))
    expect(ribbon.y).toBeGreaterThanOrEqual(navbar.y + navbar.height)
    for (const control of [page.getByRole('button', { name: 'Notifications' }), page.locator('.db-account-btn')]) {
      const { x, width } = await box(control)
      expect(x + width).toBeLessThanOrEqual(850)
    }
    await expect(page.getByRole('link', { name: 'Download desktop' })).toBeVisible()
    await expectNoPageScroll(page)
  })
})

test.describe('1440x900', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test.beforeEach(async ({ page }) => {
    await openInbox(page)
  })

  for (const [kind, subject] of [
    ['a plain message', /Q3 roadmap — final review/],
    ['a message with a notice line', /Your receipt from Studio Quarter/],
  ]) {
    test(`the body of ${kind} starts within 180px plus the ribbon height`, async ({ page }) => {
      await page.locator('.db-mail-subject', { hasText: subject }).click()
      await expect(page.locator('.db-mail-content-subject')).toHaveText(subject)
      if (kind.includes('notice')) {
        await expect(page.locator('.db-reader-notices').getByRole('button', { name: 'Allow Sender' })).toBeVisible()
      }
      const header = await box(page.locator('.db-reader-header'))
      expect(header.height).toBeLessThanOrEqual(96)
      const body = await box(page.locator('iframe[title="mail-content"]'))
      const ribbon = await box(page.locator('.db-mail-ribbon'))
      expect(body.y - ribbon.height).toBeLessThanOrEqual(180)
    })
  }

  test('a failed signature stays visible beside other notices, with its details below it', async ({ page }) => {
    await page.evaluate(() => {
      const demoFetch = window.fetch
      window.fetch = async (input, options) => {
        const response = await demoFetch(input, options)
        if (!response.ok || !/\/(?:local-)?content\/[^/]+$/.test(new URL(input, location.href).pathname)) return response
        const content = await response.json()
        if (!/Studio Quarter/.test(content.subject || '')) return Response.json(content)
        content.auth_status = { smime: {
          kind: 'signed', matches_sender: true, signature_verified: false, chain_trusted: false,
          signer: { common_name: 'Studio Quarter', email: 'billing@studioquarter.example', issuer: 'Demo CA',
            not_before: '2026-01-01T00:00:00Z', not_after: '2099-01-01T00:00:00Z', fingerprint_sha256: 'AA:BB:CC:DD' },
        } }
        return Response.json(content)
      }
    })
    await page.locator('.db-mail-subject', { hasText: /Your receipt from Studio Quarter/ }).click()
    const notices = page.locator('.db-reader-notices')
    // The low-priority notice line still shows, and the security tier is not
    // folded behind its counter.
    await expect(notices.getByRole('button', { name: 'Allow Sender' })).toBeVisible()
    const warning = notices.getByRole('alert').filter({ hasText: 'Sender warning' })
    await expect(warning).toBeVisible()
    await expect(warning.getByText('Signature could not be verified')).toBeVisible()
    await expect(warning.getByText('Certificate trust could not be established.')).toBeVisible()
    const signature = notices.locator('details.mail-smime')
    await expect(signature.locator('.mail-smime__badge--invalid')).toBeVisible()

    await signature.locator('summary').click()
    const summary = await box(signature.locator('summary'))
    const fields = await box(signature.locator('.mail-smime__fields'))
    expect(fields.y).toBeGreaterThanOrEqual(summary.y + summary.height - 1)
    expect(fields.width).toBeGreaterThan(summary.width * 0.8)
  })

  test('message density changes the row height', async ({ page }) => {
    const row = page.locator('.db-mail-item').first()
    expect((await box(row)).height).toBeGreaterThanOrEqual(56)
    expect((await box(row)).height).toBeLessThanOrEqual(64)
    const settings = await openSettings(page)
    await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
    await settings.getByRole('button', { name: 'Message List & Preview', exact: true }).click()
    await settings.getByRole('radio', { name: /^Compact/ }).check()
    await settings.getByRole('button', { name: 'Close settings' }).click()
    await page.getByRole('button', { name: 'Save all' }).last().click()
    await expect(settings).toBeHidden()
    await expect.poll(async () => (await row.boundingBox()).height).toBeLessThanOrEqual(42)
  })

  test('dialogs open centred', async ({ page }) => {
    await page.getByRole('button', { name: 'Attachments', exact: true }).click()
    const dialog = await box(page.getByRole('dialog', { name: 'Attachments', exact: true }))
    expect(Math.abs(dialog.x + dialog.width / 2 - 720)).toBeLessThanOrEqual(2)
    expect(Math.abs(dialog.y + dialog.height / 2 - 450)).toBeLessThanOrEqual(2)
  })
})

for (const viewport of [{ width: 850, height: 600 }, { width: 1200, height: 780 }]) {
  test(`toasts leave the compose footer free at ${viewport.width}px`, async ({ page }) => {
    // The toast is the demo task "Review icon set second pass", due today at
    // 09:00 local, so before 09:00 it never fires. Pin the page clock to noon
    // today: the test then means the same thing at any hour.
    const noon = new Date()
    noon.setHours(12, 0, 0, 0)
    await page.clock.setFixedTime(noon)
    await page.setViewportSize(viewport)
    await openInbox(page)
    const compose = await openCompose(page)
    const toast = await box(page.locator('.notify-host').getByText('Review icon set second pass'))
    const footer = await box(compose.locator('.cv-actions'))
    expect(overlaps(toast, footer)).toBe(false)
  })
}
