// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import BackupRecoveryCard from '../components/BackupRecoveryCard.jsx'
import {
  MAX_MANIFEST_BYTES,
  deriveManifestFingerprint,
  formatRecoveryFingerprint,
  parseBackupManifest,
} from '../utils/backupIntegrity.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars = {}) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? '')),
    i18n: { language: 'en' },
  }),
}))

const HEX_A = 'a1b2c3d4'.repeat(8)
const HEX_B = '11223344'.repeat(8)
const HEX_C = 'ffeeddcc'.repeat(8)

function makeManifest(overrides = {}) {
  return {
    schemaVersion: 2,
    createdAt: '2026-04-15T10:30:00Z',
    appVersion: '0.10.0',
    encrypted: true,
    cipher: 'AES-256-GCM',
    sections: {
      mail: { included: true, count: 420, bytes: 5_242_880 },
      calendar: { included: true, count: 14, bytes: 16_384 },
      contacts: { included: true, count: 90, bytes: 32_768 },
      tasks: { included: true, count: 12, bytes: 4_096 },
      notes: { included: true, count: 8, bytes: 2_048 },
      smartViews: { included: true, count: 4, bytes: 1_024 },
      coldVault: { included: false, count: 0, bytes: 0 },
      themeStudio: { included: true, count: 2, bytes: 2_048 },
    },
    fileChecksums: {
      'mail/messages.db.enc': HEX_A,
      'organizer/calendar.json.enc': HEX_B,
    },
    ...overrides,
  }
}

const textarea = () => document.querySelector('textarea')
const dropzone = () => document.querySelector('.backup-recovery-card__dropzone')
const fingerprintEl = () => document.querySelector('.backup-recovery-card__fingerprint')
const compatibilityBadge = () => document.querySelector('[data-status]')

test('renders accessible empty state with lowercase guvercin copy and zero network access', async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)

  await render(<BackupRecoveryCard />)

  const section = document.querySelector('section.backup-recovery-card')
  expect(section).not.toBeNull()
  const titleId = section.getAttribute('aria-labelledby')
  expect(document.getElementById(titleId).textContent).toBe('Backup integrity & recovery kit')
  expect(section.textContent).toContain('guvercin')
  expect(section.textContent).not.toMatch(/Guvercin|Güvercin/)
  expect(compatibilityBadge()).toBeNull()
  expect(fingerprintEl()).toBeNull()
  expect(fetchSpy).not.toHaveBeenCalled()
})

test('displays compatible badge, full section inventory, checksum verification, and copyable fingerprint for manifest prop', async () => {
  const manifest = makeManifest()
  const writeText = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'))
  vi.stubGlobal('navigator', { clipboard: { writeText } })

  await render(
    <BackupRecoveryCard
      manifest={manifest}
      actualChecksums={{
        'mail/messages.db.enc': HEX_A.toUpperCase(),
        'organizer/calendar.json.enc': HEX_B,
      }}
    />,
  )

  expect(compatibilityBadge().getAttribute('data-status')).toBe('compatible')
  expect(compatibilityBadge().textContent).toBe('Compatible')
  expect(document.body.textContent).toContain('Encrypted (AES-256-GCM)')
  expect(document.body.textContent).toContain('7 of 8 sections included')
  for (const label of ['Mail', 'Calendar', 'Contacts', 'Tasks', 'Notes', 'Smart Views', 'Cold Vault', 'Theme Studio']) {
    expect(document.body.textContent).toContain(label)
  }

  const checksumBadge = document.querySelector('[data-checksum-status]')
  expect(checksumBadge.getAttribute('data-checksum-status')).toBe('verified')
  expect(checksumBadge.textContent).toBe('All checksums verified')

  const parsed = parseBackupManifest(manifest).manifest
  const expectedFingerprint = formatRecoveryFingerprint(deriveManifestFingerprint(parsed))
  expect(fingerprintEl().getAttribute('dir')).toBe('ltr')
  expect(fingerprintEl().textContent).toBe(expectedFingerprint)

  await click('Copy fingerprint')
  expect(writeText).toHaveBeenCalledWith(expectedFingerprint)
  expect(document.querySelector('.backup-recovery-card__live').textContent).toBe('Recovery fingerprint copied')

  await click('Copy fingerprint')
  expect(document.querySelector('.backup-recovery-card__live').textContent).toBe('Could not copy fingerprint to clipboard')
})

test('classifies v0.9.x backups as needs_migration and v0.11.0 backups as newer_unsupported with warnings and downgrade notes', async () => {
  const v09Manifest = makeManifest({
    schemaVersion: 1,
    appVersion: '0.9.1',
    sections: { mail: 100, calendar: 5, contacts: 10, tasks: 3, notes: 2 },
  })
  await render(<BackupRecoveryCard manifest={v09Manifest} />)

  expect(compatibilityBadge().getAttribute('data-status')).toBe('needs_migration')
  expect(compatibilityBadge().textContent).toBe('Needs migration')
  expect(document.body.textContent).toContain('Compatibility warnings')
  expect(document.body.textContent).toContain('Downgrade notes')
  expect(document.body.textContent).toContain('5 of 8 sections included')

  const v011Manifest = makeManifest({ appVersion: '0.11.0' })
  await render(<BackupRecoveryCard manifest={v011Manifest} />)

  expect(compatibilityBadge().getAttribute('data-status')).toBe('newer_unsupported')
  expect(compatibilityBadge().textContent).toBe('Newer version (unsupported)')
  expect(document.body.textContent).toContain('Update guvercin to 0.11.0 or newer')
})

test('reports missing, mismatched, and extra files in checksum verification summary', async () => {
  await render(
    <BackupRecoveryCard
      manifest={makeManifest()}
      actualChecksums={{
        'mail/messages.db.enc': HEX_C,
        'rogue/extra.bin': HEX_A,
      }}
    />,
  )

  const checksumBadge = document.querySelector('[data-checksum-status]')
  expect(checksumBadge.getAttribute('data-checksum-status')).toBe('failed')
  expect(checksumBadge.textContent).toBe('Integrity issues found')
  expect(document.body.textContent).toContain('Missing files')
  expect(document.body.textContent).toContain('organizer/calendar.json.enc')
  expect(document.body.textContent).toContain('Mismatched files')
  expect(document.body.textContent).toContain('mail/messages.db.enc')
  expect(document.body.textContent).toContain('Unexpected extra files')
  expect(document.body.textContent).toContain('rogue/extra.bin')
})

test('supports pasting, dropping a manifest JSON file, clearing, and rejecting oversized or invalid manifests', async () => {
  const onManifestChange = vi.fn()
  await render(<BackupRecoveryCard onManifestChange={onManifestChange} />)

  // Paste invalid JSON
  await act(async () => {
    changeValue(textarea(), '{invalid')
  })
  expect(document.querySelector('[role="alert"]').textContent).toContain('Manifest validation failed')

  // Drop valid JSON file
  const jsonText = JSON.stringify(makeManifest({ passphrase: 'never-render-this-secret' }))
  const validFile = { size: jsonText.length, text: async () => jsonText }
  const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(dropEvent, 'dataTransfer', { value: { files: [validFile] } })
  await act(async () => {
    dropzone().dispatchEvent(dropEvent)
  })
  expect(dropEvent.defaultPrevented).toBe(true)
  expect(compatibilityBadge().getAttribute('data-status')).toBe('compatible')
  // Secret field warning is shown and the secret value itself is never displayed in results
  expect(document.body.textContent).toContain('Sensitive key fields were ignored')
  expect(fingerprintEl().textContent).not.toContain('never-render-this-secret')
  expect(onManifestChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      ok: true,
      fingerprint: expect.stringMatching(/^([0-9A-F]{4}-){15}[0-9A-F]{4}$/),
    }),
  )

  // Drop oversized file
  const hugeFile = { size: MAX_MANIFEST_BYTES + 1, text: async () => '{}' }
  const hugeDrop = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(hugeDrop, 'dataTransfer', { value: { files: [hugeFile] } })
  await act(async () => {
    dropzone().dispatchEvent(hugeDrop)
  })
  expect(document.querySelector('[role="alert"]').textContent).toContain('2 MiB')

  // Clear resets the card
  await click('Clear')
  expect(textarea().value).toBe('')
  expect(compatibilityBadge()).toBeNull()
})

test('formats explicit recoveryFingerprint prop (hex or bytes) and rejects raw key material safely', async () => {
  const bytes = new Uint8Array(32).fill(0xab)
  await render(<BackupRecoveryCard manifest={makeManifest()} recoveryFingerprint={bytes} />)
  expect(fingerprintEl().textContent).toBe(Array(16).fill('ABAB').join('-'))
  expect(button('Copy fingerprint')).not.toBeNull()

  await render(<BackupRecoveryCard recoveryFingerprint="raw-passphrase-not-sha256" />)
  expect(fingerprintEl()).toBeNull()
  expect(document.querySelector('[role="alert"]').textContent).toContain('Raw key material is not accepted')
  expect(document.body.textContent).not.toContain('raw-passphrase-not-sha256')
})
