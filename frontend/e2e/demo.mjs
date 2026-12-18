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
