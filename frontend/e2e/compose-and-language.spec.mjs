import { expect, test } from '@playwright/test'
import { openCompose, openInbox, trackBrowserErrors } from './demo.mjs'

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

async function addRecipient(field, address) {
  await field.fill(address)
  await field.press('Enter')
}

test('an invalid recipient blocks sending and keeps the draft open', async ({ page }) => {
  const compose = await openCompose(page)
  await addRecipient(compose.getByPlaceholder('recipient@example.com'), 'priya@example.com')
  await compose.getByRole('button', { name: 'CC', exact: true }).click()
  await addRecipient(compose.getByPlaceholder('cc@example.com'), 'not an email')
  await compose.getByPlaceholder('Subject', { exact: true }).fill('Invalid Cc')
  await compose.locator('.ProseMirror').fill('This must not be sent.')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()

  await expect(page.getByText('Check the recipient address: not an email').first()).toBeVisible()
  await expect(compose).toBeVisible()
  await expect(compose.getByPlaceholder('Subject', { exact: true })).toHaveValue('Invalid Cc')
})

test('undo send restores the message with its attachment', async ({ page }) => {
  const compose = await openCompose(page)
  await addRecipient(compose.getByPlaceholder('recipient@example.com'), 'priya@example.com')
  await compose.getByPlaceholder('Subject', { exact: true }).fill('Undo this send')
  await compose.locator('.ProseMirror').fill('Wrong deck attached.')
  await compose.locator('input[type="file"]').first().setInputFiles({
    name: 'deck-v1.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 demo'),
  })
  await expect(compose.getByText('deck-v1.pdf', { exact: true })).toBeVisible()
  await compose.getByRole('button', { name: 'Send', exact: true }).click()

  await page.getByRole('button', { name: /^Undo/ }).first().click()
  const restored = page.locator('.compose-view')
  await expect(restored.getByPlaceholder('Subject', { exact: true })).toHaveValue('Undo this send')
  await expect(restored.locator('.ProseMirror')).toHaveText('Wrong deck attached.')
  await expect(restored.getByText('deck-v1.pdf', { exact: true })).toBeVisible()
  await expect(restored.getByText('priya@example.com')).toBeVisible()
})

// What each interface language calls the controls this test clicks.
const LANGUAGES = {
  en: {
    dir: 'ltr', settings: 'Settings', general: 'General', save: 'Save', newMail: 'New Mail',
    saved: 'Language preference saved. Reload to apply.',
  },
  tr: {
    dir: 'ltr', settings: 'Ayarlar', general: 'Genel', save: 'Kaydet', newMail: 'Yeni Posta',
    saved: 'Dil tercihi kaydedildi. Uygulamak için yeniden yükleyin.',
  },
  ar: {
    dir: 'rtl', settings: 'الإعدادات', general: 'عام', save: 'حفظ', newMail: 'بريد جديد',
    saved: 'تم حفظ تفضيل اللغة. أعد التحميل لتطبيقه.',
  },
}

test('language switches EN → TR → AR → EN with matching direction and labels', async ({ page }) => {
  let current = LANGUAGES.en
  for (const code of ['tr', 'ar', 'en']) {
    await page.locator('.db-account-btn').click()
    await page.getByRole('button', { name: current.settings, exact: true }).click()
    const settings = page.getByRole('dialog', { name: current.settings, exact: true })
    await settings.getByRole('button', { name: current.general, exact: true }).click()
    const languageSelect = 'select:has(option[value="ar"])'
    const section = settings.locator('.sp-section', { has: page.locator(languageSelect) })
    await section.locator(languageSelect).selectOption(code)
    await section.getByRole('button', { name: current.save, exact: true }).click()
    await expect(section.getByText(current.saved, { exact: true })).toBeVisible()

    await page.reload()
    current = LANGUAGES[code]
    await expect(page.locator('html')).toHaveAttribute('dir', current.dir)
    await expect(page.locator('html')).toHaveAttribute('lang', new RegExp(`^${code}`))
    await expect(page.getByRole('button', { name: current.newMail, exact: true })).toBeVisible()
    await expect(page.locator('.db-mail-subject').first()).toBeVisible()
  }
})
