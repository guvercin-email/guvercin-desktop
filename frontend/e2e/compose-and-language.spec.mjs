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
    dir: 'ltr', settings: 'Ayarlar', general: 'Genel', save: 'Kaydet', newMail: 'Yeni e-posta',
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

test('leaving an unsent message never offers Send, and Enter saves it to Drafts', async ({ page }) => {
  const sendRequests = []
  page.on('request', (request) => {
    if (request.method() !== 'GET' && /\/(send|outbox|queue)/i.test(new URL(request.url()).pathname)) sendRequests.push(request.url())
  })
  const compose = await openCompose(page)
  await addRecipient(compose.getByPlaceholder('recipient@example.com'), 'priya@example.com')
  await compose.getByPlaceholder('Subject', { exact: true }).fill('Half-written thought')
  await compose.locator('.ProseMirror').fill('Not ready to go yet')

  await compose.getByRole('button', { name: 'Discard', exact: true }).click()
  const exit = page.getByRole('dialog', { name: 'Leave message' })
  await expect(exit).toBeVisible()
  await expect(exit.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0)
  const save = exit.getByRole('button', { name: 'Save to Drafts', exact: true })
  await expect(save).toBeFocused()

  // Tab stays inside the dialog, and Escape keeps editing.
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab')
  await expect(save).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(exit).toBeHidden()
  await expect(compose.getByPlaceholder('Subject', { exact: true })).toHaveValue('Half-written thought')

  await compose.getByRole('button', { name: 'Discard', exact: true }).click()
  await expect(save).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(exit).toBeHidden()
  await expect(compose).toBeHidden()
  expect(sendRequests).toEqual([])

  await page.getByRole('button', { name: 'Unified inbox', exact: true }).click()
  const drafts = page.getByRole('tab', { name: 'Drafts', exact: true })
  await drafts.click()
  await expect(drafts).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.db-unified-subject').filter({ hasText: 'Half-written thought' })).toHaveCount(1)
})

test('Turkish: the composer title and a Settings search in Turkish are localized', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('language', 'tr')
    localStorage.setItem('temp_language', 'tr')
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Yeni e-posta', exact: true }).click()
  await expect(page.locator('.compose-view .ProseMirror')).toBeEditable()
  await expect(page.locator('.db-mail-content-subject')).toHaveText('Yeni e-posta')

  await page.locator('.db-account-btn').click()
  await page.getByRole('button', { name: 'Ayarlar', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Ayarlar', exact: true })
  const search = settings.getByRole('textbox', { name: 'Ayarlarda ara…' })
  // Typed without Turkish letters, as on a US keyboard.
  for (const query of ['Yerel Tanılama', 'yerel tanilama']) {
    await search.fill(query)
    await expect(settings.getByRole('heading', { name: 'Eşitleme ve sistem tanılama', exact: true })).toBeVisible()
  }
  await settings.getByRole('button', { name: 'Şimdi denetle', exact: true }).click()
  await expect(settings.getByText('Veritabanı bütünlüğü', { exact: true })).toBeVisible()
})
