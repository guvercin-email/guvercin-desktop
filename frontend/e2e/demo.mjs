import { expect } from '@playwright/test'

export const roadmapSubject = /Q3 roadmap — final review before Friday/
export const roadmapBody = /Thanks for turning the deck around so quickly/

export function roadmapRow(page) {
  return page.locator('.db-mail-subject').filter({ hasText: roadmapSubject })
}

export async function openInbox(page) {
  await page.goto('/')
  await expect(roadmapRow(page)).toBeVisible()
}

export async function openRoadmapMessage(page) {
  await roadmapRow(page).click()
  const frame = page.locator('iframe[title="mail-content"]')
  await expect(frame.contentFrame().getByText(roadmapBody)).toBeVisible()
  return frame
}

export async function openSettings(page) {
  await page.locator('.db-account-btn').click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await expect(settings.getByRole('textbox', { name: 'Search settings…' })).toBeVisible()
  return settings
}

export async function openCompose(page) {
  await page.getByRole('button', { name: 'New Mail', exact: true }).click()
  const compose = page.locator('.compose-view')
  await expect(compose.locator('.ProseMirror')).toBeEditable()
  return compose
}

// Queue one message for tomorrow, which also makes the sidebar show the Outbox.
export async function scheduleMessage(page, subject = 'Scheduled check-in') {
  const compose = await openCompose(page)
  const recipient = compose.getByPlaceholder('recipient@example.com')
  await recipient.fill('priya@example.com')
  await recipient.press('Enter')
  await compose.getByPlaceholder('Subject', { exact: true }).fill(subject)
  await compose.locator('.ProseMirror').fill('Checking in tomorrow morning.')

  await compose.locator('.cv-send-later > summary').click()
  const scheduleInput = compose.locator('.cv-send-later input[type="datetime-local"]')
  await expect(scheduleInput).toBeVisible()
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
  const isoLocal = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
  await scheduleInput.fill(isoLocal)
  await compose.getByRole('button', { name: 'Schedule send', exact: true }).click()
  await expect(compose).toBeHidden()
}

export async function openSection(page, name) {
  await page.getByRole('button', { name, exact: true }).click()
}

export function trackBrowserErrors(page) {
  const errors = []
  page.on('pageerror', (error) => errors.push(`Uncaught: ${error.stack || error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(`Console: ${message.text()} ${JSON.stringify(message.location())}`)
    }
  })
  return errors
}
