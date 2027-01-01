// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import PgpKeyHealthCard from '../components/PgpKeyHealthCard.jsx'
import { render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => (vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name])) : key),
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}))

const NOW = Date.parse('2026-06-15T12:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000

const SAMPLE_KEYS = [
  {
    fingerprint: '51e84fbfbcd4af80090386d52ad72cca2c39f415',
    display_name: 'Ada Lovelace',
    email: 'ada@example.test',
    algorithm: 'Ed25519',
    self_sig_hash: 'SHA-256',
    expires_at: new Date(NOW + 240 * DAY_MS).toISOString(),
    capabilities: ['Certify', 'Sign', 'Encrypt'],
  },
  {
    fingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    display_name: 'Grace Hopper',
    email: 'grace@example.test',
    algorithm: 'RSA 4096',
    self_sig_hash: 'SHA-256',
    expires_at: new Date(NOW + 10 * DAY_MS).toISOString(),
    capabilities: ['C', 'S', 'E', 'A'],
  },
  {
    fingerprint: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    display_name: 'Legacy Contact',
    email: 'legacy@example.test',
    algorithm: 'RSA 1024',
    self_sig_hash: 'SHA-1',
    expires_at: new Date(NOW - 5 * DAY_MS).toISOString(),
    capabilities: ['S'],
  },
  {
    fingerprint: 'cccccccccccccccccccccccccccccccccccccccc',
    display_name: 'Compromised Key',
    email: 'revoked@example.test',
    algorithm: 'Ed25519',
    expires_at: new Date(NOW + 120 * DAY_MS).toISOString(),
    is_revoked: true,
    capabilities: ['Certify', 'Sign'],
  },
]

function filterButton(label) {
  const buttons = [...document.querySelectorAll('.pgp-health__filter-pill')]
  const match = buttons.find((btn) => btn.textContent.includes(label))
  if (!match) throw new Error(`Missing filter pill: ${label}`)
  return match
}

test('renders empty keyring state with lowercase guvercin copy and zero network requests', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await render(<PgpKeyHealthCard keys={[]} nowMs={NOW} />)

  const section = document.querySelector('section.pgp-health')
  expect(section).not.toBeNull()
  expect(section.textContent).toContain('OpenPGP Key Health')
  expect(section.textContent).toContain('100% local')
  expect(section.textContent).toContain('guvercin')
  expect(section.textContent).not.toMatch(/Guvercin|Güvercin/)
  expect(section.textContent).toContain('No OpenPGP keys in your local guvercin keyring yet.')
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('renders keyring health summary strip, prioritized rows, algorithm & capability badges, and formatted fingerprints', async () => {
  await render(<PgpKeyHealthCard keys={SAMPLE_KEYS} nowMs={NOW} />)

  const stats = [...document.querySelectorAll('.pgp-health__stat')].map((el) => [
    el.querySelector('dt').textContent,
    el.querySelector('dd').textContent,
  ])
  expect(stats).toEqual([
    ['Total keys', '4'],
    ['Strong', '1'],
    ['Needs attention', '1'],
    ['Critical', '2'],
    ['Expiring soon', '1'],
    ['Revoked', '1'],
  ])

  const items = [...document.querySelectorAll('.pgp-health__item')]
  expect(items).toHaveLength(4)

  // Critical keys come first, followed by attention, followed by strong
  expect(items.map((el) => el.dataset.grade)).toEqual(['critical', 'critical', 'attention', 'strong'])

  const strongRow = items[3]
  expect(strongRow.textContent).toContain('Ada Lovelace')
  expect(strongRow.textContent).toContain('Ed25519')
  expect(strongRow.textContent).toContain('Certify')
  expect(strongRow.textContent).toContain('Sign')
  expect(strongRow.textContent).toContain('Encrypt')
  expect(strongRow.querySelector('.pgp-health__fingerprint').textContent).toContain(
    '51E8 4FBF BCD4 AF80 0903  86D5 2AD7 2CCA 2C39 F415',
  )

  const weakRow = items.find((el) => el.textContent.includes('Legacy Contact'))
  expect(weakRow.textContent).toContain('RSA 1024 (Weak)')
  expect(weakRow.textContent).toContain('SHA-1 self-signature')
})

test('filter pills narrow the visible keyring rows and show an empty-filter reset when none match', async () => {
  await render(<PgpKeyHealthCard keys={SAMPLE_KEYS} nowMs={NOW} />)

  expect(document.querySelectorAll('.pgp-health__item')).toHaveLength(4)

  await act(async () => {
    filterButton('Needs Attention').click()
  })
  expect(filterButton('Needs Attention').getAttribute('aria-pressed')).toBe('true')
  expect(document.querySelectorAll('.pgp-health__item')).toHaveLength(3)

  await act(async () => {
    filterButton('Expiring').click()
  })
  const expiringRows = [...document.querySelectorAll('.pgp-health__item')]
  expect(expiringRows).toHaveLength(2)
  expect(expiringRows.map((el) => el.querySelector('.pgp-health__name').textContent)).toEqual([
    'Legacy Contact',
    'Grace Hopper',
  ])

  await act(async () => {
    filterButton('Revoked').click()
  })
  expect(document.querySelectorAll('.pgp-health__item')).toHaveLength(1)
  expect(document.querySelector('.pgp-health__name').textContent).toBe('Compromised Key')

  // Re-render with only a strong key so Revoked filter yields empty-filter state
  await render(<PgpKeyHealthCard keys={[SAMPLE_KEYS[0]]} nowMs={NOW} />)
  expect(document.body.textContent).toContain('No keys match this filter.')

  const resetBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Show all keys')
  await act(async () => {
    resetBtn.click()
  })
  expect(document.querySelectorAll('.pgp-health__item')).toHaveLength(1)
})

test('copy button copies formatted fingerprint to clipboard, updates status, and triggers callback', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
  const onCopyFingerprint = vi.fn()

  await render(
    <PgpKeyHealthCard
      keys={[SAMPLE_KEYS[0]]}
      nowMs={NOW}
      onCopyFingerprint={onCopyFingerprint}
    />,
  )

  const copyBtn = document.querySelector('.pgp-health__copy-btn')
  expect(copyBtn.textContent).toBe('Copy')

  await act(async () => {
    copyBtn.click()
  })

  const expectedFpr = '51E8 4FBF BCD4 AF80 0903  86D5 2AD7 2CCA 2C39 F415'
  expect(writeText).toHaveBeenCalledWith(expectedFpr)
  expect(onCopyFingerprint).toHaveBeenCalledWith(expectedFpr, SAMPLE_KEYS[0])
  expect(copyBtn.textContent).toBe('Copied')
  expect(document.querySelector('[role="status"]').textContent).toContain('Ada Lovelace')
})

test('expandable rotation checklist toggles cleanly and tracks local step checkboxes', async () => {
  await render(<PgpKeyHealthCard keys={[SAMPLE_KEYS[1]]} nowMs={NOW} />)

  const toggleBtn = document.querySelector('.pgp-health__toggle-btn')
  expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('.pgp-health__checklist')).toBeNull()

  await act(async () => {
    toggleBtn.click()
  })
  expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
  const panel = document.querySelector('.pgp-health__checklist')
  expect(panel).not.toBeNull()
  expect(panel.textContent).toContain('Extend key expiry or generate a new Ed25519 subkey')
  expect(panel.textContent).toContain('WKD')
  expect(panel.textContent).toContain('Revoke the old subkey or key if compromised')
  expect(panel.textContent).toContain('guvercin')

  const checkboxes = [...panel.querySelectorAll('input[type="checkbox"]')]
  expect(checkboxes.length).toBeGreaterThanOrEqual(5)
  expect(checkboxes[0].checked).toBe(false)

  await act(async () => {
    checkboxes[0].click()
  })
  expect(checkboxes[0].checked).toBe(true)

  await act(async () => {
    toggleBtn.click()
  })
  expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('.pgp-health__checklist')).toBeNull()
})

test('PgpKeyHealthCard.css uses only theme custom properties with zero hardcoded hex or rgb colors', () => {
  const cssPath = path.resolve(process.cwd(), 'src/components/PgpKeyHealthCard.css')
  const css = readFileSync(cssPath, 'utf8')
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  expect(css).not.toMatch(/\brgba?\s*\(/i)
  expect(css).not.toMatch(/\bhsla?\s*\(/i)
})
