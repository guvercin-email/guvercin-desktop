// @vitest-environment jsdom
import { expect, test, vi } from 'vitest'
import PrivacyShieldReportCard from '../components/PrivacyShieldReportCard.jsx'
import { AUDIT_EXPORT_SCHEMA } from '../utils/privacyShieldReport.js'
import { button, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => (vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name])) : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}))

const DAY_MS = 86_400_000
const NOW = Date.UTC(2027, 0, 2, 12, 0, 0)

const sampleEvents = [
  // Within 7d
  {
    type: 'tracker_blocked',
    domain: 'track.alpha.example.test',
    count: 5,
    subject: 'Private Payroll Q4',
    senderEmail: 'finance@corp.example.com',
    timestampMs: NOW - 2 * DAY_MS,
  },
  {
    type: 'tracker_blocked',
    domain: 'pixel.beta.example.test',
    count: 3,
    timestampMs: NOW - 3 * DAY_MS,
  },
  { type: 'remote_image_blocked', count: 4, timestampMs: NOW - DAY_MS },
  { type: 'exif_stripped', count: 2, timestampMs: NOW - DAY_MS },
  { type: 'encrypted_delivery', count: 4, timestampMs: NOW - DAY_MS },
  // Within 30d only
  { type: 'tracker_blocked', domain: 'open.gamma.example.test', count: 7, timestampMs: NOW - 15 * DAY_MS },
  { type: 'impersonation_warning', count: 1, timestampMs: NOW - 12 * DAY_MS },
  { type: 'unencrypted_delivery', count: 1, timestampMs: NOW - 14 * DAY_MS },
  // Within 90d only
  { type: 'tracker_blocked', domain: 'beacon.delta.example.test', count: 2, timestampMs: NOW - 60 * DAY_MS },
  { type: 'tracker_blocked', domain: 'metrics.epsilon.example.test', count: 2, timestampMs: NOW - 65 * DAY_MS },
  { type: 'tracker_blocked', domain: 'tags.zeta.example.test', count: 1, timestampMs: NOW - 70 * DAY_MS },
  { type: 'remote_image_blocked', count: 6, timestampMs: NOW - 50 * DAY_MS },
  { type: 'exif_stripped', count: 3, timestampMs: NOW - 55 * DAY_MS },
]

function metricValues() {
  const map = {}
  for (const tile of document.querySelectorAll('.privacy-shield-card__tile')) {
    const label = tile.querySelector('dt').textContent.trim()
    const value = tile.querySelector('dd').textContent.trim()
    map[label] = value
  }
  return map
}

function domainList() {
  return [...document.querySelectorAll('.privacy-shield-card__domain-name')].map((el) => el.textContent.trim())
}

test('renders accessible empty state with zero-telemetry proof pill and lowercase guvercin copy', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await render(<PrivacyShieldReportCard events={[]} nowMs={NOW} />)

  const section = document.querySelector('section.privacy-shield-card')
  expect(section).not.toBeNull()
  const titleId = section.getAttribute('aria-labelledby')
  const subtitleId = section.getAttribute('aria-describedby')
  expect(document.getElementById(titleId).textContent).toBe('Privacy & tracker shield')
  expect(document.getElementById(subtitleId).textContent).toContain('guvercin')
  expect(section.textContent).not.toMatch(/Guvercin|Güvercin/)

  // Zero-Telemetry Local Proof pill
  const pill = section.querySelector('.privacy-shield-card__proof-pill')
  expect(pill).not.toBeNull()
  expect(pill.textContent).toContain('Zero telemetry · 100% local')

  // Meter & badge
  const meter = section.querySelector('[role="meter"]')
  expect(meter).not.toBeNull()
  expect(meter.getAttribute('aria-valuemin')).toBe('0')
  expect(meter.getAttribute('aria-valuemax')).toBe('100')
  expect(meter.getAttribute('aria-valuenow')).toBe('0')
  expect(section.querySelector('.privacy-shield-card__score-badge').textContent).toBe('No activity yet')

  // All 4 metric tiles zeroed
  expect(metricValues()).toEqual({
    'Trackers Blocked': '0',
    'Remote Images Blocked': '0',
    'EXIF Stripped': '0',
    'Spoof Alerts': '0',
  })

  // Empty domains message
  expect(section.textContent).toContain('No tracker domains blocked in this window.')
  expect(domainList()).toEqual([])

  // Default 30d window active
  expect(button('7d').getAttribute('aria-pressed')).toBe('false')
  expect(button('30d').getAttribute('aria-pressed')).toBe('true')
  expect(button('90d').getAttribute('aria-pressed')).toBe('false')

  expect(fetchSpy).not.toHaveBeenCalled()
})

test('toggles 7d / 30d / 90d windows and updates score, metrics, and top 5 tracker domains', async () => {
  await render(<PrivacyShieldReportCard events={sampleEvents} nowMs={NOW} />)

  // 30d default
  expect(metricValues()).toEqual({
    'Trackers Blocked': '15',
    'Remote Images Blocked': '4',
    'EXIF Stripped': '2',
    'Spoof Alerts': '1',
  })
  expect(domainList()).toEqual([
    'open.gamma.example.test',
    'track.alpha.example.test',
    'pixel.beta.example.test',
  ])
  expect(document.body.textContent).toContain('Encrypted delivery: 80%')
  expect(document.querySelector('[role="meter"]').getAttribute('aria-valuenow')).toBe('91')

  // Switch to 7d
  await click('7d')
  expect(button('7d').getAttribute('aria-pressed')).toBe('true')
  expect(button('30d').getAttribute('aria-pressed')).toBe('false')
  expect(metricValues()).toEqual({
    'Trackers Blocked': '8',
    'Remote Images Blocked': '4',
    'EXIF Stripped': '2',
    'Spoof Alerts': '0',
  })
  expect(domainList()).toEqual([
    'track.alpha.example.test',
    'pixel.beta.example.test',
  ])
  expect(document.body.textContent).toContain('Encrypted delivery: 100%')
  expect(document.querySelector('[role="meter"]').getAttribute('aria-valuenow')).toBe('100')
  expect(document.querySelector('.privacy-shield-card__score-badge').textContent).toBe('Strong shield')

  // Switch to 90d (6 tracker domains in data, capped to top 5)
  await click('90d')
  expect(button('90d').getAttribute('aria-pressed')).toBe('true')
  expect(metricValues()).toEqual({
    'Trackers Blocked': '20',
    'Remote Images Blocked': '10',
    'EXIF Stripped': '5',
    'Spoof Alerts': '1',
  })
  expect(domainList()).toEqual([
    'open.gamma.example.test',
    'track.alpha.example.test',
    'pixel.beta.example.test',
    'beacon.delta.example.test',
    'metrics.epsilon.example.test',
  ])
  expect(domainList()).toHaveLength(5)
})

test('copies privacy-safe audit summary to clipboard and handles failures cleanly', async () => {
  const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'))
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const onCopyAudit = vi.fn()

  await render(
    <PrivacyShieldReportCard
      events={sampleEvents}
      initialWindowDays={7}
      nowMs={NOW}
      onCopyAudit={onCopyAudit}
    />,
  )

  await click('Copy Audit Summary')
  expect(writeText).toHaveBeenCalledTimes(1)
  const copiedText = writeText.mock.calls[0][0]
  const parsed = JSON.parse(copiedText)
  expect(parsed.schema).toBe(AUDIT_EXPORT_SCHEMA)
  expect(parsed.app).toBe('guvercin')
  expect(parsed.localOnly).toBe(true)
  expect(parsed.telemetrySent).toBe(false)
  expect(parsed.windowDays).toBe(7)
  expect(parsed.metrics.trackersBlocked).toBe(8)
  expect(copiedText).not.toContain('Private Payroll Q4')
  expect(copiedText).not.toContain('finance@corp.example.com')
  expect(copiedText).not.toContain('@')

  expect(onCopyAudit).toHaveBeenCalledOnce()
  expect(document.querySelector('[role="status"]').textContent).toBe('Audit summary copied to clipboard.')

  // Switching window clears prior status
  await click('30d')
  expect(document.querySelector('[role="status"]').textContent).toBe('')

  // Clipboard rejection shows accessible error status
  await click('Copy Audit Summary')
  expect(document.querySelector('[role="status"]').textContent).toBe('Could not copy audit summary.')
})

test('isolates RTL domain codes and keeps hostile event strings inert', async () => {
  const hostileEvents = [
    {
      type: 'tracker_blocked',
      domain: '<img src=x onerror=alert(1)>.example.test',
      timestampMs: NOW - DAY_MS,
    },
    {
      type: 'tracker_blocked',
      domain: 'victim@private.example.com',
      timestampMs: NOW - DAY_MS,
    },
    {
      type: 'tracker_blocked',
      domain: 'safe.tracker.example.test',
      timestampMs: NOW - DAY_MS,
    },
  ]

  await render(
    <div dir="rtl">
      <PrivacyShieldReportCard events={hostileEvents} nowMs={NOW} />
    </div>,
  )

  expect(document.querySelector('img, script')).toBeNull()
  expect(document.body.textContent).not.toContain('victim@private.example.com')
  expect(domainList()).toEqual(['safe.tracker.example.test'])
  expect(document.querySelector('.privacy-shield-card__domain-name').getAttribute('dir')).toBe('ltr')
})
