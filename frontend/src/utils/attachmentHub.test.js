import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ATTACHMENT_CATEGORIES,
  buildAttachmentIndex,
  classifyAttachmentType,
  detectDuplicateAttachments,
  filterAndSortAttachments,
  formatAttachmentBytes,
  getAttachmentDedupKey,
  summarizeAttachmentStorage,
} from './attachmentHub.js'

test('classifyAttachmentType classifies all 9 categories by case-insensitive extension', () => {
  assert.equal(classifyAttachmentType('Q4-Invoice.PDF'), 'pdf')
  assert.equal(classifyAttachmentType('Screenshot.PNG'), 'image')
  assert.equal(classifyAttachmentType('folder/photo.JPEG'), 'image')
  assert.equal(classifyAttachmentType('notes.DOCX'), 'document')
  assert.equal(classifyAttachmentType('README.md'), 'document')
  assert.equal(classifyAttachmentType('budget.XLSX'), 'spreadsheet')
  assert.equal(classifyAttachmentType('export.csv'), 'spreadsheet')
  assert.equal(classifyAttachmentType('backup.TAR.GZ'), 'archive')
  assert.equal(classifyAttachmentType('release.zip'), 'archive')
  assert.equal(classifyAttachmentType('standup.ICS'), 'calendar')
  assert.equal(classifyAttachmentType('clip.MP4'), 'media')
  assert.equal(classifyAttachmentType('voice.opus'), 'media')
  assert.equal(classifyAttachmentType('index.TSX'), 'code')
  assert.equal(classifyAttachmentType('config.yaml'), 'code')
  assert.equal(classifyAttachmentType('firmware.bin'), 'other')
})

test('classifyAttachmentType falls back to MIME type when extension is missing or unknown', () => {
  assert.equal(classifyAttachmentType('untitled', 'application/pdf; name="doc"'), 'pdf')
  assert.equal(classifyAttachmentType('', 'IMAGE/WEBP'), 'image')
  assert.equal(classifyAttachmentType('invite', 'text/calendar; charset=utf-8'), 'calendar')
  assert.equal(classifyAttachmentType('sheet', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 'spreadsheet')
  assert.equal(classifyAttachmentType('letter', 'application/msword'), 'document')
  assert.equal(classifyAttachmentType('book', 'application/epub+zip'), 'document')
  assert.equal(classifyAttachmentType('bundle', 'application/x-gzip'), 'archive')
  assert.equal(classifyAttachmentType('track', 'audio/mpeg'), 'media')
  assert.equal(classifyAttachmentType('demo', 'video/webm'), 'media')
  assert.equal(classifyAttachmentType('payload', 'application/json; charset=utf-8'), 'code')
  assert.equal(classifyAttachmentType('blob', 'application/octet-stream'), 'other')
  assert.equal(classifyAttachmentType(null, undefined), 'other')
})

test('classifyAttachmentType prefers concrete extension over generic octet-stream MIME', () => {
  assert.equal(classifyAttachmentType('contract.pdf', 'application/octet-stream'), 'pdf')
  assert.equal(classifyAttachmentType('archive.tar.xz', 'application/octet-stream'), 'archive')
})

test('buildAttachmentIndex flattens non-inline attachments and skips inline parts', () => {
  const messages = Object.freeze([
    Object.freeze({
      id: 'msg-1',
      subject: '  Quarterly Pack  ',
      from: { name: 'Ada', address: 'ada@example.org' },
      date: '2026-06-15T10:00:00Z',
      attachments: [
        { filename: 'logo.png', mimeType: 'image/png', sizeBytes: 1200, isInline: true },
        { filename: 'sig.gif', mimeType: 'image/gif', sizeBytes: 800, is_inline: true },
        { filename: 'pixel.png', mimeType: 'image/png', sizeBytes: 64, inline: true },
        { filename: 'banner.jpg', mimeType: 'image/jpeg', sizeBytes: 4000, contentDisposition: 'inline; filename="banner.jpg"' },
        {
          id: 'att-1',
          filename: 'Report.PDF',
          mimeType: 'application/pdf; charset=binary',
          sizeBytes: 250000,
          sha256: '  ABCDEF0123456789  ',
          disposition: 'attachment',
        },
      ],
    }),
    {
      messageId: 'msg-2',
      subject: 'Spreadsheet & Code',
      sender_address: 'bob@example.org',
      date_ms: Date.UTC(2026, 6, 20, 8, 30, 0),
      attachments: [
        { fileName: 'metrics.csv', content_type: 'text/csv', size_bytes: 4096 },
        { name: '', mime_type: 'application/json', size: 512 },
      ],
    },
    null,
    { id: 'msg-3', attachments: null },
  ])

  const index = buildAttachmentIndex(messages)
  assert.equal(index.length, 3)

  assert.deepEqual(index[0], {
    id: 'msg-1::att-1',
    attachmentId: 'att-1',
    messageId: 'msg-1',
    subject: 'Quarterly Pack',
    sender: 'Ada <ada@example.org>',
    date: '2026-06-15T10:00:00Z',
    filename: 'Report.PDF',
    mimeType: 'application/pdf',
    sizeBytes: 250000,
    sha256: 'abcdef0123456789',
    category: 'pdf',
  })

  assert.equal(index[1].messageId, 'msg-2')
  assert.equal(index[1].sender, 'bob@example.org')
  assert.equal(index[1].filename, 'metrics.csv')
  assert.equal(index[1].category, 'spreadsheet')
  assert.equal(index[1].sizeBytes, 4096)
  assert.equal(index[1].date, '2026-07-20T08:30:00.000Z')
  assert.equal('sha256' in index[1], false)

  assert.equal(index[2].filename, 'attachment')
  assert.equal(index[2].category, 'code')
  assert.equal(index[2].sizeBytes, 512)

  assert.deepEqual(buildAttachmentIndex(), [])
  assert.deepEqual(buildAttachmentIndex(null), [])
})

test('detectDuplicateAttachments groups by sha256 or normalized filename + sizeBytes', () => {
  const items = [
    // SHA-256 duplicate group (different filenames, same content hash)
    { id: '1', filename: 'invoice-jan.pdf', sizeBytes: 10000, sha256: 'AAA111' },
    { id: '2', filename: 'invoice-copy.pdf', sizeBytes: 10000, sha256: 'aaa111' },
    { id: '3', filename: 'invoice-final.pdf', sizeBytes: 10000, sha256: ' aaa111 ' },
    // Filename + sizeBytes fallback duplicate group (case-insensitive)
    { id: '4', filename: 'Photo.JPG', sizeBytes: 5000 },
    { id: '5', filename: '  photo.jpg ', sizeBytes: 5000 },
    // Same name, different size -> NOT duplicate
    { id: '6', filename: 'photo.jpg', sizeBytes: 6000 },
    // Unique file
    { id: '7', filename: 'notes.txt', sizeBytes: 300 },
  ]

  const result = detectDuplicateAttachments(items)
  assert.equal(result.duplicateGroups.length, 2)
  assert.equal(result.duplicateCount, 3) // (3 - 1) + (2 - 1)
  assert.equal(result.reclaimableBytes, 25000) // 20000 + 5000

  // Sorted by reclaimableBytes desc
  assert.equal(result.duplicateGroups[0].matchBy, 'sha256')
  assert.equal(result.duplicateGroups[0].sha256, 'aaa111')
  assert.equal(result.duplicateGroups[0].count, 3)
  assert.equal(result.duplicateGroups[0].duplicateCount, 2)
  assert.equal(result.duplicateGroups[0].reclaimableBytes, 20000)

  assert.equal(result.duplicateGroups[1].matchBy, 'name_size')
  assert.equal(result.duplicateGroups[1].sha256, null)
  assert.equal(result.duplicateGroups[1].count, 2)
  assert.equal(result.duplicateGroups[1].reclaimableBytes, 5000)

  assert.equal(getAttachmentDedupKey(items[0]), 'sha256:aaa111')
  assert.equal(getAttachmentDedupKey(items[3]), 'meta:photo.jpg::5000')

  assert.deepEqual(detectDuplicateAttachments([]), {
    duplicateGroups: [],
    duplicateCount: 0,
    reclaimableBytes: 0,
  })
})

test('filterAndSortAttachments supports all filters, duplicatesOnly, and sort orders without mutating input', () => {
  const items = Object.freeze([
    Object.freeze({
      id: 'a',
      messageId: 'm1',
      filename: 'zeta.pdf',
      subject: 'Contract v1',
      sender: 'Alice <alice@example.org>',
      date: '2026-01-10T12:00:00Z',
      mimeType: 'application/pdf',
      sizeBytes: 1000,
      category: 'pdf',
      sha256: 'dup-hash',
    }),
    Object.freeze({
      id: 'b',
      messageId: 'm2',
      filename: 'alpha.png',
      subject: 'Design mockup',
      sender: 'Bob <bob@example.org>',
      date: '2026-03-01T12:00:00Z',
      mimeType: 'image/png',
      sizeBytes: 50000,
      category: 'image',
    }),
    Object.freeze({
      id: 'c',
      messageId: 'm3',
      filename: 'beta.pdf',
      subject: 'Contract copy',
      sender: 'Alice <alice@example.org>',
      date: '2026-02-15T12:00:00Z',
      mimeType: 'application/pdf',
      sizeBytes: 1000,
      category: 'pdf',
      sha256: 'dup-hash',
    }),
    Object.freeze({
      id: 'd',
      messageId: 'm4',
      filename: 'gamma.zip',
      subject: 'Release bundle',
      sender: 'Carol <carol@example.org>',
      date: null,
      mimeType: 'application/zip',
      sizeBytes: 900000,
      category: 'archive',
    }),
  ])

  // Default date_desc: missing date last
  assert.deepEqual(
    filterAndSortAttachments(items).map((x) => x.id),
    ['b', 'c', 'a', 'd'],
  )

  // date_asc: missing date last
  assert.deepEqual(
    filterAndSortAttachments(items, { sortBy: 'date_asc' }).map((x) => x.id),
    ['a', 'c', 'b', 'd'],
  )

  // size_desc
  assert.deepEqual(
    filterAndSortAttachments(items, { sortBy: 'size_desc' }).map((x) => x.id),
    ['d', 'b', 'c', 'a'],
  )

  // name_asc
  assert.deepEqual(
    filterAndSortAttachments(items, { sortBy: 'name_asc' }).map((x) => x.id),
    ['b', 'c', 'd', 'a'],
  )

  // query matches filename, subject, sender
  assert.deepEqual(
    filterAndSortAttachments(items, { query: 'mockup' }).map((x) => x.id),
    ['b'],
  )
  assert.deepEqual(
    filterAndSortAttachments(items, { query: 'contract' }).map((x) => x.id),
    ['c', 'a'],
  )

  // category + sender + minSizeBytes
  assert.deepEqual(
    filterAndSortAttachments(items, { category: 'pdf', sender: 'alice' }).map((x) => x.id),
    ['c', 'a'],
  )
  assert.deepEqual(
    filterAndSortAttachments(items, { minSizeBytes: 10000 }).map((x) => x.id),
    ['b', 'd'],
  )

  // duplicatesOnly
  assert.deepEqual(
    filterAndSortAttachments(items, { duplicatesOnly: true }).map((x) => x.id),
    ['c', 'a'],
  )
  // duplicatesOnly combined with query
  assert.deepEqual(
    filterAndSortAttachments(items, { duplicatesOnly: true, query: 'zeta' }).map((x) => x.id),
    ['a'],
  )
})

test('summarizeAttachmentStorage computes totals and per-category breakdown accurately', () => {
  const summary = summarizeAttachmentStorage([
    { filename: 'a.pdf', sizeBytes: 500, category: 'pdf' },
    { filename: 'b.pdf', sizeBytes: 500, category: 'pdf' },
    { filename: 'c.png', sizeBytes: 1000, category: 'image' },
    { filename: 'd.zip', sizeBytes: 2000, category: 'archive' },
  ])

  assert.equal(summary.totalBytes, 4000)
  assert.equal(summary.totalCount, 4)
  assert.equal(Object.keys(summary.byCategory).length, ATTACHMENT_CATEGORIES.length)
  assert.deepEqual(summary.byCategory.archive, { count: 1, bytes: 2000, sharePct: 50 })
  assert.deepEqual(summary.byCategory.pdf, { count: 2, bytes: 1000, sharePct: 25 })
  assert.deepEqual(summary.byCategory.image, { count: 1, bytes: 1000, sharePct: 25 })
  assert.deepEqual(summary.byCategory.code, { count: 0, bytes: 0, sharePct: 0 })

  // Breakdown sorted by bytes desc, then count desc, then category asc
  assert.deepEqual(summary.breakdown, [
    { category: 'archive', count: 1, bytes: 2000, sharePct: 50 },
    { category: 'pdf', count: 2, bytes: 1000, sharePct: 25 },
    { category: 'image', count: 1, bytes: 1000, sharePct: 25 },
  ])

  // Empty & zero-byte edge cases never produce NaN
  const empty = summarizeAttachmentStorage([])
  assert.equal(empty.totalBytes, 0)
  assert.equal(empty.totalCount, 0)
  assert.deepEqual(empty.breakdown, [])

  const zeroBytes = summarizeAttachmentStorage([{ filename: 'empty.txt', sizeBytes: 0 }])
  assert.equal(zeroBytes.totalBytes, 0)
  assert.equal(zeroBytes.totalCount, 1)
  assert.equal(zeroBytes.byCategory.document.sharePct, 0)
})

test('formatAttachmentBytes produces deterministic human-readable units', () => {
  assert.equal(formatAttachmentBytes(0), '0 B')
  assert.equal(formatAttachmentBytes(512), '512 B')
  assert.equal(formatAttachmentBytes(1024), '1 KB')
  assert.equal(formatAttachmentBytes(1536), '1.5 KB')
  assert.equal(formatAttachmentBytes(2 * 1024 * 1024), '2 MB')
  assert.equal(formatAttachmentBytes(-10), '0 B')
  assert.equal(formatAttachmentBytes(Number.NaN), '0 B')
})
