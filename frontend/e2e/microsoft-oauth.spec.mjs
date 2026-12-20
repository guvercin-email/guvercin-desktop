import { expect, test } from '@playwright/test'
import { openSettings, roadmapRow } from './demo.mjs'

test('Microsoft sign-in adds a demo Outlook inbox and reconnects its account', async ({ page }) => {
  await page.goto('/login')
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
  const popupEvent = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Sign in with Microsoft' }).click()
  const popup = await popupEvent
  await expect(popup.getByRole('heading', { name: 'Microsoft sign-in demo' })).toBeVisible()
  await popup.close()
  await expect(page).toHaveURL(/\/dashboard$/)
  await expect(page.locator('.db-account-btn')).toHaveText('OD')
  await expect(roadmapRow(page)).toBeVisible()

  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'Accounts', exact: true }).click()
  const outlookRow = settings.locator('.sp-account-row').filter({ hasText: 'outlook@example.com' })
  await expect(outlookRow.getByText('Microsoft OAuth')).toBeVisible()
  await expect(outlookRow.getByText('Current', { exact: true })).toBeVisible()
  const reconnectPopupEvent = page.waitForEvent('popup')
  await outlookRow.getByRole('button', { name: 'Reconnect Microsoft' }).click()
  const reconnectPopup = await reconnectPopupEvent
  await expect(reconnectPopup.getByRole('heading', { name: 'Microsoft sign-in demo' })).toBeVisible()
  await reconnectPopup.close()
  await expect(page.getByText('Microsoft account reconnected.')).toBeVisible()
  await expect(outlookRow).toHaveCount(1)

  await settings.getByRole('button', { name: 'Email', exact: true }).click()
  await settings.getByRole('button', { name: 'IMAP', exact: true }).click()
  await expect(settings.getByLabel('IMAP Server')).toHaveValue('outlook.office365.com')
  await expect(settings.getByLabel('IMAP Port')).toHaveValue('993')
  await expect(settings.getByRole('radio', { name: 'SSL/TLS' })).toBeChecked()
  await expect(settings.locator('input[type=password]')).toHaveCount(0)
  await settings.getByRole('button', { name: 'SMTP', exact: true }).click()
  await expect(settings.getByLabel('SMTP Server')).toHaveValue('smtp.office365.com')
  await expect(settings.getByLabel('SMTP Port')).toHaveValue('587')
  await expect(settings.getByRole('radio', { name: 'STARTTLS' })).toBeChecked()
  await expect(settings.locator('input[type=password]')).toHaveCount(0)
})

test('Blocked Microsoft browser launch offers a copyable link and can be cancelled', async ({ page }) => {
  await page.addInitScript(() => {
    window.open = () => null
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text) => { window.copiedOAuthLink = text } },
    })
  })
  await page.goto('/login')
  const signIn = page.getByRole('button', { name: 'Sign in with Microsoft' })
  await signIn.click()
  const dialog = page.getByRole('dialog', { name: 'Sign in with Microsoft' })
  await expect(dialog.getByRole('alert')).toHaveText('Could not open the browser. Copy the link to continue.')
  await dialog.getByRole('button', { name: 'Copy link to clipboard' }).click()
  await expect(dialog.getByRole('button', { name: 'Copied', exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.copiedOAuthLink)).toContain('microsoft-consent.html')
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(signIn).toBeEnabled()
  await expect(page).toHaveURL(/\/login$/)
})
