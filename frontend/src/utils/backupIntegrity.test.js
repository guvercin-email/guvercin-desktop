import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  BACKUP_SECTIONS,
  MAX_MANIFEST_BYTES,
  checkBackupCompatibility,
  constantTimeEqual,
  deriveManifestFingerprint,
  formatRecoveryFingerprint,
  parseBackupManifest,
  verifyManifestChecksums,
} from './backupIntegrity.js'

const HEX_A = 'a'.repeat(64)
const HEX_B = '0123456789abcdef'.repeat(4)
const HEX_C = 'fedcba9876543210'.repeat(4)

function makeValidManifest(overrides = {}) {
  return {
    schemaVersion: 2,
    createdAt: '2026-04-15T10:30:00Z',
    appVersion: '0.10.0',
    encrypted: true,
    cipher: 'AES-256-GCM',
    sections: {
      mail: { included: true, count: 1420, bytes: 15_728_640 },
      calendar: { included: true, count: 48, bytes: 24_576 },
      contacts: { included: true, count: 215, bytes: 65_536 },
      tasks: { included: true, count: 34, bytes: 8_192 },
      notes: { included: true, count: 19, bytes: 12_288 },
      smartViews: { included: true, count: 6, bytes: 2_048 },
      coldVault: { included: false, count: 0, bytes: 0 },
      themeStudio: { included: true, count: 3, bytes: 4_096 },
    },
    fileChecksums: {
      'mail/messages.db.enc': HEX_A.toUpperCase(),
      'organizer/calendar.json.enc': HEX_B,
      'settings/themeStudio.json.enc': HEX_C,
    },
    ...overrides,
  }
}

test('parseBackupManifest parses valid JSON string and normalizes fields deterministically', () => {
  const input = JSON.stringify(makeValidManifest())
  const result = parseBackupManifest(input)

  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.strippedSecretFields, [])
  assert.equal(result.manifest.schemaVersion, 2)
  assert.equal(result.manifest.appVersion, '0.10.0')
  assert.equal(result.manifest.encrypted, true)
  assert.equal(result.manifest.cipher, 'AES-256-GCM')
  assert.deepEqual(Object.keys(result.manifest.sections), [...BACKUP_SECTIONS])
  assert.equal(result.manifest.sections.mail.count, 1420)
  assert.equal(result.manifest.sections.coldVault.included, false)
  // Uppercase checksums are normalized to lowercase and keys sorted.
  assert.equal(result.manifest.fileChecksums['mail/messages.db.enc'], HEX_A)
  assert.deepEqual(Object.keys(result.manifest.fileChecksums), [
    'mail/messages.db.enc',
    'organizer/calendar.json.enc',
    'settings/themeStudio.json.enc',
  ])
})

test('parseBackupManifest supports boolean/count section forms and older manifests omitting v0.10.0 sections', () => {
  const legacy = makeValidManifest({
    schemaVersion: 1,
    appVersion: '0.9.1',
    sections: {
      mail: 500,
      calendar: true,
      contacts: false,
      tasks: { itemCount: 12, sizeBytes: 4096 },
      notes: { enabled: true, count: 4 },
    },
  })

  const result = parseBackupManifest(legacy)
  assert.equal(result.ok, true)
  assert.deepEqual(result.manifest.sections.mail, { included: true, count: 500, bytes: null })
  assert.deepEqual(result.manifest.sections.calendar, { included: true, count: null, bytes: null })
  assert.deepEqual(result.manifest.sections.contacts, { included: false, count: null, bytes: null })
  assert.deepEqual(result.manifest.sections.tasks, { included: true, count: 12, bytes: 4096 })
  assert.deepEqual(result.manifest.sections.notes, { included: true, count: 4, bytes: null })
  assert.deepEqual(result.manifest.sections.smartViews, { included: false, count: 0, bytes: null })
  assert.deepEqual(result.manifest.sections.coldVault, { included: false, count: 0, bytes: null })
  assert.deepEqual(result.manifest.sections.themeStudio, { included: false, count: 0, bytes: null })
})

test('parseBackupManifest strips secret key fields and never exposes them on normalized manifest', () => {
  const raw = makeValidManifest({
    passphrase: 'correct-horse-battery-staple',
    rawKey: 'super-secret-raw-key-material',
    privateKey: '-----BEGIN PRIVATE KEY-----',
    recoveryFingerprint: HEX_B.toUpperCase(),
  })

  const result = parseBackupManifest(raw)
  assert.equal(result.ok, true)
  assert.deepEqual(result.strippedSecretFields, ['passphrase', 'privateKey', 'rawKey'])
  assert.equal('passphrase' in result.manifest, false)
  assert.equal('rawKey' in result.manifest, false)
  assert.equal('privateKey' in result.manifest, false)
  assert.equal(result.manifest.recoveryFingerprint, HEX_B)
})

test('parseBackupManifest rejects malformed inputs, bad dates, missing ciphers, traversal paths and bad checksums', () => {
  assert.equal(parseBackupManifest('').ok, false)
  assert.equal(parseBackupManifest('not-json{').ok, false)
  assert.equal(parseBackupManifest('[]').ok, false)
  assert.equal(parseBackupManifest(null).ok, false)
  assert.equal(parseBackupManifest(' '.repeat(MAX_MANIFEST_BYTES + 10) + '{}').ok, false)

  const badManifest = parseBackupManifest({
    schemaVersion: 0,
    createdAt: '2025-02-29T00:00:00Z',
    appVersion: 'v0.10',
    encrypted: true,
    cipher: '   ',
    sections: { mail: -1, calendar: 'bad' },
    fileChecksums: {
      '../escape.db': HEX_A,
      '/abs/path.db': HEX_A,
      'good/path.db': 'not-a-sha256',
    },
    recoveryFingerprint: 'short-hex',
  })

  assert.equal(badManifest.ok, false)
  assert.equal(badManifest.manifest, null)
  assert.ok(badManifest.errors.some((e) => e.includes('schemaVersion')))
  assert.ok(badManifest.errors.some((e) => e.includes('createdAt')))
  assert.ok(badManifest.errors.some((e) => e.includes('appVersion')))
  assert.ok(badManifest.errors.some((e) => e.includes('cipher')))
  assert.ok(badManifest.errors.some((e) => e.includes('../escape.db')))
  assert.ok(badManifest.errors.some((e) => e.includes('/abs/path.db')))
  assert.ok(badManifest.errors.some((e) => e.includes('good/path.db')))
  assert.ok(badManifest.errors.some((e) => e.includes('recoveryFingerprint')))
})

test('parseBackupManifest accepts unencrypted manifests with null or none cipher', () => {
  const res1 = parseBackupManifest(makeValidManifest({ encrypted: false, cipher: null }))
  assert.equal(res1.ok, true)
  assert.equal(res1.manifest.cipher, null)

  const res2 = parseBackupManifest(makeValidManifest({ encrypted: false, cipher: 'none' }))
  assert.equal(res2.ok, true)
  assert.equal(res2.manifest.cipher, null)
})

test('checkBackupCompatibility classifies compatible, needs_migration, and newer_unsupported accurately', () => {
  const current = parseBackupManifest(makeValidManifest({ appVersion: '0.10.0' })).manifest
  const compat = checkBackupCompatibility(current)
  assert.equal(compat.status, 'compatible')
  assert.equal(compat.canRestore, true)
  assert.equal(compat.requiresMigration, false)
  assert.equal(compat.currentVersion, '0.10.0')
  assert.equal(compat.warnings.length, 0)
  assert.ok(compat.downgradeNotes.length > 0)
  assert.match(compat.downgradeNotes[0].message, /guvercin 0\.9\.x/)

  const older = parseBackupManifest(
    makeValidManifest({
      schemaVersion: 1,
      appVersion: '0.9.1',
      sections: { mail: 100, calendar: 5, contacts: 10, tasks: 2, notes: 1 },
    }),
  ).manifest
  const migration = checkBackupCompatibility(older, '0.10.0')
  assert.equal(migration.status, 'needs_migration')
  assert.equal(migration.canRestore, true)
  assert.equal(migration.requiresMigration, true)
  assert.ok(migration.warnings.some((w) => w.code === 'migration_required'))
  assert.ok(migration.warnings.some((w) => w.code === 'missing_v010_sections'))
  assert.ok(migration.downgradeNotes.some((n) => n.code === 'migration_one_way'))

  const newerApp = parseBackupManifest(makeValidManifest({ appVersion: '0.11.0' })).manifest
  const newerResult = checkBackupCompatibility(newerApp, '0.10.0')
  assert.equal(newerResult.status, 'newer_unsupported')
  assert.equal(newerResult.canRestore, false)
  assert.equal(newerResult.requiresMigration, false)
  assert.ok(newerResult.warnings.some((w) => w.code === 'newer_app_version'))
  assert.ok(newerResult.downgradeNotes.some((n) => n.code === 'no_downgrade_from_newer'))

  const newerPatch = parseBackupManifest(makeValidManifest({ appVersion: '0.10.1' })).manifest
  assert.equal(checkBackupCompatibility(newerPatch, '0.10.0').status, 'newer_unsupported')

  const newerSchema = parseBackupManifest(makeValidManifest({ appVersion: '0.10.0', schemaVersion: 3 })).manifest
  const schemaRes = checkBackupCompatibility(newerSchema, '0.10.0')
  assert.equal(schemaRes.status, 'newer_unsupported')
  assert.ok(schemaRes.warnings.some((w) => w.code === 'unsupported_schema_version'))
})

test('checkBackupCompatibility reports warnings for unencrypted backups, unknown sections, and empty checksums', () => {
  const manifest = parseBackupManifest(
    makeValidManifest({
      encrypted: false,
      cipher: null,
      sections: { mail: true, futureModule: true },
      fileChecksums: {},
    }),
  ).manifest

  const result = checkBackupCompatibility(manifest)
  const codes = result.warnings.map((w) => w.code)
  assert.ok(codes.includes('unencrypted_backup'))
  assert.ok(codes.includes('unknown_sections'))
  assert.ok(codes.includes('no_file_checksums'))
})

test('constantTimeEqual compares strings without short-circuiting and rejects non-strings', () => {
  assert.equal(constantTimeEqual(HEX_A, HEX_A), true)
  assert.equal(constantTimeEqual(HEX_A, 'b' + HEX_A.slice(1)), false)
  assert.equal(constantTimeEqual(HEX_A, HEX_A.slice(0, -1) + 'b'), false)
  assert.equal(constantTimeEqual(HEX_A, HEX_A.slice(0, 32)), false)
  assert.equal(constantTimeEqual('', ''), true)
  assert.equal(constantTimeEqual(HEX_A, null), false)
  assert.equal(constantTimeEqual(123, '123'), false)
})

test('verifyManifestChecksums handles case-insensitive matches, Map input, missing, mismatched, and extra files', () => {
  const manifest = parseBackupManifest(makeValidManifest()).manifest

  const exact = verifyManifestChecksums(manifest, {
    'mail/messages.db.enc': HEX_A.toUpperCase(),
    'organizer/calendar.json.enc': HEX_B.toUpperCase(),
    'settings/themeStudio.json.enc': HEX_C.toLowerCase(),
  })
  assert.deepEqual(exact, {
    ok: true,
    verifiedCount: 3,
    missingFiles: [],
    mismatchedFiles: [],
    extraFiles: [],
  })

  const viaMap = verifyManifestChecksums(
    manifest,
    new Map([
      ['mail/messages.db.enc', HEX_A],
      ['organizer/calendar.json.enc', HEX_B],
      ['settings/themeStudio.json.enc', HEX_C],
    ]),
  )
  assert.equal(viaMap.ok, true)
  assert.equal(viaMap.verifiedCount, 3)

  const tampered = verifyManifestChecksums(manifest, {
    'mail/messages.db.enc': HEX_A,
    'organizer/calendar.json.enc': HEX_B.slice(0, -1) + '0',
    'unexpected/extra.bin': HEX_A,
    'alpha/extra.bin': HEX_A,
  })
  assert.deepEqual(tampered, {
    ok: false,
    verifiedCount: 1,
    missingFiles: ['settings/themeStudio.json.enc'],
    mismatchedFiles: ['organizer/calendar.json.enc'],
    extraFiles: ['alpha/extra.bin', 'unexpected/extra.bin'],
  })

  const malformedDigest = verifyManifestChecksums(manifest, {
    'mail/messages.db.enc': 'not-hex',
    'organizer/calendar.json.enc': HEX_B,
    'settings/themeStudio.json.enc': HEX_C,
  })
  assert.equal(malformedDigest.ok, false)
  assert.deepEqual(malformedDigest.mismatchedFiles, ['mail/messages.db.enc'])
})

test('formatRecoveryFingerprint formats 64-char hex and 32-byte buffers into 4-char uppercase groups and rejects key material', () => {
  const expected =
    '0123-4567-89AB-CDEF-0123-4567-89AB-CDEF-0123-4567-89AB-CDEF-0123-4567-89AB-CDEF'

  assert.equal(formatRecoveryFingerprint(HEX_B), expected)
  assert.equal(formatRecoveryFingerprint(HEX_B.toUpperCase()), expected)
  assert.equal(formatRecoveryFingerprint(expected.toLowerCase()), expected)
  assert.equal(formatRecoveryFingerprint(expected.replaceAll('-', ':')), expected)

  const bytes = new Uint8Array(32)
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = parseInt(HEX_B.slice(i * 2, i * 2 + 2), 16)
  }
  assert.equal(formatRecoveryFingerprint(bytes), expected)
  assert.equal(formatRecoveryFingerprint(bytes.buffer), expected)
  assert.equal(formatRecoveryFingerprint([...bytes]), expected)

  // Subarray with non-zero byteOffset must only read its 32-byte slice.
  const padded = new Uint8Array(40)
  padded.fill(0xff)
  padded.set(bytes, 4)
  assert.equal(formatRecoveryFingerprint(padded.subarray(4, 36)), expected)

  // Reject wrong lengths, raw passphrases, PEM blocks, and key objects.
  for (const invalid of [
    '',
    'correct-horse-battery-staple',
    '-----BEGIN PRIVATE KEY-----',
    HEX_B.slice(0, 62),
    HEX_B + '00',
    new Uint8Array(16),
    new Uint8Array(64),
    { rawKey: HEX_B },
    null,
    undefined,
  ]) {
    assert.throws(() => formatRecoveryFingerprint(invalid), TypeError)
  }
})

test('deriveManifestFingerprint matches Node SHA-256 bit-for-bit and is independent of key order or stripped secrets', () => {
  const parsedA = parseBackupManifest(makeValidManifest({ passphrase: 'secret-value-1' })).manifest
  const parsedB = parseBackupManifest(
    makeValidManifest({
      passphrase: 'different-secret-value-2',
      fileChecksums: {
        'settings/themeStudio.json.enc': HEX_C.toUpperCase(),
        'mail/messages.db.enc': HEX_A,
        'organizer/calendar.json.enc': HEX_B.toUpperCase(),
      },
    }),
  ).manifest

  const fpA = deriveManifestFingerprint(parsedA)
  const fpB = deriveManifestFingerprint(parsedB)
  assert.match(fpA, /^[0-9a-f]{64}$/)
  assert.equal(fpA, fpB)

  // Cross-verify our pure JS SHA-256 against node:crypto.
  const canonicalPayload = JSON.stringify({
    format: 'guvercin-backup-manifest',
    schemaVersion: parsedA.schemaVersion,
    createdAt: parsedA.createdAt,
    appVersion: parsedA.appVersion,
    encrypted: parsedA.encrypted,
    cipher: parsedA.cipher,
    sections: Object.fromEntries(
      BACKUP_SECTIONS.map((name) => [
        name,
        {
          included: parsedA.sections[name].included,
          count: parsedA.sections[name].count,
          bytes: parsedA.sections[name].bytes,
        },
      ]),
    ),
    fileChecksums: parsedA.fileChecksums,
  })
  const nodeDigest = createHash('sha256').update(canonicalPayload, 'utf8').digest('hex')
  assert.equal(fpA, nodeDigest)
})
