import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ARCHIVE_RETENTION_DAYS,
  CANONICAL_FOLDERS,
  DISK_HEADROOM_MULTIPLIER,
  MIGRATION_SOURCES,
  OVERSIZED_MBOX_BYTES,
  buildFolderMappingPreview,
  buildMigrationChecklist,
  detectMigrationSource,
  estimateMigrationPlan,
  formatMigrationBytes,
  getDefaultSourceFolders,
} from './migrationPlanner.js'

const KiB = 1024
const MiB = 1024 ** 2
const GiB = 1024 ** 3

test('detectMigrationSource identifies all supported local provider formats', () => {
  assert.equal(
    detectMigrationSource(['Takeout/Mail/All mail Including Spam and Trash.mbox']),
    'gmail_takeout_mbox',
  )
  assert.equal(
    detectMigrationSource(['[Gmail]/All Mail.mbox', '[Gmail]/Sent Mail.mbox']),
    'gmail_takeout_mbox',
  )
  assert.equal(
    detectMigrationSource([
      'C:\\Users\\ada\\AppData\\Roaming\\Thunderbird\\Profiles\\abc.default-release\\ImapMail\\imap.example.org\\INBOX.msf',
      'C:\\Users\\ada\\AppData\\Roaming\\Thunderbird\\Profiles\\abc.default-release\\ImapMail\\imap.example.org\\INBOX',
    ]),
    'thunderbird_profile',
  )
  assert.equal(
    detectMigrationSource([
      'Thunderbird/Profiles/xyz.default/ImapMail/imap.gmail.com/[Gmail].sbd/All Mail.msf',
      'Thunderbird/Profiles/xyz.default/ImapMail/imap.gmail.com/[Gmail].sbd/All Mail',
    ]),
    'thunderbird_profile',
  )
  assert.equal(
    detectMigrationSource([
      'Archive.mbox/mbox',
      'Archive.mbox/table_of_contents',
      'Archive.mbox/Info.plist',
    ]),
    'apple_mail_mbox',
  )
  assert.equal(
    detectMigrationSource(['Users/ada/Library/Mail/V10/INBOX.mbox/Data/1/Messages/402.emlx']),
    'apple_mail_mbox',
  )
  assert.equal(
    detectMigrationSource([
      'Outlook Export/Sent Items/0001.eml',
      'Outlook Export/Deleted Items/0002.eml',
      'Outlook Export/Junk E-mail/0003.eml',
    ]),
    'outlook_eml_bundle',
  )
  assert.equal(
    detectMigrationSource(['C:\\Backups\\mailbox-2026.pst']),
    'outlook_eml_bundle',
  )
  assert.equal(
    detectMigrationSource(['exports/inbox.mbox', 'exports/receipt.eml']),
    'generic_mbox_eml',
  )
})

test('detectMigrationSource ignores remote URLs and handles empty or object inputs safely', () => {
  assert.equal(detectMigrationSource(), 'generic_mbox_eml')
  assert.equal(detectMigrationSource([]), 'generic_mbox_eml')
  assert.equal(detectMigrationSource(null), 'generic_mbox_eml')
  assert.equal(
    detectMigrationSource([
      'https://takeout.example.test/Takeout/Mail/All mail Including Spam and Trash.mbox',
      'http://mail.example.test/Outlook/Sent Items/msg.eml',
      'ftp://files.example.test/INBOX.msf',
    ]),
    'generic_mbox_eml',
  )
  assert.equal(
    detectMigrationSource([
      { webkitRelativePath: 'Takeout/Mail/Sent.mbox', name: 'Sent.mbox' },
    ]),
    'gmail_takeout_mbox',
  )
})

test('buildFolderMappingPreview maps provider folders to canonical guvercin folders and preserves custom labels', () => {
  const gmailMapping = buildFolderMappingPreview(
    [
      'Inbox',
      '[Gmail]/All Mail',
      '[Gmail]/Sent Mail',
      '[Gmail]/Drafts',
      '[Gmail]/Spam',
      '[Gmail]/Trash',
      '[Gmail]/Starred',
      'Clients/Acme',
    ],
    'gmail_takeout_mbox',
  )

  assert.deepEqual(
    gmailMapping.map(({ sourceFolder, targetFolder, isCanonical }) => ({
      sourceFolder,
      targetFolder,
      isCanonical,
    })),
    [
      { sourceFolder: 'Inbox', targetFolder: 'Inbox', isCanonical: true },
      { sourceFolder: '[Gmail]/All Mail', targetFolder: 'Archive', isCanonical: true },
      { sourceFolder: '[Gmail]/Sent Mail', targetFolder: 'Sent', isCanonical: true },
      { sourceFolder: '[Gmail]/Drafts', targetFolder: 'Drafts', isCanonical: true },
      { sourceFolder: '[Gmail]/Spam', targetFolder: 'Spam', isCanonical: true },
      { sourceFolder: '[Gmail]/Trash', targetFolder: 'Trash', isCanonical: true },
      { sourceFolder: '[Gmail]/Starred', targetFolder: 'Starred', isCanonical: false },
      { sourceFolder: 'Clients/Acme', targetFolder: 'Clients/Acme', isCanonical: false },
    ],
  )

  const outlookMapping = buildFolderMappingPreview(
    ['Inbox', 'Sent Items', 'Deleted Items', 'Junk E-mail', 'Drafts', 'Archive', 'Tax/2026'],
    'outlook_eml_bundle',
  )

  assert.deepEqual(
    outlookMapping.map((item) => [item.sourceFolder, item.targetFolder, item.mappingType]),
    [
      ['Inbox', 'Inbox', 'canonical'],
      ['Sent Items', 'Sent', 'canonical'],
      ['Deleted Items', 'Trash', 'canonical'],
      ['Junk E-mail', 'Spam', 'canonical'],
      ['Drafts', 'Drafts', 'canonical'],
      ['Archive', 'Archive', 'canonical'],
      ['Tax/2026', 'Tax/2026', 'custom'],
    ],
  )

  const thunderbirdAndApple = buildFolderMappingPreview(
    [
      'Work.sbd/Invoices',
      'Sent Messages.mbox',
      'Deleted Messages.mbox',
      'Archives.mbox',
      'Takeout/Mail/All mail Including Spam and Trash.mbox',
      'Sent Messages.mbox',
      'https://example.test/Takeout/Mail/Sent.mbox',
    ],
    'thunderbird_profile',
  )

  assert.deepEqual(
    thunderbirdAndApple.map((item) => [item.sourceFolder, item.targetFolder, item.isCanonical]),
    [
      ['Work.sbd/Invoices', 'Work/Invoices', false],
      ['Sent Messages.mbox', 'Sent', true],
      ['Deleted Messages.mbox', 'Trash', true],
      ['Archives.mbox', 'Archive', true],
      ['Takeout/Mail/All mail Including Spam and Trash.mbox', 'Archive', true],
    ],
  )
})

test('estimateMigrationPlan calculates bytes, message counts, 2.2x headroom, and disk status', () => {
  const files = Object.freeze([
    Object.freeze({ name: 'Takeout/Mail/Inbox.mbox', size: 150 * KiB }),
    Object.freeze({ name: 'Takeout/Mail/receipt.eml', size: 12 * KiB }),
    Object.freeze({ name: 'Takeout/Mail/extra.eml', size: 8 * KiB }),
  ])

  const totalBytes = 170 * KiB
  const expectedHeadroom = Math.ceil(totalBytes * DISK_HEADROOM_MULTIPLIER)

  const unknownDisk = estimateMigrationPlan(files)
  assert.equal(unknownDisk.totalBytes, totalBytes)
  assert.equal(unknownDisk.requiredHeadroomBytes, expectedHeadroom)
  assert.equal(unknownDisk.headroomMultiplier, 2.2)
  assert.equal(unknownDisk.estimatedMessages, 4) // 2 from 150 KiB mbox + 2 eml
  assert.equal(unknownDisk.fileCount, 3)
  assert.equal(unknownDisk.detectedSource, 'gmail_takeout_mbox')
  assert.equal(unknownDisk.headroomStatus, 'unknown')
  assert.equal(unknownDisk.shortfallBytes, 0)
  assert.equal(unknownDisk.hasBlockingError, false)
  assert.deepEqual(unknownDisk.warnings, [])

  const enoughDisk = estimateMigrationPlan(files, { availableDiskBytes: expectedHeadroom })
  assert.equal(enoughDisk.headroomStatus, 'ok')
  assert.equal(enoughDisk.shortfallBytes, 0)
  assert.equal(enoughDisk.hasBlockingError, false)

  const lowDisk = estimateMigrationPlan(files, { availableDiskBytes: expectedHeadroom - 1024 })
  assert.equal(lowDisk.headroomStatus, 'insufficient')
  assert.equal(lowDisk.shortfallBytes, 1024)
  assert.equal(lowDisk.hasBlockingError, true)
  assert.equal(lowDisk.warnings.some((w) => w.code === 'insufficient_disk_headroom'), true)
})

test('estimateMigrationPlan warns on >4 GiB single MBOX, proprietary .pst/.ost formats, and remote URLs', () => {
  const exactLimit = estimateMigrationPlan([
    { name: 'archive.mbox', size: OVERSIZED_MBOX_BYTES },
  ])
  assert.equal(exactLimit.warnings.some((w) => w.code === 'oversized_mbox'), false)

  const oversizedAndProprietary = estimateMigrationPlan([
    { name: 'Takeout/Mail/All Mail.mbox', size: OVERSIZED_MBOX_BYTES + 1 },
    { name: 'Outlook/archive.pst', size: 500 * MiB },
    { name: 'Outlook/offline.ost', size: 200 * MiB },
    { name: 'https://example.test/remote.mbox', size: 100 * MiB },
    { name: 'bad-size.eml', size: -50 },
  ])

  const codes = oversizedAndProprietary.warnings.map((w) => w.code)
  assert.equal(codes.filter((c) => c === 'oversized_mbox').length, 1)
  assert.equal(codes.filter((c) => c === 'unsupported_proprietary_format').length, 2)
  assert.equal(codes.filter((c) => c === 'remote_url_ignored').length, 1)
  assert.equal(oversizedAndProprietary.hasBlockingError, true)
  assert.equal(oversizedAndProprietary.fileCount, 4) // remote URL excluded
  assert.equal(
    oversizedAndProprietary.totalBytes,
    OVERSIZED_MBOX_BYTES + 1 + 700 * MiB,
  )
  // Verify lowercase guvercin brand in every warning message
  for (const warning of oversizedAndProprietary.warnings) {
    assert.equal(/\bGuvercin\b|Güvercin/.test(warning.message), false)
  }
})

test('buildMigrationChecklist returns ordered zero-cloud steps with 7-day retention and lowercase guvercin', () => {
  for (const source of [...MIGRATION_SOURCES.map((s) => s.id), 'unknown_source', null]) {
    const steps = buildMigrationChecklist(source)
    assert.equal(steps.length, 5)
    assert.deepEqual(
      steps.map((step) => step.order),
      [1, 2, 3, 4, 5],
    )
    assert.deepEqual(
      steps.map((step) => step.id),
      [
        'export_locally',
        'verify_disk_headroom',
        'run_local_import',
        'verify_counts',
        'keep_archive_7_days',
      ],
    )
    assert.equal(steps.every((step) => step.localOnly === true), true)
    assert.equal(steps[4].retentionDays, ARCHIVE_RETENTION_DAYS)
    assert.equal(ARCHIVE_RETENTION_DAYS, 7)
    for (const step of steps) {
      assert.equal(/\bGuvercin\b|Güvercin/.test(`${step.title} ${step.description}`), false)
    }
  }

  assert.match(buildMigrationChecklist('gmail_takeout_mbox')[0].description, /Google Takeout/)
  assert.match(buildMigrationChecklist('thunderbird_profile')[0].description, /Thunderbird/)
  assert.match(buildMigrationChecklist('apple_mail_mbox')[0].description, /Apple Mail/)
  assert.match(buildMigrationChecklist('outlook_eml_bundle')[0].description, /\.pst\/\.ost/)
})

test('formatMigrationBytes and default source folders cover canonical targets cleanly', () => {
  assert.equal(formatMigrationBytes(0), '0 B')
  assert.equal(formatMigrationBytes(1024), '1 KiB')
  assert.equal(formatMigrationBytes(2.5 * GiB), '2.5 GiB')
  assert.equal(formatMigrationBytes(-10), '0 B')
  assert.deepEqual(CANONICAL_FOLDERS, ['Inbox', 'Sent', 'Drafts', 'Archive', 'Spam', 'Trash'])

  for (const source of MIGRATION_SOURCES) {
    const defaults = getDefaultSourceFolders(source.id)
    const preview = buildFolderMappingPreview(defaults, source.id)
    const mappedCanonicals = new Set(preview.filter((m) => m.isCanonical).map((m) => m.targetFolder))
    for (const canonical of CANONICAL_FOLDERS) {
      assert.equal(mappedCanonicals.has(canonical), true, `${source.id} should preview ${canonical}`)
    }
    assert.equal(preview.some((m) => !m.isCanonical), true, `${source.id} should include a custom label preview`)
  }
})
