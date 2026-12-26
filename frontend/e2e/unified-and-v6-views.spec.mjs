import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSettings, roadmapRow, trackBrowserErrors } from './demo.mjs'

// The V6 views the daily-use passes touched: the unified inbox, the three
// list densities with their preview line, auto-advance after archiving, the
// cross-folder conversation, and the shortcut and message-source dialogs.
// Each checks WCAG A/AA rules with axe in the light and the dark theme.

const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const THEMES = ['light', 'dark']

async function useTheme(page, theme) {
  await page.evaluate((name) => {
    localStorage.setItem('theme_mode', 'manual')
    localStorage.setItem('theme_name', name)
    window.dispatchEvent(new Event('guvercin-theme-changed'))
  }, theme)
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
}

// Theme colours cross-fade and dialogs fade in; contrast measured halfway
// through is wrong, so finite animations end first.
async function expectWcagAA(page, include) {
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished)))
  const builder = new AxeBuilder({ page }).withTags(WCAG_AA).include(include)
  const { violations } = await builder.analyze()
  expect(violations.map(({ id, impact, help, nodes }) => ({
    id, impact, help, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  }))).toEqual([])
}

const rows = (page) => page.locator('.db-mail-item')
const readerSubject = (page) => page.locator('.db-mail-content-subject')
const toolbarButton = (page, name) => page.getByRole('group', { name: 'Toolbar' })
  .getByRole('button', { name, exact: true }).filter({ visible: true })

test.describe('Unified inbox', () => {
  const unifiedRows = (page) => page.locator('.db-unified-row')
  const subjects = (page) => page.locator('.db-unified-subject')

  async function openUnified(page) {
    await page.getByRole('button', { name: 'Unified inbox', exact: true }).click()
    const view = page.getByRole('region', { name: 'Unified inbox', exact: true })
    await expect(unifiedRows(page).first()).toBeVisible()
    return view
  }

  async function showRole(page, name) {
    const tab = page.getByRole('tab', { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0)
    await expect(unifiedRows(page).first()).toBeVisible()
  }

  test('switches roles, names recipients, deduplicates Flagged and selects rows', async ({ page }) => {
    await openUnified(page)
    await expect(page.getByRole('tab', { name: 'Inbox', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(subjects(page).filter({ hasText: /Q3 roadmap — final review/ })).toHaveCount(1)
    // Incoming rows name the sender, never a recipient.
    await expect(page.locator('.db-unified-sender-prefix')).toHaveCount(0)

    await showRole(page, 'Sent')
    const sentCount = await unifiedRows(page).count()
    expect(sentCount).toBeGreaterThan(1)
    // Every sent demo message has a recipient, so every row starts with "To:".
    await expect(page.locator('.db-unified-sender-prefix')).toHaveCount(sentCount)
    await expect(page.locator('.db-unified-sender-prefix').first()).toHaveText('To:')
    await expect(unifiedRows(page).filter({ hasText: 'lucas.bianchi@northwind.io' })).toHaveCount(1)

    await showRole(page, 'Drafts')
    const selfReview = unifiedRows(page).filter({ hasText: 'Self-review — draft' })
    await expect(selfReview.locator('.db-unified-sender-prefix')).toHaveText('To:')
    await expect(selfReview).toContainText('people@northwind.io')

    // Flagged mail also shows up in the Starred view; each message is listed once.
    await showRole(page, 'Flagged')
    const flagged = await subjects(page).allTextContents()
    expect(flagged.length).toBeGreaterThanOrEqual(2)
    expect(new Set(flagged).size).toBe(flagged.length)
    await expect(page.locator('.db-unified-star')).toHaveCount(flagged.length)

    await showRole(page, 'Inbox')
    const badge = page.locator('.db-unified-selected-badge')
    await expect(badge).toHaveCount(0)
    for (const subject of ['Coffee next week?', 'Icon set — second pass']) {
      await page.getByRole('checkbox', { name: `Select ${subject}`, exact: true }).check()
    }
    await expect(badge).toHaveText('2')
    await expect(unifiedRows(page).and(page.locator('.is-selected'))).toHaveCount(2)
    await page.getByRole('checkbox', { name: 'Select all loaded messages' }).check()
    await expect(badge).toHaveText(String(await unifiedRows(page).count()))
    await page.getByRole('checkbox', { name: 'Select all loaded messages' }).uncheck()
    await expect(badge).toHaveCount(0)
  })

  // The browser demo has no separate mail windows, so a row opens in the
  // Mail section's reading pane, with no error toast.
  test('clicking a row opens the message in the reading pane without an error toast', async ({ page }) => {
    const view = await openUnified(page)
    await subjects(page).filter({ hasText: /Q3 roadmap — final review/ }).click()
    await expect(view).toBeHidden()
    await expect(readerSubject(page)).toHaveText(/Q3 roadmap — final review before Friday/)
    await expect(page.locator('iframe[title="mail-content"]').contentFrame()
      .getByText(/Thanks for turning the deck around so quickly/)).toBeVisible()
    await expect(page.locator('.notify-host [role="alert"]')).toHaveCount(0)
    await expect(page.getByText('Not running inside Tauri', { exact: false })).toHaveCount(0)
  })

  test('role tabs are a single Tab stop driven by arrows, Home and End', async ({ page }) => {
    await openUnified(page)
    const tablist = page.getByRole('tablist', { name: 'Mailbox role' })
    const tab = (name) => tablist.getByRole('tab', { name, exact: true })
    await expect(tablist.locator('[role="tab"][tabindex="0"]')).toHaveCount(1)
    await expect(tablist.locator('[role="tab"][tabindex="-1"]')).toHaveCount(3)

    await tab('Inbox').focus()
    const expectRole = async (name) => {
      await expect(tab(name)).toBeFocused()
      await expect(tab(name)).toHaveAttribute('aria-selected', 'true')
      await expect(tab(name)).toHaveAttribute('tabindex', '0')
    }
    await page.keyboard.press('ArrowRight')
    await expectRole('Sent')
    await page.keyboard.press('End')
    await expectRole('Flagged')
    await page.keyboard.press('ArrowRight')
    await expectRole('Inbox')
    await page.keyboard.press('ArrowLeft')
    await expectRole('Flagged')
    await page.keyboard.press('Home')
    await expectRole('Inbox')
    await expect(page.getByText('Loading…', { exact: true })).toHaveCount(0)

    // Tab leaves the tablist instead of visiting every role.
    await page.keyboard.press('Tab')
    await expect(tablist.locator(':focus')).toHaveCount(0)
    await page.keyboard.press('Shift+Tab')
    await expectRole('Inbox')
  })

  test('role tab arrows follow reading direction in RTL', async ({ page }) => {
    await openUnified(page)
    await page.evaluate(() => { document.documentElement.dir = 'rtl' })
    const tablist = page.getByRole('tablist', { name: 'Mailbox role' })
    await tablist.getByRole('tab', { name: 'Inbox', exact: true }).focus()
    await page.keyboard.press('ArrowLeft')
    await expect(tablist.getByRole('tab', { name: 'Sent', exact: true })).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(tablist.getByRole('tab', { name: 'Inbox', exact: true })).toBeFocused()
  })

  for (const theme of THEMES) {
    test(`passes axe WCAG AA in the ${theme} theme, with rows selected`, async ({ page }) => {
      await useTheme(page, theme)
      await openUnified(page)
      await expectWcagAA(page, '.db-unified-inbox')
      await page.getByRole('checkbox', { name: 'Select Re: Q3 roadmap — final review before Friday', exact: true }).check()
      await expectWcagAA(page, '.db-unified-inbox')
      await showRole(page, 'Sent')
      await expectWcagAA(page, '.db-unified-inbox')
    })
  }
})

test.describe('List density', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  async function chooseDensity(page, name) {
    const settings = await openSettings(page)
    await settings.getByRole('button', { name: 'Appearance', exact: true }).click()
    await settings.getByRole('button', { name: 'Message List & Preview', exact: true }).click()
    await settings.getByRole('radio', { name: new RegExp(`^${name}`) }).check()
    await settings.getByRole('button', { name: 'Close settings' }).click()
    await page.getByRole('button', { name: 'Save all' }).last().click()
    await expect(settings).toBeHidden()
  }

  const firstRowHeight = async (page) => (await rows(page).first().boundingBox()).height
  const snippet = (page) => roadmapRow(page).locator('xpath=ancestor::li[1]').locator('.db-mail-snippet')

  test('Compact, Normal and Comfortable change the row height and the preview line', async ({ page }) => {
    // Normal (the default): sender, subject and a one-line preview.
    await expect(snippet(page)).toBeVisible()
    await expect(snippet(page)).toHaveText(/^Thanks for turning the deck around so quickly/)
    expect(await snippet(page).evaluate((node) => node.scrollHeight <= node.clientHeight + 1)).toBe(true)
    let height = await firstRowHeight(page)
    expect(height).toBeGreaterThanOrEqual(56)
    expect(height).toBeLessThanOrEqual(64)

    await chooseDensity(page, 'Comfortable')
    await expect(rows(page).first()).toBeVisible()
    await expect.poll(() => firstRowHeight(page)).toBeGreaterThanOrEqual(70)
    height = await firstRowHeight(page)
    expect(height).toBeLessThanOrEqual(78)
    await expect(snippet(page)).toBeVisible()

    await chooseDensity(page, 'Compact')
    await expect.poll(() => firstRowHeight(page)).toBeLessThanOrEqual(42)
    await expect(page.locator('.db-mail-snippet').filter({ visible: true })).toHaveCount(0)

    await chooseDensity(page, 'Normal')
    await expect.poll(() => firstRowHeight(page)).toBeGreaterThanOrEqual(56)
    expect(await firstRowHeight(page)).toBeLessThanOrEqual(64)
    await expect(snippet(page)).toBeVisible()
  })
})

test.describe('Mail ribbon', () => {
  for (const theme of THEMES) {
    test(`switches tabs by keyboard and exposes accessible ribbon actions (${theme})`, async ({ page }) => {
      await useTheme(page, theme)
      await openRoadmapMessage(page)
      const ribbon = page.locator('.db-mail-ribbon')
      const home = ribbon.getByRole('tab', { name: 'Home' })
      await expect(home).toHaveAttribute('aria-selected', 'true')
      await expectWcagAA(page, '.db-mail-ribbon')

      await home.press('ArrowRight')
      const file = ribbon.getByRole('tab', { name: 'File' })
      await expect(file).toBeFocused()
      await expect(file).toHaveAttribute('aria-selected', 'true')
      const download = toolbarButton(page, 'Download as')
      await download.click()
      for (const name of ['HTML', 'EML', 'PDF']) {
        await expect(toolbarButton(page, name)).toBeEnabled()
      }
      await expectWcagAA(page, '.db-mail-ribbon')
      await toolbarButton(page, 'EML').press('Escape')
      await expect(download).toBeFocused()
      await expect(download).toHaveAttribute('aria-expanded', 'false')

      await file.press('ArrowRight')
      const apps = toolbarButton(page, 'App menu')
      await expect(apps).toHaveAttribute('aria-pressed', 'true')
      await apps.click()
      await expect(apps).toHaveAttribute('aria-pressed', 'false')
      await apps.click()
      const mailboxes = toolbarButton(page, 'Mailboxes')
      const mailboxesWereVisible = await mailboxes.getAttribute('aria-pressed')
      await mailboxes.click()
      await expect(mailboxes).toHaveAttribute('aria-pressed', mailboxesWereVisible === 'true' ? 'false' : 'true')
      await mailboxes.click()

      const list = toolbarButton(page, 'Mail list')
      await list.click()
      await expect(page.locator('.db-mail-list')).toBeHidden()
      const fullscreen = toolbarButton(page, 'Mails fullscreen')
      await fullscreen.click()
      await expect(fullscreen).toHaveAttribute('aria-pressed', 'true')
      await expect(page.locator('.db-mail-list')).toBeVisible()
      await fullscreen.click()
      await expect(page.locator('.db-mail-list')).toBeHidden()
      await list.click()
      await expect(page.locator('.db-mail-list')).toBeVisible()
      await expectWcagAA(page, '.db-mail-ribbon')

      await ribbon.getByRole('tab', { name: 'Help' }).click()
      for (const name of ['Help', 'Contact Us', 'Feedback', 'Report Bug']) {
        await expect(toolbarButton(page, name)).toBeEnabled()
      }
      await toolbarButton(page, 'Contact Us').click()
      await expect(page.locator('.db-compose-format-dock')).toBeVisible()
      await expect(page.locator('.compose-view')).toContainText('hello@guvercin.email')
    })
  }

  test('anchors the toolbar and its popovers in all four tools regions', async ({ page }) => {
    await openRoadmapMessage(page)
    for (const region of ['top', 'bottom', 'left', 'right']) {
      await page.evaluate((side) => {
        const layout = { top: ['main', 'tabs'], bottom: [], left: ['apps', 'mailboxes', 'maillist'], right: [] }
        layout[side].push('tools')
        localStorage.setItem('layout', JSON.stringify(layout))
        window.dispatchEvent(new Event('guvercin-layout-changed'))
      }, region)
      const ribbon = page.locator(`.db-layout-region--${region} > .db-mail-ribbon`)
      await expect(ribbon).toBeVisible()
      await expect(page.locator('.db-navbar .db-mail-ribbon')).toHaveCount(0)
      await expect.poll(async () => (await readerSubject(page).boundingBox())?.width).toBeGreaterThanOrEqual(300)
      if (region === 'top' || region === 'bottom') {
        const navbar = await page.locator('.db-navbar').boundingBox()
        expect((await ribbon.boundingBox()).y).toBeGreaterThanOrEqual(navbar.y + navbar.height)
      }
      await ribbon.getByRole('tab', { name: 'File' }).click()
      const more = toolbarButton(page, 'More actions')
      if (region === 'left' || region === 'right') {
        await expect(more).toBeVisible()
        const clippedTabs = await ribbon.getByRole('tab').evaluateAll((tabs) => tabs.filter((tab) => {
          const text = document.createRange()
          text.selectNodeContents(tab)
          const { paddingLeft, paddingRight } = getComputedStyle(tab)
          const available = tab.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
          return Math.floor(text.getBoundingClientRect().width) > available
        }).map((tab) => tab.textContent))
        expect(clippedTabs).toEqual([])
      }
      const download = toolbarButton(page, 'Download as')
      if (!await download.isVisible()) {
        await more.press('Enter')
        await more.press('ArrowDown')
        await expect(download).toBeFocused()
      }
      await download.click()
      const pdf = toolbarButton(page, 'PDF')
      await expect(pdf).toBeInViewport()
      await pdf.press('Escape')
      await expect(download).toBeFocused()
      if (await more.count() && await more.getAttribute('aria-expanded') === 'true') {
        await download.press('Escape')
        await expect(more).toBeFocused()
      }
    }
  })

  test('respects all toolbar icon and label styles', async ({ page }) => {
    for (const [style, iconWidth, showsText] of [
      ['icon_text', '16px', true],
      ['icon_small', '14px', false],
      ['icon_large', '22px', false],
      ['text_small', null, true],
    ]) {
      await page.evaluate((value) => {
        localStorage.setItem('toolbar_style', value)
        window.dispatchEvent(new Event('guvercin-toolbar-style-changed'))
      }, style)
      const reply = toolbarButton(page, 'Reply')
      const icon = reply.locator('.svg-icon-inline')
      if (iconWidth) await expect(icon).toHaveCSS('width', iconWidth)
      else await expect(icon).toHaveCount(0)
      await expect(reply.locator('.db-submenu-main-btn__text')).toHaveCount(showsText ? 1 : 0)
      await expect(toolbarButton(page, 'New Mail')).toHaveClass(/db-new-mail-btn/)
    }
  })

  test('a second delete click leaves the auto-advanced message in the inbox', async ({ page }) => {
    const subjects = await page.locator('.db-mail-subject').allTextContents()
    await openRoadmapMessage(page)
    const next = subjects[subjects.findIndex((subject) => /Q3 roadmap — final review/.test(subject)) + 1].trim()
    const remove = toolbarButton(page, 'Delete')
    await remove.click()
    await expect(readerSubject(page)).toHaveText(next)
    await remove.dispatchEvent('click', { detail: 2 })
    await expect(readerSubject(page)).toHaveText(next)
    await expect(page.locator('.db-mail-subject', { hasText: next })).toBeVisible()
  })

  // Delete already moves to Trash, so Home carries no second trash button.
  test('Home has a single Delete and switches to compose actions while composing inline', async ({ page }) => {
    await openRoadmapMessage(page)
    const ribbon = page.locator('.db-mail-ribbon')
    await expect(toolbarButton(page, 'Delete').locator('img')).toHaveAttribute('src', /\/trash-bin\.svg$/)
    const more = ribbon.getByRole('button', { name: 'More actions', exact: true })
    await expect(more).toBeVisible()
    await more.click()
    await expect(ribbon.locator('.db-overflow-menu')).toBeVisible()
    await expect(ribbon.getByRole('button', { name: 'Move to Trash', exact: true })).toHaveCount(0)
    await more.click()

    const compose = await openCompose(page)
    for (const name of ['Send', 'Discard', 'Open in Window']) {
      await expect(toolbarButton(page, name)).toBeEnabled()
    }
    await expect(toolbarButton(page, 'Reply')).toHaveCount(0)
    await toolbarButton(page, 'Discard').click()
    await expect(compose).toBeHidden()
    await expect(toolbarButton(page, 'Send')).toHaveCount(0)
  })
})

test.describe('Auto-advance', () => {
  test('archiving the open message opens the next one', async ({ page }) => {
    const subjects = await page.locator('.db-mail-subject').allTextContents()
    await openRoadmapMessage(page)
    const index = subjects.findIndex((subject) => /Q3 roadmap — final review/.test(subject))
    const next = subjects[index + 1].trim()

    await toolbarButton(page, 'Archive').click()
    await expect(roadmapRow(page)).toHaveCount(0)
    await expect(readerSubject(page)).toHaveText(next)
    await expect(rows(page).filter({ has: page.locator('.db-mail-subject', { hasText: next }) })).toHaveClass(/\bselected\b/)
  })

  test('deleting the last message opens the one above it', async ({ page }) => {
    const subjects = (await page.locator('.db-mail-subject').allTextContents()).map((subject) => subject.trim())
    const [previous, last] = subjects.slice(-2)
    await rows(page).last().scrollIntoViewIfNeeded()
    await page.locator('.db-mail-subject', { hasText: last }).click()
    await expect(readerSubject(page)).toHaveText(last)

    await toolbarButton(page, 'Delete').click()
    await expect(page.locator('.db-mail-subject', { hasText: last })).toHaveCount(0)
    await expect(readerSubject(page)).toHaveText(previous)
  })

  test('a bulk archive leaves the reading pane alone', async ({ page }) => {
    for (const subject of ['Coffee next week?', 'Icon set — second pass']) {
      await rows(page).filter({ has: page.locator('.db-mail-subject', { hasText: subject }) })
        .getByRole('button', { name: /^(Select mail|Enter selection mode)$/ }).click()
    }
    await toolbarButton(page, 'Archive').click()
    await expect(page.locator('.db-mail-subject', { hasText: 'Coffee next week?' })).toHaveCount(0)
    await expect(readerSubject(page)).toHaveCount(0)
  })
})

test.describe('Conversation across folders', () => {
  for (const theme of THEMES) {
    test(`shows the three-message demo thread and passes axe WCAG AA (${theme})`, async ({ page }) => {
      await useTheme(page, theme)
      await page.locator('.db-mail-subject', { hasText: 'Re: that IMAP idle bug' }).click()
      await expect(readerSubject(page)).toHaveText('Re: that IMAP idle bug')
      await page.getByRole('button', { name: 'Conversation', exact: true }).click()
      const strip = page.getByRole('region', { name: 'Conversation', exact: true })
      await expect(strip.getByText('3 messages', { exact: true })).toBeVisible()
      for (const folder of ['Archive', 'Sent', 'Inbox']) {
        await expect(strip.getByText(folder, { exact: true })).toBeVisible()
      }
      await expect(strip.getByText(/Clients on the office network lose IDLE/).first()).toBeVisible()
      await expect(strip.getByText(/You were right — the connection was being dropped/).first()).toBeVisible()
      await expectWcagAA(page, '.db-conversation-strip')

      await strip.getByRole('button', { name: 'Expand all' }).click()
      await expect(strip.getByText(/Check whether anything in front of the server/).first()).toBeVisible()
      await expectWcagAA(page, '.db-conversation-strip')
    })
  }
})

test.describe('Dialogs', () => {
  for (const theme of THEMES) {
    test(`keyboard shortcuts open with ?, pass axe WCAG AA and close on Escape (${theme})`, async ({ page }) => {
      await useTheme(page, theme)
      await page.keyboard.press('?')
      const dialog = page.getByRole('dialog', { name: 'Keyboard Shortcuts' })
      await expect(dialog.getByText('Next message', { exact: true })).toBeVisible()
      await expectWcagAA(page, '.db-shortcut-help')
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    })

    test(`message source opens from the toolbar, passes axe WCAG AA and closes on Escape (${theme})`, async ({ page }) => {
      await useTheme(page, theme)
      await openRoadmapMessage(page)
      await page.getByRole('tab', { name: 'File', exact: true }).click()
      await toolbarButton(page, 'Source').click()
      const dialog = page.getByRole('dialog', { name: 'Raw message source' })
      await expect(dialog.locator('pre')).toContainText('Subject: Re: Q3 roadmap — final review before Friday')
      await expect(dialog.locator(':focus')).toHaveCount(1)
      await expectWcagAA(page, '.db-mail-headers-panel')
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      // Escape closed only the dialog: the message stays open.
      await expect(readerSubject(page)).toHaveText(/Q3 roadmap — final review/)
    })
  }
})

test.describe('Send later', () => {
  for (const theme of THEMES) {
    test(`a quick pick beside Send schedules the message and passes axe WCAG AA (${theme})`, async ({ page }) => {
      await useTheme(page, theme)
      const compose = await openCompose(page)
      const send = compose.locator('.cv-send-btn')
      await expect(send).toHaveText('Send')
      await compose.locator('.cv-send-later > summary').click()
      const panel = compose.getByRole('group', { name: 'Send later' })
      await expect(panel).toBeVisible()
      await expectWcagAA(page, '.cv-send-split')

      await panel.getByRole('button', { name: /^Tomorrow/ }).click()
      await expect(panel).toBeHidden()
      await expect(send).toHaveText('Schedule send')
      await expect(compose.locator('.cv-send-later > summary')).toBeFocused()

      await compose.locator('.cv-send-later > summary').click()
      await panel.getByRole('button', { name: 'Cancel scheduled send', exact: true }).click()
      await expect(send).toHaveText('Send')
      await compose.locator('.cv-send-later > summary').click()
      await expect(panel).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      await expect(compose).toBeVisible()
    })
  }
})
