import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  buildExportBaseName,
  buildFallbackEmlContent,
  buildSimplePdfBytes,
  htmlToPlainText,
} from './mailExport.js'

const formatDate = (value) => (value ? `formatted ${value}` : '')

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
    { subject: 'Coffee', from_name: 'Maya', from_address: 'maya@example.com', plain_body: 'line one\nline two', date: 'd' },
    formatDate,
  )
  const lines = eml.split('\r\n')
  assert.equal(lines[0], 'Subject: Coffee')
  assert.equal(lines[1], 'From: Maya <maya@example.com>')
  assert.equal(lines[2], 'To: deniz@example.com')
  assert.equal(lines[5], 'Date: formatted d')
  assert.deepEqual(lines.slice(-2), ['line one', 'line two'])
  assert.ok(!/[^\r]\n/.test(eml), 'every newline is a CRLF')
})

test('buildFallbackEmlContent fills in a missing subject, sender and body', () => {
  const eml = buildFallbackEmlContent({}, {}, formatDate)
  assert.match(eml, /^Subject: \(No Subject\)\r\nFrom: Unknown\r\n/)
  assert.match(eml, /\r\n\r\n\(No content\)$/)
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
