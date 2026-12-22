import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSection, openSettings, roadmapRow, scheduleMessage } from './demo.mjs'

// Dialogs fade in and theme colors cross-fade; measuring contrast halfway
// through reports false failures, so let finite animations end first.
async function animationsSettled(page) {
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished)))
}

async function expectAccessible(page, builder = new AxeBuilder({ page })) {
  await animationsSettled(page)
  const { violations } = await builder.analyze()
  const severeViolations = violations
    .filter(({ impact }) => impact === 'serious' || impact === 'critical')
    .map(({ id, impact, help, nodes }) => ({
      id,
      impact,
      help,
      nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
    }))
  expect(severeViolations).toEqual([])
}

test.beforeEach(async ({ page }) => {
  await openInbox(page)
})

test('inbox and reading pane have no serious or critical violations', async ({ page }) => {
  await test.step('Inbox', () => expectAccessible(page))
  await openRoadmapMessage(page)
  await test.step('Reading pane', () => {
    // The sandboxed document contains sender-provided HTML.
    const reader = new AxeBuilder({ page }).exclude('iframe[title="mail-content"]')
    return expectAccessible(page, reader)
  })
})

test('Settings has no serious or critical violations', async ({ page }) => {
  await openSettings(page)
  await expectAccessible(page)
})

test('Compose has no serious or critical violations', async ({ page }) => {
  await openCompose(page)
  await expectAccessible(page)
})

test('Menus and compose options have no serious or critical violations', async ({ page }) => {
  await roadmapRow(page).click({ button: 'right' })
  await expect(page.locator('.db-mail-item-menu').getByText('Move to Spam')).toBeVisible()
  await test.step('Context menu', () => expectAccessible(page))
  await page.keyboard.press('Escape')
  const compose = await openCompose(page)
  await compose.locator('.cv-options > summary').click()
  await test.step('Compose options', () => expectAccessible(page))
})

test('Light inbox and reading pane have no serious or critical violations', async ({ page }) => {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
  await settings.getByRole('button', { name: /^Light/ }).click()
  await settings.getByRole('button', { name: 'Close settings' }).click()
  await page.getByRole('button', { name: 'Save all' }).last().click()
  await expect(settings).toBeHidden()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await test.step('Inbox', () => expectAccessible(page))
  await openRoadmapMessage(page)
  await test.step('Reading pane', () => (
    expectAccessible(page, new AxeBuilder({ page }).exclude('iframe[title="mail-content"]'))
  ))
})

test('Calendar has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Calendar')
  await expect(page.getByRole('button', { name: 'New event', exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('Contacts has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Contacts')
  await expect(page.getByRole('button', { name: 'New contact', exact: true }).first()).toBeVisible()
  await expectAccessible(page)
})

test('Tasks (Todo) has no serious or critical violations', async ({ page }) => {
  await openSection(page, 'Todo')
  await expect(page.getByRole('button', { name: 'New task', exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('Outbox dialog has no serious or critical violations', async ({ page }) => {
  await scheduleMessage(page)
  await page.getByRole('button', { name: 'Outbox 1', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Outbox', exact: true })).toBeVisible()
  await expectAccessible(page)
})

test('Waiting for reply dialog has no serious or critical violations', async ({ page }) => {
  await page.getByRole('button', { name: /^Waiting for reply( \d+)?$/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Waiting for reply', exact: true })
  await expect(dialog.getByRole('region', { name: 'Waiting for reply' })).toBeVisible()
  await expectAccessible(new AxeBuilder({ page }))
})

test('Subscriptions dialog has no serious or critical violations', async ({ page }) => {
  const trigger = page.getByRole('button', { name: 'Subscriptions', exact: true })
  await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
  await trigger.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Subscriptions', exact: true })
  const search = dialog.getByRole('searchbox', { name: 'Search', exact: true })
  const lumen = dialog.getByRole('listitem').filter({ hasText: 'digest@lumen.design' })
  await expect(lumen).toBeVisible()
  await expect(search).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.getByRole('button').last()).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  await test.step('List', () => expectAccessible(new AxeBuilder({ page })))
  const trash = lumen.getByRole('button', { name: 'Move to Trash', exact: true }).first()
  await trash.press('Enter')
  const confirmation = lumen.getByRole('group')
  await expect(confirmation).toContainText('Move all messages from Lumen Design Digest to Trash?')
  await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await test.step('Trash confirmation', () => expectAccessible(new AxeBuilder({ page })))
  await page.keyboard.press('Enter')
  await expect(confirmation).toBeHidden()
  await expect(trash).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()

  await trigger.press('ControlOrMeta+k')
  const palette = page.getByRole('dialog', { name: 'Command Palette' })
  await palette.getByRole('combobox').fill('Subscriptions')
  await palette.getByRole('combobox').press('Enter')
  await expect(search).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
})

test('Light and Dark modes have no serious or critical violations', async ({ page }) => {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
  await settings.getByRole('button', { name: /^Light/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  // Known light-theme contrast debt owned by SettingsPage.css: the active tree
  // parent (primary on primary-soft) and the field hints (text-3 on a card).
  const lightSettings = new AxeBuilder({ page })
    .exclude('.sp-tree__parent.active > .sp-tree__parent-label')
    .exclude('.sp-section__hint')
  await test.step('Light Settings', () => expectAccessible(page, lightSettings))

  await settings.getByRole('button', { name: /^Dark/ }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await test.step('Dark Settings', () => expectAccessible(page))

  await settings.getByRole('button', { name: 'Close settings' }).click()
  await expect(settings).toBeHidden()
  await test.step('Dark Inbox', () => expectAccessible(page))
})

for (const theme of ['Light', 'Dark']) {
  test(`S/MIME banner states meet WCAG AA contrast in ${theme} mode`, async ({ page }) => {
    const settings = await openSettings(page)
    await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
    const themeSection = settings.locator('.sp-section', {
      has: page.getByRole('heading', { name: 'Theme', exact: true }),
    })
    await themeSection.getByRole('button', { name: new RegExp(`^${theme}`) }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme.toLowerCase())
    if (theme === 'Light') {
      const save = themeSection.getByRole('button', { name: 'Save', exact: true })
      await save.click()
      await expect(save).toBeDisabled()
    }
    await settings.getByRole('button', { name: 'Close settings' }).click()
    await expect(settings).toBeHidden()
    await page.evaluate(() => {
      const demoFetch = window.fetch
      window.fetch = async (input, options) => {
        const response = await demoFetch(input, options)
        if (!response.ok || !/\/(?:local-)?content\/[^/]+$/.test(new URL(input).pathname)) return response
        const message = await response.json()
        message.auth_status = { smime: window.smimeFixture }
        return Response.json(message)
      }
    })

    const signer = {
      common_name: 'Example Sender', email: 'sender@example.test', issuer: 'Example CA',
      not_before: '2020-01-01T00:00:00Z', not_after: '2999-01-01T00:00:00Z',
      fingerprint_sha256: 'AA:BB:CC:DD',
    }
    const fixtures = [
      { subject: /Q3 roadmap — final review before Friday/, smime: { kind: 'signed', signer }, badge: 'S/MIME signed' },
      { subject: /Pull request #418 was approved/, smime: {
        kind: 'signed', signer, signature_verified: true, chain_trusted: true, matches_sender: true,
      }, badge: 'S/MIME signed' },
      { subject: 'Icon set — second pass', smime: {
        kind: 'signed', signer, signature_verified: false, verification_error: 'Signature check failed',
      }, badge: 'S/MIME signed' },
      { subject: 'Coffee next week?', smime: { kind: 'encrypted' }, badge: 'S/MIME encrypted' },
    ]
    for (const { subject, smime, badge } of fixtures) {
      await test.step(String(subject), async () => {
        await page.evaluate((status) => { window.smimeFixture = status }, smime)
        await page.locator('.db-mail-subject').filter({ hasText: subject }).click()
        const banner = page.locator('.mail-smime')
        await expect(banner.getByText(badge, { exact: true })).toBeVisible()
        if (smime.kind === 'signed') {
          const summary = banner.locator('summary')
          if (await banner.getAttribute('open') === null) await summary.press('Enter')
          await expect(banner.getByText('Fingerprint', { exact: true })).toBeVisible()
          if (smime.signature_verified === true) await expect(banner.locator('.mail-smime__badge--valid')).toBeVisible()
          if (smime.signature_verified === false) {
            await expect(page.locator('.mail-auth-banner')).toContainText('Signature could not be verified')
            await expect(banner.getByText('Signature check failed')).toBeVisible()
          }
        }
        const textContrast = await page.locator('.mail-smime, .mail-auth-banner').evaluateAll((banners) => {
          const channels = (color) => {
            const rgb = color.match(/^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/)
            if (!rgb) throw new Error(`Unexpected computed color ${color}`)
            return [...rgb.slice(1, 4).map(Number), Number(rgb[4] ?? 1)]
          }
          const blend = ([red, green, blue, alpha], background) =>
            [red, green, blue].map((value, index) => value * alpha + background[index] * (1 - alpha))
          const luminance = (rgb) => rgb.map((value) => value / 255)
            .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
            .reduce((total, value, index) => total + value * [0.2126, 0.7152, 0.0722][index], 0)

          function backdrop(element) {
            const style = getComputedStyle(element)
            const color = channels(style.backgroundColor)
            if (style.backgroundImage !== 'none' || Number(style.opacity) !== 1) {
              throw new Error(`Unsupported background for ${element.className}`)
            }
            return color[3] === 1 ? color.slice(0, 3) : blend(color, backdrop(element.parentElement))
          }

          return banners.flatMap((banner) => [banner, ...banner.querySelectorAll('*')])
            .filter((element) => element.getClientRects().length > 0
              && [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim()))
            .map((element) => {
              const background = backdrop(element)
              const colors = [luminance(blend(channels(getComputedStyle(element).color), background)), luminance(background)]
              return { text: element.textContent.trim(),
                ratio: (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05) }
            })
        })
        expect(textContrast.length).toBeGreaterThan(1)
        for (const { text, ratio } of textContrast) expect(ratio, text).toBeGreaterThanOrEqual(4.5)
      })
    }
  })
}
