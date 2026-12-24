import { expect, test } from '@playwright/test'
import { openInbox } from './demo.mjs'

// After Archive or Delete the list auto-advances to the next message. The second
// click of a double-click must not act on that message, which the user never saw.
for (const name of ['Archive', 'Delete']) {
  test(`double-clicking ${name} moves only the open message`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    page.on('dialog', (dialog) => dialog.accept())
    await openInbox(page)
    const rows = page.locator('.db-mail-subject')
    const before = await rows.count()
    await rows.filter({ hasText: 'Coffee next week?' }).first().click()
    await page.getByRole('button', { name, exact: true }).filter({ visible: true }).first().dblclick()
    await expect(rows).toHaveCount(before - 1)
    await expect(rows.filter({ hasText: /Your receipt from Studio Quarter/ })).toBeVisible()
  })
}
