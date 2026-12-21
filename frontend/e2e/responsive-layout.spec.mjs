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
    expect(body.y).toBeLessThanOrEqual(200)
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
    test(`the body of ${kind} starts within 180px`, async ({ page }) => {
      await page.locator('.db-mail-subject', { hasText: subject }).click()
      await expect(page.locator('.db-mail-content-subject')).toHaveText(subject)
      if (kind.includes('notice')) {
        await expect(page.locator('.db-reader-notices').getByRole('button', { name: 'Allow Sender' })).toBeVisible()
      }
      const header = await box(page.locator('.db-reader-header'))
      expect(header.height).toBeLessThanOrEqual(96)
      const body = await box(page.locator('iframe[title="mail-content"]'))
      expect(body.y).toBeLessThanOrEqual(180)
    })
  }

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
    await page.setViewportSize(viewport)
    await openInbox(page)
    const compose = await openCompose(page)
    const toast = await box(page.locator('.notify-host').getByText('Review icon set second pass'))
    const footer = await box(compose.locator('.cv-actions'))
    expect(overlaps(toast, footer)).toBe(false)
  })
}
