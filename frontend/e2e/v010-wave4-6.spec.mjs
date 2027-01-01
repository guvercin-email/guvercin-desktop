import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openInbox, openRoadmapMessage, openSection, openSettings, roadmapSubject, trackBrowserErrors } from './demo.mjs'

const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const THEMES = ['light', 'dark']
const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await openInbox(page)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const sender = (queue, name) => queue.getByRole('group', { name, exact: true })
const priya = 'priya.raman@northwind.io'

async function useTheme(page, theme) {
  await page.evaluate((name) => {
    localStorage.setItem('theme_mode', 'manual')
    localStorage.setItem('theme_name', name)
    window.dispatchEvent(new Event('guvercin-theme-changed'))
  }, theme)
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
}

async function expectWcagAA(page, selector) {
  await expect(page.locator(selector)).toBeVisible()
  // Measure the final theme colors, after the cross-fade and dialog animations.
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map(animation => animation.finished)))
  const { violations, passes } = await new AxeBuilder({ page }).include(selector).withTags(WCAG_AA).analyze()
  expect(violations.map(({ id, impact, help, nodes }) => ({
    id, impact, help, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  })), selector).toEqual([])
  expect(passes.map(rule => rule.id), `Contrast measured in ${selector}`).toContain('color-contrast')
}

async function openDialog(page, trigger, name) {
  await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
  await trigger.press('Enter')
  const dialog = page.getByRole('dialog', { name, exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  await expect(button(dialog, 'Close')).toBeFocused()
  return dialog
}

async function escapeDialog(page, dialog, trigger) {
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
}

async function openQueue(page) {
  const trigger = button(page, 'First-time senders')
  const queue = await openDialog(page, trigger, 'Review new senders')
  await expect(queue.getByRole('status')).toHaveText(/^Senders to review: [1-9]\d*$/)
  return { queue, trigger }
}

async function openPacks(page) {
  const settings = await openSettings(page)
  await button(settings, 'Email').click()
  await button(settings, 'Rules').click()
  const trigger = button(settings, 'Rule & snippet packs')
  const packs = await openDialog(page, trigger, 'Rule & Snippet Packs')
  return { settings, packs, trigger }
}

async function expectPaused(settings, names) {
  // Check the reloaded Rules editor, independently of the preview's notice.
  for (const name of names) {
    const enable = settings.getByRole('checkbox', { name: `Enable ${name}`, exact: true })
    await expect(enable).toBeVisible()
    await expect(enable).not.toBeChecked()
  }
}

for (const theme of THEMES) {
  test.describe(`Wave 4 · ${theme} · axe WCAG AA`, () => {
    test.beforeEach(async ({ page }) => {
      await useTheme(page, theme)
    })

    test('Screener skips contacts, remembers sender choices and returns focus on Escape', async ({ page }) => {
      const { queue, trigger } = await openQueue(page)
      const rows = queue.getByRole('listitem')
      const count = await rows.count()
      await expect(queue.getByRole('status')).toHaveText(`Senders to review: ${count}`)
      await expect(sender(queue, priya)).toHaveCount(0)
      const github = sender(queue, 'notifications@github.com')
      const stripe = sender(queue, 'receipts@stripe.com')
      await expect(button(github, 'Block Sender')).toBeEnabled()
      await expectWcagAA(page, '.screener-queue')

      await page.keyboard.press('Shift+Tab')
      await expect(button(queue, 'Block Sender').last()).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(button(queue, 'Close')).toBeFocused()
      await button(github, 'Send to Newsletters').press('Enter')
      await expect(github).toHaveCount(0)
      await expect(queue.locator(':focus')).toHaveAccessibleName('Allow to Inbox')
      await button(stripe, 'Allow to Inbox').press('Enter')
      await expect(stripe).toHaveCount(0)
      await expect(queue.getByRole('status')).toHaveText(`Senders to review: ${count - 2}`)
      await escapeDialog(page, queue, trigger)

      // Both choices override the automatic classification of these messages.
      const categories = page.getByRole('tablist', { name: 'Inbox categories' })
      await categories.getByRole('tab', { name: /^Newsletters\b/ }).click()
      await expect(page.locator('.db-mail-subject', { hasText: 'Pull request #418' })).toBeVisible()
      await categories.getByRole('tab', { name: /^Primary\b/ }).click()
      await expect(page.locator('.db-mail-subject', { hasText: 'Your receipt from Studio Quarter' })).toBeVisible()
      await openQueue(page)
      await expect(rows).toHaveCount(count - 2)
      await expect(github).toHaveCount(0)
      await expect(stripe).toHaveCount(0)
      await escapeDialog(page, queue, trigger)
    })

    test('Developer pack imports with every rule paused and Escape preserves Settings', async ({ page }) => {
      const { settings, packs, trigger } = await openPacks(page)
      const rules = ['GitHub notifications', 'CI failures', 'PR reviews']
      await expect(packs.getByRole('tab', { name: 'Starter Packs' })).toHaveAttribute('aria-selected', 'true')
      await expect(button(packs, 'Developer')).toHaveAttribute('aria-pressed', 'true')
      await expect(packs.getByText('All imported rules start paused so you can review them first.')).toBeVisible()
      await expect(packs.getByRole('heading', { level: 4 })).toHaveText([...rules, 'Review reply'])
      await expectWcagAA(page, '.rule-packs')
      await button(packs, 'Import').click()
      await expect(packs.getByRole('status')).toHaveText('Pack imported.')
      await packs.getByRole('tab', { name: 'Export Pack' }).click()
      await expect(packs.getByRole('checkbox', { name: 'Review reply', exact: true })).toBeVisible()
      await escapeDialog(page, packs, trigger)
      await expect(settings).toBeVisible()
      await expectPaused(settings, rules)
    })

    test('Sender details expands in the reader and filters mail by the displayed address', async ({ page }) => {
      await openRoadmapMessage(page)
      const toggle = button(page, 'Sender details')
      const card = page.locator('.db-reader-header .sender-dossier')
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(card).toBeHidden()
      await toggle.press('Enter')
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await expect(card.getByRole('heading', { name: /Priya Raman/ })).toContainText(priya)
      await expect(card.locator('dt')).toHaveText(['Messages', 'Unread', 'Attachments', 'First contact'])
      await expect(card.locator('dd').first()).toHaveText('1')
      await expect(card.locator('dd time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
      await expect(card.getByRole('button', { name: roadmapSubject })).toBeEnabled()
      await expect(card.getByText('Calculated locally from cached mail.')).toBeVisible()
      await expectWcagAA(page, '.sender-dossier')
      await toggle.press('Space')
      await expect(card).toBeHidden()
      await toggle.press('Enter')
      await button(card, 'Find emails from this sender').click()
      await expect(page.locator('.db-search-results-banner__sender')).toHaveText(`From ${priya}`)
      await expect(page.locator('.db-mail-subject')).toHaveText([roadmapSubject])
    })
  })
}

test('Screener groups repeat senders and blocking removes both inbox messages', async ({ page }) => {
  const subjects = page.locator('.db-mail-subject').filter({ hasText: /Five type pairings|Spacing scales/ })
  await expect(subjects).toHaveCount(2)
  const { queue, trigger } = await openQueue(page)
  const digest = queue.getByRole('listitem').filter({ hasText: 'digest@lumen.design' })
  await expect(digest).toContainText('2 messages')
  await expect(digest).toContainText('Five type pairings that survive dark mode')
  await button(digest, 'Block Sender').click()
  await expect(digest).toHaveCount(0)
  await escapeDialog(page, queue, trigger)
  await expect(subjects).toHaveCount(0)
})

test('Import JSON rejects invalid input and overrides an explicit enabled flag', async ({ page }) => {
  const { settings, packs, trigger } = await openPacks(page)
  await packs.getByRole('tab', { name: 'Starter Packs' }).press('ArrowRight')
  await expect(packs.getByRole('tab', { name: 'Import JSON' })).toBeFocused()
  const input = packs.getByRole('textbox', { name: 'Or paste pack JSON' })
  await input.fill('{}')
  await button(packs, 'Preview').click()
  await expect(packs.getByRole('alert')).toContainText('Invalid or unsupported pack.')
  await expect(button(packs, 'Import')).toHaveCount(0)
  const name = 'Flag roadmap'
  await input.fill(JSON.stringify({
    format: 'guvercin-pack-v1',
    rules: [{ name, expression: 'subject:roadmap', actions: [{ type: 'star' }], enabled: true }],
    snippets: [],
  }))
  await button(packs, 'Preview').click()
  await expect(packs.getByRole('heading', { name, exact: true })).toBeVisible()
  await button(packs, 'Import').click()
  await expect(packs.getByRole('status')).toHaveText('Pack imported.')
  await escapeDialog(page, packs, trigger)
  await expectPaused(settings, [name])
})

test('Sender details opens another cached message from the same sender', async ({ page }) => {
  await page.locator('.db-mail-subject', { hasText: 'Five type pairings that survive dark mode' }).click()
  await button(page, 'Sender details').click()
  const card = page.getByRole('region', { name: /digest@lumen\.design/ })
  await expect(card.getByRole('listitem')).toHaveCount(2)
  await card.getByRole('button', { name: /Spacing scales, explained without the maths/ }).click()
  await expect(page.locator('.db-mail-content-subject')).toHaveText('Spacing scales, explained without the maths')
})

// These components have no demo entry points yet. Only an absent launcher
// can skip a case. Once present, opening, content, axe and Escape must work.
test.describe('Waves 5/6', () => {
  async function launch(page, name) {
    const trigger = button(page, name)
    test.skip(await trigger.count() === 0, `Awaiting demo wiring for “${name}”`)
    await trigger.click()
  }

  async function checkBothThemes(page, selector) {
    for (const theme of THEMES) {
      await test.step(`axe WCAG AA in ${theme}`, async () => {
        await useTheme(page, theme)
        await expectWcagAA(page, selector)
      })
    }
  }

  const dialogs = [
    { title: 'Smart views', selector: '.smart-views', role: 'button', name: 'New smart view' },
    { title: 'Workspaces', selector: '.ws-focus', role: 'heading', name: 'Vacation / Focus Gatekeeper' },
    { title: 'RSS reader', selector: '.rss-reader', role: 'button', name: 'Add feed' },
    { title: 'Email aliases', selector: '.alias-manager', role: 'searchbox', name: 'Search aliases' },
    { title: 'Cold Vault', selector: '.cold-vault', role: 'tab', name: 'Browse & verify' },
    { title: 'Inbox health', selector: '.inbox-health', role: 'heading', name: 'Recommended actions' },
    { title: 'guvercin in 60 seconds', selector: '.workflow-tour', role: 'heading', name: 'Move through your inbox' },
    { title: 'Archive proof', selector: '.archive-proof', role: 'tab', name: 'Verify proof', prepare: openRoadmapMessage },
  ]

  for (const { title, selector, role, name, prepare } of dialogs) {
    test(`${title} · dialog content, WCAG AA and Escape`, async ({ page }) => {
      if (prepare) await prepare(page)
      const dialog = page.getByRole('dialog', { name: title, exact: true })
      // The first-run tour can already be open.
      if (!await dialog.isVisible()) await launch(page, title)
      await expect(dialog).toHaveAttribute('aria-modal', 'true')
      await expect(dialog.getByRole(role, { name, exact: true })).toBeVisible()
      await expect(dialog.locator(':focus')).toHaveCount(1)
      await checkBothThemes(page, selector)
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
    })
  }

  test('Private note editor meets WCAG AA and Escape discards the draft', async ({ page }) => {
    await openRoadmapMessage(page)
    await launch(page, 'Private note')
    const note = page.getByRole('region', { name: 'Private note', exact: true })
    const editor = note.getByRole('textbox', { name: 'Private note' })
    await editor.fill('Local draft')
    await checkBothThemes(page, '.private-note')
    await editor.press('Escape')
    await expect(editor).toBeHidden()
    await expect(button(note, 'Private note')).toBeFocused()
    await button(note, 'Private note').click()
    await expect(editor).toHaveValue('')
  })

  test('Task board exposes all three columns and meets WCAG AA', async ({ page }) => {
    await openSection(page, 'Todo')
    await expect(button(page, 'New task')).toBeVisible()
    const board = page.getByRole('region', { name: 'Task board', exact: true })
    if (!await board.isVisible()) await launch(page, 'Task board')
    await expect(board.getByRole('combobox', { name: 'Sort tasks' })).toBeVisible()
    await expect(board.getByRole('heading')).toHaveText([/^To Do \d+$/, /^In Progress \d+$/, /^Done \d+$/])
    await checkBothThemes(page, '.task-kanban')
  })
})
