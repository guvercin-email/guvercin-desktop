import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  buildExportBaseName,
  buildFallbackEmlContent,
  encodeHeaderValue,
  formatRfc5322Date,
  buildSimplePdfBytes,
  htmlToPlainText,
  saveBlobWithPicker,
} from './mailExport.js'

test('native exports send a suggested name and bytes in one IPC call', async (t) => {
  const invoke = t.mock.fn()
  const showSaveFilePicker = t.mock.fn()
  const originalWindow = globalThis.window
  globalThis.window = { __TAURI_INTERNALS__: { invoke }, showSaveFilePicker }
  t.after(() => { globalThis.window = originalWindow })

  const blob = new Blob([Uint8Array.of(0, 128, 255)])
  const options = { suggestedName: '../mail\u202e.eml' }
  invoke.mock.mockImplementation(async () => 'saved')
  assert.equal(await saveBlobWithPicker(blob, options), 'saved')
  assert.deepEqual(invoke.mock.calls[0].arguments, [
    'save_export_file', { suggestedName: 'mail.eml', bytes: [0, 128, 255] }, undefined,
  ])
  invoke.mock.mockImplementation(async () => 'cancelled')
  assert.equal(await saveBlobWithPicker(blob, options), 'cancelled')
  invoke.mock.mockImplementation(async () => { throw 'Disk is full' })
  await assert.rejects(saveBlobWithPicker(blob, options), { message: 'Disk is full' })
  assert.equal(invoke.mock.callCount(), 3)
  assert.equal(showSaveFilePicker.mock.callCount(), 0)
})

test('buildExportBaseName joins a safe subject with the ISO date', () => {
  const name = buildExportBaseName({}, { subject: 'Q3: plan / "final"?', date: '2026-11-29T10:00:00Z' })
  assert.equal(name, 'Q3 plan final-2026-11-29')
})

test('buildExportBaseName falls back when subject and date are missing', () => {
  assert.equal(buildExportBaseName({}, {}), 'message-mail')
  assert.equal(buildExportBaseName({ subject: 'hi', date: 'not a date' }, null), 'hi-mail')
})

test('buildExportBaseName caps very long subjects', () => {
  const name = buildExportBaseName({}, { subject: 'x'.repeat(500), date: '2026-01-02' })
  assert.equal(name, `${'x'.repeat(120)}-2026-01-02`)
})

test('htmlToPlainText flattens markup and collapses blank runs', (t) => {
  const { window } = new JSDOM('')
  globalThis.DOMParser = window.DOMParser
  t.after(() => { delete globalThis.DOMParser })
  assert.equal(htmlToPlainText('<p>Hello&nbsp;there</p>\n\n\n\n<p>Bye</p>'), 'Hello there\n\nBye')
  assert.equal(htmlToPlainText(''), '')
})

test('buildFallbackEmlContent writes headers and body with CRLF line endings', () => {
  const eml = buildFallbackEmlContent(
    { recipient_to: 'deniz@example.com' },
    {
      subject: 'Coffee',
      from_name: 'Maya',
      from_address: 'maya@example.com',
      plain_body: 'line one\nline two',
      date: '2026-12-11T09:30:00Z',
    },
  )
  const lines = eml.split('\r\n')
  assert.equal(lines[0], 'Subject: Coffee')
  assert.equal(lines[1], 'From: Maya <maya@example.com>')
  assert.equal(lines[2], 'To: deniz@example.com')
  assert.equal(lines[3], 'Date: Fri, 11 Dec 2026 09:30:00 +0000')
  assert.ok(!lines.some((line) => /^(Cc|Bcc):/i.test(line)), 'empty Cc and Bcc are left out')
  assert.deepEqual(lines.slice(-2), ['line one', 'line two'])
  assert.ok(!/[^\r]\n/.test(eml), 'every newline is a CRLF')
})

test('buildFallbackEmlContent fills in a missing subject, sender and body', () => {
  const eml = buildFallbackEmlContent({}, {})
  assert.match(eml, /^Subject: \(No Subject\)\r\nFrom: Unknown\r\n/)
  assert.doesNotMatch(eml, /\r\nDate:/)
  assert.match(eml, /\r\n\r\n\(No content\)$/)
})

test('encodeHeaderValue leaves ASCII alone and encodes other text as UTF-8 words', () => {
  assert.equal(encodeHeaderValue('Plain subject'), 'Plain subject')
  const encoded = encodeHeaderValue('Toplantı notları ve çok uzun bir konu satırı')
  const words = encoded.split(' ')
  assert.ok(words.every((word) => /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(word) && word.length <= 75))
  const decoded = words
    .map((word) => new TextDecoder().decode(Uint8Array.from(atob(word.slice(10, -2)), (c) => c.charCodeAt(0))))
    .join('')
  assert.equal(decoded, 'Toplantı notları ve çok uzun bir konu satırı')
})

test('formatRfc5322Date returns an empty string for unparsable dates', () => {
  assert.equal(formatRfc5322Date('not a date'), '')
  assert.equal(formatRfc5322Date(''), '')
})

function pdfText(bytes) {
  return new TextDecoder('latin1').decode(bytes)
}

test('buildSimplePdfBytes produces a PDF whose xref offsets point at its objects', () => {
  const pdf = pdfText(buildSimplePdfBytes('Hello (world)\nsecond line'))
  assert.ok(pdf.startsWith('%PDF-'))
  assert.ok(pdf.trimEnd().endsWith('%%EOF'))
  assert.match(pdf, /\(Hello \\\(world\\\)\) Tj/)

  const xrefAt = Number(pdf.match(/startxref\s+(\d+)/)[1])
  assert.ok(pdf.slice(xrefAt).startsWith('xref'))
  const entries = [...pdf.slice(xrefAt).matchAll(/^(\d{10}) 00000 n/gm)].map((m) => Number(m[1]))
  entries.forEach((offset, index) => {
    assert.ok(pdf.slice(offset).startsWith(`${index + 1} 0 obj`), `object ${index + 1} at ${offset}`)
  })
})

test('buildSimplePdfBytes paginates long text', () => {
  const text = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n')
  const pdf = pdfText(buildSimplePdfBytes(text))
  const count = Number(pdf.match(/\/Type \/Pages \/Count (\d+)/)[1])
  assert.equal(count, 3)
})

test('buildSimplePdfBytes replaces characters outside printable ASCII', () => {
  const pdf = pdfText(buildSimplePdfBytes('Güvercin → ok'))
  assert.match(pdf, /\(Gu\?vercin \? ok\) Tj/)
})
