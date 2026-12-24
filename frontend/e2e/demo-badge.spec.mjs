import { expect, test } from '@playwright/test'

// The browser demo is the top of the funnel: it must lead back to the installers,
// in the visitor's language, at phone and desktop widths alike.
test('the demo badge links back to the download page', async ({ page }) => {
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    await page.goto('/')
    const link = page.getByRole('link', { name: 'Download desktop' })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('href', 'https://guvercin.email/download.html')
  }
})

test('Turkish visitors are sent to the Turkish download page', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('language', 'tr')
    localStorage.setItem('temp_language', 'tr')
  })
  await page.goto('/')
  const link = page.getByRole('link', { name: 'Masaüstü uygulamasını indir' })
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute('href', 'https://guvercin.email/tr/download.html')
})
