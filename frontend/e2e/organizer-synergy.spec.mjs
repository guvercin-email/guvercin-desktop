import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { openInbox, openSection, trackBrowserErrors } from './demo.mjs'

// Organizer quick-add (EN + TR natural-language dates), the Tasks focus tabs
// and chips, and the Contacts person timeline, each checked with axe for
// WCAG A/AA in the light and the dark theme.
//
// The clock is pinned to Wednesday, December 23, 2026 at noon in Istanbul,
// so "Fri 14:00" is always Friday, December 25. The demo seeds its tasks from
// the same clock.

test.use({ timezoneId: 'Europe/Istanbul' })

const NOON_WEDNESDAY = new Date('2026-12-23T12:00:00+03:00')
const WCAG_AA = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']
const browserErrors = new WeakMap()

test.beforeEach(async ({ page }) => {
  browserErrors.set(page, trackBrowserErrors(page))
  await page.clock.setFixedTime(NOON_WEDNESDAY)
})

test.afterEach(({ page }) => {
  expect(browserErrors.get(page) || [], 'Demo browser errors').toEqual([])
})

async function useTheme(page, theme) {
  await page.evaluate((name) => {
    localStorage.setItem('theme_mode', 'manual')
    localStorage.setItem('theme_name', name)
    window.dispatchEvent(new Event('guvercin-theme-changed'))
  }, theme)
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
}

async function expectWcagAA(page, include) {
  // Theme colours cross-fade; let finite animations end before measuring.
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished)))
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_AA).include(include).analyze()
  expect(violations.map(({ id, impact, help, nodes }) => ({
    id, impact, help, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
  }))).toEqual([])
}

async function useTurkish(page) {
  await page.addInitScript(() => {
    localStorage.setItem('language', 'tr')
    localStorage.setItem('temp_language', 'tr')
  })
}

// ── Calendar quick-add ──

async function openCalendar(page) {
  await openSection(page, 'Calendar')
  // A new event takes its default calendar from the sidebar list.
  await expect(page.locator('label').filter({ hasText: /^Work/ }).first()).toBeVisible()
  return page.getByRole('textbox', { name: 'New event: Add a title', exact: true })
}

for (const [language, phrase, title] of [
  ['English', 'Meeting with Maya Fri 14:00 1h', 'Meeting with Maya'],
  ['Turkish', 'Maya ile toplantı Cum 14:00 1 sa', 'Maya ile toplantı'],
]) {
  test(`Calendar quick-add reads a ${language} date and opens a prefilled editor`, async ({ page }) => {
    await openInbox(page)
    const quickAdd = await openCalendar(page)
    await quickAdd.fill(phrase)
    const preview = page.locator('.cal-quickadd-preview')
    await expect(preview).toBeVisible()
    await expect(preview).toHaveText(/^Fri, Dec 25 · 02:00\sPM–03:00\sPM$/u)
    await expect(quickAdd).toHaveAccessibleDescription(/Fri, Dec 25/)

    await quickAdd.press('Enter')
    const editor = page.getByRole('dialog', { name: 'New event', exact: true })
    await expect(editor.getByPlaceholder('Add a title')).toHaveValue(title)
    const starts = editor.getByRole('group', { name: 'Starts', exact: true })
    const ends = editor.getByRole('group', { name: 'Ends', exact: true })
    await expect(starts.getByLabel('Date', { exact: true })).toHaveValue('2026-12-25')
    await expect(starts.getByLabel('Time', { exact: true })).toHaveValue('14:00')
    await expect(ends.getByLabel('Date', { exact: true })).toHaveValue('2026-12-25')
    await expect(ends.getByLabel('Time', { exact: true })).toHaveValue('15:00')
    await expect(quickAdd).toHaveValue('')
    await expect(preview).toBeHidden()

    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(editor).toBeHidden()
    await page.getByRole('button', { name: 'Agenda', exact: true }).click()
    await expect(page.locator('.cal-agenda-title', { hasText: title })).toHaveCount(1)
  })
}

test('Calendar quick-add keeps a plain title and opens the normal editor', async ({ page }) => {
  await openInbox(page)
  const quickAdd = await openCalendar(page)
  await quickAdd.fill('Wash the car')
  await expect(page.locator('.cal-quickadd-preview')).toBeHidden()
  await quickAdd.press('Enter')
  const editor = page.getByRole('dialog', { name: 'New event', exact: true })
  await expect(editor.getByPlaceholder('Add a title')).toHaveValue('Wash the car')
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(editor).toBeHidden()
})

// ── Tasks quick-add, focus tabs and chips ──

const taskRow = (page, title) => page.locator('.td-task').filter({
  has: page.locator('.td-task-title', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }),
})

async function openTasks(page, sectionName = 'Todo') {
  await openSection(page, sectionName)
  await expect(taskRow(page, 'Revise Q3 roadmap deck')).toBeVisible()
}

test('Tasks quick-add creates dated tasks from English and Turkish phrases', async ({ page }) => {
  await openInbox(page)
  await openTasks(page)
  const quickAdd = page.getByRole('textbox', { name: 'New task', exact: true })
  const preview = page.locator('.td-quickadd-preview')
  const addButton = page.getByRole('button', { name: 'Add', exact: true })
  await expect(addButton).toBeDisabled()

  await quickAdd.fill('Ship release notes tomorrow 16:00')
  await expect(preview).toHaveText(/^Thu, Dec 24 · 04:00\sPM–05:00\sPM$/u)
  await quickAdd.press('Enter')
  await expect(taskRow(page, 'Ship release notes')).toHaveCount(1)
  await expect(taskRow(page, 'Ship release notes').locator('.td-due')).toHaveText(/^Tomorrow 04:00\sPM$/u)
  await expect(quickAdd).toHaveValue('')
  await expect(quickAdd).toBeFocused()
  await expect(preview).toBeHidden()

  await quickAdd.fill('Raporu gönder Cuma')
  await expect(preview).toHaveText('Fri, Dec 25')
  await addButton.click()
  await expect(taskRow(page, 'Raporu gönder')).toHaveCount(1)
  await expect(taskRow(page, 'Raporu gönder').locator('.td-due')).toHaveText('Dec 25')

  // A title without a date stays whole and undated.
  await quickAdd.fill('Read the Monday digest')
  await expect(preview).toBeHidden()
  await quickAdd.press('Enter')
  await expect(taskRow(page, 'Read the Monday digest')).toHaveCount(1)
  await expect(taskRow(page, 'Read the Monday digest').locator('.td-due')).toHaveCount(0)
})

test('Tasks quick-add previews and saves in the Turkish interface', async ({ page }) => {
  await useTurkish(page)
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('lang', 'tr')
  await openSection(page, 'Görevler')
  await expect(taskRow(page, 'Revise Q3 roadmap deck')).toBeVisible()
  const quickAdd = page.getByRole('textbox', { name: 'Yeni görev', exact: true })
  await expect(quickAdd).toHaveAttribute('placeholder', 'Görev başlığı')
  await quickAdd.fill('Doktor randevusu yarın 09:30 45 dk')
  await expect(page.locator('.td-quickadd-preview')).toHaveText('24 Ara Per · 09:30–10:15')
  await quickAdd.press('Enter')
  await expect(taskRow(page, 'Doktor randevusu')).toHaveCount(1)
  await expect(taskRow(page, 'Doktor randevusu').locator('.td-due')).toHaveText('Yarın 09:30')
  const focus = page.getByRole('group', { name: 'Filtrele', exact: true })
  await expect(focus.getByRole('button')).toHaveText(['Hepsi', 'Bugün', 'Yaklaşan'])
})

test('Tasks focus tabs narrow the list to today or upcoming work', async ({ page }) => {
  await openInbox(page)
  await openTasks(page)
  const focus = page.getByRole('group', { name: 'Filter', exact: true })
  const tab = (name) => focus.getByRole('button', { name, exact: true })
  await expect(tab('All')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.td-completed')).toBeVisible()

  await tab('Today').click()
  await expect(tab('Today')).toHaveAttribute('aria-pressed', 'true')
  await expect(taskRow(page, 'Review icon set second pass')).toBeVisible()
  await expect(taskRow(page, 'Pick up dry cleaning')).toBeVisible() // overdue
  await expect(taskRow(page, 'Renew passport')).toHaveCount(0)
  await expect(taskRow(page, 'Read The Weekly Kernel #212')).toHaveCount(0)
  await expect(page.locator('.td-completed')).toHaveCount(0)

  await tab('Upcoming').click()
  await expect(taskRow(page, 'Renew passport')).toBeVisible()
  await expect(taskRow(page, 'Revise Q3 roadmap deck')).toBeVisible()
  await expect(taskRow(page, 'Review icon set second pass')).toHaveCount(0)
  await expect(taskRow(page, 'Pick up dry cleaning')).toHaveCount(0)
  await expect(taskRow(page, 'Read The Weekly Kernel #212')).toHaveCount(0)

  // The Today view in the sidebar is already focused and hides the tabs.
  await page.locator('.td-lists-pane').getByRole('button', { name: /^Today/ }).click()
  await expect(focus).toHaveCount(0)
  await page.locator('.td-lists-pane').getByRole('button', { name: /^All tasks/ }).click()
  await expect(tab('Upcoming')).toHaveAttribute('aria-pressed', 'true')

  await tab('All').click()
  await expect(taskRow(page, 'Read The Weekly Kernel #212')).toBeVisible()
  await expect(page.locator('.td-completed')).toBeVisible()
})

async function seedLinkedTasks(page) {
  await page.evaluate(async () => {
    const add = (card) => fetch('/api/tasks/1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listId: 1, notes: '', due: '', hasDueTime: false, priority: 'none', completed: false, starred: false, subtasks: [], ...card,
      }),
    })
    await add({
      title: 'Answer Priya about the roadmap',
      source_subject: 'Q3 roadmap — final review before Friday',
      source_uid: '1042',
      source_mailbox: 'INBOX',
      source_from: 'Priya Raman <priya.raman@northwind.io>',
    })
    await add({ title: 'Water the plants', recurrence: 'weekly' })
    await add({ title: 'Pay the studio rent', recurrence: { freq: 'monthly', interval: 1 } })
  })
}

test('Tasks show a linked-email chip and a recurring badge', async ({ page }) => {
  await openInbox(page)
  await seedLinkedTasks(page)
  await openTasks(page)

  const linked = taskRow(page, 'Answer Priya about the roadmap')
  await expect(linked.locator('.td-chip--mail')).toHaveText('Q3 roadmap — final review before Friday')
  await expect(linked.locator('.td-chip--mail')).toHaveAttribute('title', /Priya Raman/)
  await expect(linked.locator('.td-chip--repeat')).toHaveCount(0)
  await expect(taskRow(page, 'Water the plants').locator('.td-chip--repeat')).toHaveText('Weekly')
  await expect(taskRow(page, 'Pay the studio rent').locator('.td-chip--repeat')).toHaveText('Monthly')
  await expect(taskRow(page, 'Read The Weekly Kernel #212').locator('.td-chip')).toHaveCount(0)

  await linked.locator('.td-task-main').click()
  const editor = page.getByRole('dialog', { name: 'Edit task', exact: true })
  await expect(editor.locator('.td-editor-links')).toContainText('Source: Q3 roadmap — final review before Friday')
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(editor).toBeHidden()
})

// ── Contacts person timeline ──

const TIMELINE = {
  email: 'priya.raman@northwind.io',
  mails: [
    {
      uid: '1042', mailbox: 'INBOX', subject: 'Q3 roadmap — final review before Friday',
      date: '2026-12-23T09:12:00+03:00', preview_snippet: 'Thanks for turning the deck around so quickly.',
      seen: false, has_attachments: true,
    },
    {
      uid: '1017', mailbox: 'Sent', subject: 'Re: Headcount slide',
      date: '2026-12-18T16:40:00+03:00', preview_snippet: 'Updated numbers attached.', seen: true, has_attachments: false,
    },
  ],
  events: [
    { id: 7, title: 'Quarterly planning (past)', start: '2026-12-02T10:00', end: '2026-12-02T11:00', calendar_id: 1 },
    { id: 9, title: 'Roadmap review with Priya', start: '2026-12-28T14:00', end: '2026-12-28T15:00', calendar_id: 1 },
  ],
  mail_count: 2,
  event_count: 2,
}

// The demo wraps window.fetch at startup; this wrapper goes on top of it and
// answers only the timeline route, after a short delay so the loading state
// can be measured. `__timelineRequests` lists the requests that were answered;
// ones the UI aborted (React StrictMode mounts effects twice in development)
// are dropped, the way a real fetch would reject them.
async function serveTimeline(page, body, { status = 200, delayMs = 250 } = {}) {
  await page.evaluate(({ payload, code, wait }) => {
    window.__timelineRequests = []
    const inner = window.fetch
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url, window.location.origin)
      if (/^\/api\/contacts\/[^/]+\/timeline$/.test(url.pathname)) {
        const signal = init?.signal || (typeof input === 'string' ? null : input.signal)
        await new Promise((resolve) => setTimeout(resolve, wait))
        if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
        window.__timelineRequests.push(url.pathname + url.search)
        return new Response(JSON.stringify(payload), { status: code, headers: { 'Content-Type': 'application/json' } })
      }
      return inner(input, init)
    }
  }, { payload: body, code: status, wait: delayMs })
}

async function openPriya(page) {
  await openSection(page, 'Contacts')
  const list = page.getByRole('complementary').filter({ hasText: /\d+ contacts?/ })
  await list.getByText('Priya Raman').click()
  await expect(page.locator('.cs-view-name')).toContainText('Priya Raman')
}

test('Contacts shows recent mail and meetings with the selected person', async ({ page }) => {
  await openInbox(page)
  await serveTimeline(page, TIMELINE, { delayMs: 800 })
  await openPriya(page)

  const timeline = page.getByRole('region', { name: 'Mails · Agenda', exact: true })
  await expect(timeline).toHaveAttribute('aria-busy', 'true')
  const bodyWhileLoading = await page.locator('.cs-view-body').boundingBox()
  const cardWhileLoading = await timeline.boundingBox()
  await expect(timeline).toHaveAttribute('aria-busy', 'false')

  const mails = timeline.locator('.cs-tl-group').nth(0)
  await expect(mails.locator('.cs-tl-head')).toHaveText('Mails2')
  await expect(mails.locator('.cs-tl-title')).toHaveText([
    'Unread: Q3 roadmap — final review before Friday',
    'Re: Headcount slide',
  ])
  await expect(mails.locator('.cs-tl-row').first()).toHaveClass(/is-unread/)
  await expect(mails.getByRole('img', { name: 'Has attachments' })).toHaveCount(1)
  await expect(mails.locator('.cs-tl-date').first()).toHaveText(/^09:12\sAM$/u)

  const meetings = timeline.locator('.cs-tl-group').nth(1)
  // Upcoming first, then past.
  await expect(meetings.locator('.cs-tl-title')).toHaveText(['Roadmap review with Priya', 'Quarterly planning (past)'])

  // The details above the timeline did not move while it loaded.
  expect(await page.locator('.cs-view-body').boundingBox()).toEqual(bodyWhileLoading)
  const cardLoaded = await timeline.boundingBox()
  expect(cardLoaded.y).toBe(cardWhileLoading.y)

  const requests = await page.evaluate(() => window.__timelineRequests)
  expect(requests).toEqual(['/api/contacts/1/timeline?email=priya.raman%40northwind.io&limit=20'])
})

test('Contacts timeline shows calm empty states', async ({ page }) => {
  await openInbox(page)
  await serveTimeline(page, { email: 'priya.raman@northwind.io', mails: [], events: [], mail_count: 0, event_count: 0 }, { delayMs: 0 })
  await openPriya(page)
  const timeline = page.getByRole('region', { name: 'Mails · Agenda', exact: true })
  await expect(timeline.locator('.cs-tl-empty')).toHaveText(['No messages', 'No events in this period.'])
})

test('Contacts hides the timeline when the backend has no timeline route', async ({ page }) => {
  await openInbox(page)
  await serveTimeline(page, { status: 'error', message: 'not found' }, { status: 404, delayMs: 0 })
  await openPriya(page)
  await expect(page.locator('.cs-view-body')).toContainText('priya.raman@northwind.io')
  await expect(page.locator('.cs-timeline')).toHaveCount(0)
  // Switching contacts does not ask again for the same account.
  const list = page.getByRole('complementary').filter({ hasText: /\d+ contacts?/ })
  await serveTimeline(page, TIMELINE, { delayMs: 0 })
  await list.getByText('Omar Haddad').click()
  await expect(page.locator('.cs-view-name')).toContainText('Omar Haddad')
  await expect(page.locator('.cs-timeline')).toHaveCount(0)
  expect(await page.evaluate(() => window.__timelineRequests)).toEqual([])
})

test('Contacts timeline reports a failed load without breaking the details', async ({ page }) => {
  await openInbox(page)
  await serveTimeline(page, { status: 'error', message: 'boom' }, { status: 500, delayMs: 0 })
  await openPriya(page)
  const timeline = page.getByRole('region', { name: 'Mails · Agenda', exact: true })
  await expect(timeline.getByRole('status')).toHaveText('Could not load messages.')
  await expect(page.locator('.cs-view-actions').getByRole('button', { name: 'Send email', exact: true })).toBeEnabled()
})

test('Arabic organizer at 850px keeps the quick-add preview and demo timelines readable', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 950 })
  await page.addInitScript(() => {
    localStorage.setItem('language', 'ar')
    localStorage.setItem('temp_language', 'ar')
  })
  await openInbox(page)
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl')

  await openSection(page, 'التقويم')
  const quickAdd = page.locator('.cal-quickadd-input')
  const preview = page.locator('.cal-quickadd-preview')
  await quickAdd.fill('Meeting with Maya Fri 14:00 1h')
  await expect(preview).toContainText('الجمعة')
  const pillBox = await preview.boundingBox()
  const inputBox = await quickAdd.boundingBox()
  const navBox = await page.locator('.cal-navbar').boundingBox()
  expect(pillBox.x + pillBox.width).toBeCloseTo(inputBox.x + inputBox.width)
  expect(pillBox.y + pillBox.height).toBeLessThanOrEqual(navBox.y)

  await openSection(page, 'المهام')
  await expect(taskRow(page, 'Revise Q3 roadmap deck').locator('.td-chip--mail')).toContainText('Q3 roadmap')
  await expect(taskRow(page, 'Water the balcony plants').locator('.td-chip--repeat')).toBeVisible()

  await openSection(page, 'جهات الاتصال')
  const list = page.locator('.cs-list-pane')
  const timeline = page.locator('.cs-timeline[aria-busy="false"]')
  for (const [contact, mail, meeting] of [
    ['Priya Raman', 'Re: Q3 roadmap — final review before Friday', 'Roadmap review with Priya'],
    ['Maya Osei', 'Icon set — second pass', 'Design review'],
    ['Omar Haddad', 'Saturday photo walk', 'Plan the photo walk with Omar'],
    ['Deniz Aydın', 'Coffee next week?', 'Coffee with Deniz'],
  ]) {
    await list.getByText(contact, { exact: true }).click()
    const subject = timeline.locator('.cs-tl-title').filter({ has: page.getByText(mail, { exact: true }) })
    await expect(subject).toBeVisible()
    expect(await subject.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await expect(timeline.getByText(meeting, { exact: true })).toBeVisible()
  }
})

test('the migration wizard imports dropped EML and picked MBOX files', async ({ page }) => {
  await openInbox(page)
  await page.getByTitle('Import mail', { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Import mail' })
  const sources = dialog.locator('.mail-import-modal__source-options')
  const instructions = dialog.getByRole('list', { name: 'Thunderbird' })
  await expect(instructions).toContainText('Export Folder')
  await sources.getByRole('button', { name: 'Apple Mail' }).click()
  await expect(dialog.getByRole('list', { name: 'Apple Mail' }).locator('code')).toHaveText('mbox')
  await sources.getByRole('button', { name: 'Gmail Takeout' }).click()
  await expect(dialog.getByRole('list', { name: 'Gmail Takeout' })).toContainText('Google Takeout')
  await sources.getByRole('button', { name: 'Outlook / Proton EML' }).click()
  await expect(dialog.getByRole('list', { name: 'Outlook / Proton EML' })).toContainText('Choose an EML file')
  await expect(dialog.locator('.mail-import-modal__badge')).toBeHidden()

  const message = (id) => `From: QA <qa@example.test>\nSubject: Migration test\nMessage-ID: <${id}@example.test>\n\nTest body\n`
  const transfer = await page.evaluateHandle((content) => {
    const data = new DataTransfer()
    data.items.add(new File([content], 'outlook.eml', { type: 'message/rfc822' }))
    return data
  }, message('outlook'))
  const dropzone = dialog.locator('.mail-import-modal__dropzone')
  await dropzone.dispatchEvent('dragenter', { dataTransfer: transfer })
  await expect(dropzone).toHaveAttribute('data-dragging', 'true')
  await dropzone.dispatchEvent('drop', { dataTransfer: transfer })
  await expect(dropzone.getByText('outlook.eml', { exact: true })).toBeVisible()

  const submit = dialog.getByRole('button', { name: 'Import', exact: true })
  const status = dialog.locator('.mail-import-modal__status')
  await submit.click()
  await expect(status).toHaveText('Folder Imported: 1 imported, 0 duplicates skipped, 0 failed.')

  await sources.getByRole('button', { name: 'Thunderbird' }).click()
  const chooser = page.waitForEvent('filechooser')
  await dropzone.getByRole('button', { name: /^Select/ }).click()
  await (await chooser).setFiles({
    name: 'thunderbird.mbox',
    mimeType: 'application/mbox',
    buffer: Buffer.from(`From qa@example.test Wed Dec 23 09:00:00 2026\n${message('thunderbird')}`),
  })
  await expect(dropzone.getByText('thunderbird.mbox', { exact: true })).toBeVisible()
  await expect(dropzone.locator('input[type="file"]')).toHaveValue('')
  await expect(status).toBeEmpty()
  await submit.click()
  await expect(status).toHaveText('Folder Imported: 1 imported, 0 duplicates skipped, 0 failed.')
})

// ── WCAG AA in both themes ──

for (const theme of ['light', 'dark']) {
  test(`organizer additions meet WCAG AA in the ${theme} theme`, async ({ page }) => {
    await openInbox(page)
    await useTheme(page, theme)
    await seedLinkedTasks(page)

    await test.step('Calendar quick-add with preview', async () => {
      const quickAdd = await openCalendar(page)
      await quickAdd.fill('Meeting with Maya Fri 14:00 1h')
      await expect(page.locator('.cal-quickadd-preview')).toBeVisible()
      await expectWcagAA(page, '.cal-toolbar-bar')
    })

    await test.step('Tasks focus tabs, quick-add preview and chips', async () => {
      await openTasks(page)
      await page.getByRole('textbox', { name: 'New task', exact: true }).fill('Ship release notes tomorrow 16:00')
      await expect(page.locator('.td-quickadd-preview')).toBeVisible()
      await expect(taskRow(page, 'Water the plants').locator('.td-chip--repeat')).toBeVisible()
      await expectWcagAA(page, '.td-main')
      await page.getByRole('group', { name: 'Filter', exact: true }).getByRole('button', { name: 'Upcoming', exact: true }).click()
      await expectWcagAA(page, '.td-main')
    })

    await test.step('Contacts timeline', async () => {
      await serveTimeline(page, TIMELINE, { delayMs: 0 })
      await openPriya(page)
      const timeline = page.getByRole('region', { name: 'Mails · Agenda', exact: true })
      await expect(timeline.locator('.cs-tl-row')).toHaveCount(4)
      await expectWcagAA(page, '.cs-detail-pane')
    })
  })
}
