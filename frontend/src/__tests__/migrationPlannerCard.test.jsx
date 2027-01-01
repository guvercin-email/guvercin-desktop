// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import MigrationPlannerCard from '../components/MigrationPlannerCard.jsx'
import { OVERSIZED_MBOX_BYTES } from '../utils/migrationPlanner.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars?.[name] ?? '')),
    i18n: { language: 'en' },
  }),
}))

const GiB = 1024 ** 3
const MiB = 1024 ** 2

const pills = () => [...document.querySelectorAll('.migration-planner__pill')]
const tableRows = () => [...document.querySelectorAll('tbody tr')].map((row) =>
  [...row.querySelectorAll('td')].map((cell) => cell.textContent.trim()),
)
const checkboxes = () => [...document.querySelectorAll('input[type="checkbox"]')]

test('renders accessible region, 5 provider pills, folder preview table, headroom badge, and 5-step checklist', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)

  await render(<MigrationPlannerCard />)

  const section = document.querySelector('section.migration-planner')
  expect(section).not.toBeNull()
  const heading = document.getElementById(section.getAttribute('aria-labelledby'))
  expect(heading.textContent).toBe('Local email migration planner')
  expect(section.textContent).toContain('100% local')
  expect(section.textContent).toContain('guvercin')
  expect(section.textContent).not.toMatch(/\bGuvercin\b|Güvercin/)

  expect(pills().map((node) => node.textContent.trim())).toEqual([
    'Gmail Takeout',
    'Thunderbird',
    'Apple Mail',
    'Outlook',
    'MBOX/EML',
  ])
  expect(pills()[0].getAttribute('aria-pressed')).toBe('true')
  expect(pills().slice(1).every((node) => node.getAttribute('aria-pressed') === 'false')).toBe(true)

  const rows = tableRows()
  expect(rows).toContainEqual(['[Gmail]/All Mail', 'Archive', 'Canonical'])
  expect(rows).toContainEqual(['[Gmail]/Sent Mail', 'Sent', 'Canonical'])
  expect(rows).toContainEqual(['Projects/Clients', 'Projects/Clients', 'Custom label'])

  const headroomBadge = document.querySelector('[data-headroom-status]')
  expect(headroomBadge.getAttribute('data-headroom-status')).toBe('unknown')
  expect(headroomBadge.textContent).toContain('2.2x')

  expect(checkboxes()).toHaveLength(5)
  expect(section.textContent).toContain('0 of 5 complete')
  expect(section.textContent).toContain('Keep original archive 7 days')
  expect(fetch).not.toHaveBeenCalled()
})

test('switching source selector pills updates folder mapping preview, checklist guidance, and notifies caller', async () => {
  const onSourceChange = vi.fn()
  await render(<MigrationPlannerCard onSourceChange={onSourceChange} />)

  await click('Outlook')
  expect(onSourceChange).toHaveBeenCalledWith('outlook_eml_bundle')
  expect(button('Outlook').getAttribute('aria-pressed')).toBe('true')
  expect(button('Gmail Takeout').getAttribute('aria-pressed')).toBe('false')

  const outlookRows = tableRows()
  expect(outlookRows).toContainEqual(['Sent Items', 'Sent', 'Canonical'])
  expect(outlookRows).toContainEqual(['Deleted Items', 'Trash', 'Canonical'])
  expect(outlookRows).toContainEqual(['Junk E-mail', 'Spam', 'Canonical'])
  expect(outlookRows).toContainEqual(['Contracts/2026', 'Contracts/2026', 'Custom label'])
  expect(document.body.textContent).toContain('.pst/.ost')

  await click('Thunderbird')
  expect(onSourceChange).toHaveBeenCalledWith('thunderbird_profile')
  expect(tableRows()).toContainEqual(['Work.sbd/Invoices', 'Work/Invoices', 'Custom label'])
  expect(document.body.textContent).toContain('Close Thunderbird')

  await click('Apple Mail')
  expect(tableRows()).toContainEqual(['Sent Messages.mbox', 'Sent', 'Canonical'])
  expect(tableRows()).toContainEqual(['Deleted Messages.mbox', 'Trash', 'Canonical'])
})

test('auto-detects provider from local files, verifies disk headroom badge, and surfaces oversized/PST warnings', async () => {
  const onStartLocalImport = vi.fn()
  const okFiles = [
    { name: 'Thunderbird/Profiles/p.default/ImapMail/INBOX.msf', size: 64 * 1024 },
    { name: 'Thunderbird/Profiles/p.default/ImapMail/INBOX', size: 500 * MiB },
  ]

  await render(
    <MigrationPlannerCard
      files={okFiles}
      availableDiskBytes={3 * GiB}
      onStartLocalImport={onStartLocalImport}
    />,
  )

  expect(button('Thunderbird').getAttribute('aria-pressed')).toBe('true')
  const okBadge = document.querySelector('[data-headroom-status]')
  expect(okBadge.getAttribute('data-headroom-status')).toBe('ok')
  expect(okBadge.textContent).toContain('Disk headroom OK')

  const startBtn = button('Start local import into guvercin')
  expect(startBtn.disabled).toBe(false)
  await click('Start local import into guvercin')
  expect(onStartLocalImport).toHaveBeenCalledTimes(1)
  expect(onStartLocalImport.mock.calls[0][0].sourceType).toBe('thunderbird_profile')

  // Now render with oversized MBOX (>4 GiB), proprietary .pst, and insufficient disk space
  const riskyFiles = [
    { name: 'Takeout/Mail/All Mail.mbox', size: OVERSIZED_MBOX_BYTES + MiB },
    { name: 'Outlook/legacy.pst', size: 100 * MiB },
  ]

  await render(
    <MigrationPlannerCard
      files={riskyFiles}
      availableDiskBytes={2 * GiB}
      onStartLocalImport={onStartLocalImport}
    />,
  )

  const lowBadge = document.querySelector('[data-headroom-status]')
  expect(lowBadge.getAttribute('data-headroom-status')).toBe('insufficient')
  expect(lowBadge.textContent).toContain('Insufficient disk headroom')

  const alerts = [...document.querySelectorAll('.migration-planner__warning')]
  expect(alerts.length).toBeGreaterThanOrEqual(3)
  expect(document.body.textContent).toContain('exceeds 4 GiB')
  expect(document.body.textContent).toContain('proprietary format (.pst)')
  expect(button('Start local import into guvercin').disabled).toBe(true)
})

test('interactive checklist toggles completion count and fires onChecklistChange', async () => {
  const onChecklistChange = vi.fn()
  await render(<MigrationPlannerCard onChecklistChange={onChecklistChange} />)

  const boxes = checkboxes()
  expect(boxes.every((box) => box.checked === false)).toBe(true)

  await act(async () => {
    boxes[0].click()
  })
  expect(boxes[0].checked).toBe(true)
  expect(document.body.textContent).toContain('1 of 5 complete')
  expect(onChecklistChange).toHaveBeenLastCalledWith(['export_locally'])

  await act(async () => {
    boxes[4].click()
  })
  expect(document.body.textContent).toContain('2 of 5 complete')
  expect(onChecklistChange).toHaveBeenLastCalledWith(['export_locally', 'keep_archive_7_days'])

  await act(async () => {
    boxes[0].click()
  })
  expect(boxes[0].checked).toBe(false)
  expect(document.body.textContent).toContain('1 of 5 complete')
  expect(onChecklistChange).toHaveBeenLastCalledWith(['keep_archive_7_days'])
})

test('supports RTL direction with bdi isolation and uses zero hardcoded colors in CSS', async () => {
  await render(
    <div dir="rtl">
      <MigrationPlannerCard
        sourceFolders={['[Gmail]/All Mail', 'فواتير/2026']}
        files={[{ name: 'Takeout/Mail/أرشيف.mbox', size: 2 * MiB }]}
      />
    </div>,
  )

  const bdiTexts = [...document.querySelectorAll('bdi')].map((el) => el.textContent)
  expect(bdiTexts).toContain('[Gmail]/All Mail')
  expect(bdiTexts).toContain('فواتير/2026')
  expect(document.querySelector('img, iframe, script')).toBeNull()

  const cssSource = readFileSync(
    path.resolve(process.cwd(), 'src/components/MigrationPlannerCard.css'),
    'utf8',
  )
  expect(cssSource).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  expect(cssSource).not.toMatch(/\brgba?\s*\(/i)
  expect(cssSource).not.toMatch(/\bhsla?\s*\(/i)
})
