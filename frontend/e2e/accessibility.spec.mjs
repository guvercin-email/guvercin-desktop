import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openCompose, openInbox, openRoadmapMessage, openSettings } from './demo.mjs'

async function expectAccessible(builder) {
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
  await test.step('Inbox', () => expectAccessible(new AxeBuilder({ page })))
  await openRoadmapMessage(page)
  await test.step('Reading pane', () => {
    // The sandboxed document contains sender-provided HTML.
    const reader = new AxeBuilder({ page }).exclude('iframe[title="mail-content"]')
    return expectAccessible(reader)
  })
})

test('Settings has no serious or critical violations', async ({ page }) => {
  await openSettings(page)
  await expectAccessible(new AxeBuilder({ page }))
})

test('Compose has no serious or critical violations', async ({ page }) => {
  await openCompose(page)
  await expectAccessible(new AxeBuilder({ page }))
})
