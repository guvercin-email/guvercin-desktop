import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  buildExportBaseName,
  buildFallbackEmlContent,
  buildMailHeaderRows,
  buildMailHtmlDocument,
  buildMailPlainText,
  expandFoldedQuotes,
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

function withDom(t) {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>')
  const saved = { window: globalThis.window, document: globalThis.document, DOMParser: globalThis.DOMParser }
  globalThis.window = window
  globalThis.document = window.document
  globalThis.DOMParser = window.DOMParser
  t.after(() => Object.assign(globalThis, saved))
  return window
}

const printMail = { subject: 'Fallback', address: 'list@example.com', recipient_to: 'me@example.com', date: '2026-12-01T09:00:00Z' }
const printContent = {
  subject: 'Quarterly <plan>',
  from_name: 'Ada Lovelace',
  from_address: 'ada@example.com',
  cc: 'cc@example.com',
  bcc: '',
  date: '2026-12-01T09:00:00Z',
  attachments: [{ filename: 'report.pdf' }, { filename: 'logo.png', disposition: 'inline' }],
  html_body: '<p>Latest reply</p><details class="guv-quote-fold"><summary>Show quoted text</summary><blockquote>Earlier message</blockquote></details><script>alert(1)</script>',
}
const formatLong = (value) => `LONG(${value})`

test('buildMailHeaderRows lists subject, sender, recipients, date and attachments', () => {
  const rows = buildMailHeaderRows(printMail, printContent, formatLong)
  assert.deepEqual(rows, [
    ['Subject', 'Quarterly <plan>'],
    ['From', 'Ada Lovelace <ada@example.com>'],
    ['To', 'me@example.com'],
    ['CC', 'cc@example.com'],
    ['BCC', '-'],
    ['Date', 'LONG(2026-12-01T09:00:00Z)'],
    ['Attachments', 'report.pdf'],
  ])
  const bare = buildMailHeaderRows({}, {}, null)
  assert.deepEqual(bare.map(([label]) => label), ['Subject', 'From', 'To', 'CC', 'BCC', 'Date'])
  assert.equal(bare[0][1], '(No Subject)')
})

test('buildMailHtmlDocument prints every header, escaped', (t) => {
  withDom(t)
  const html = buildMailHtmlDocument(printMail, printContent, formatLong)
  assert.match(html, /<title>Quarterly &lt;plan&gt;<\/title>/)
  assert.match(html, /<h1 class="mail-subject">Quarterly &lt;plan&gt;<\/h1>/)
  assert.match(html, /<dt>From<\/dt><dd>Ada Lovelace &lt;ada@example\.com&gt;<\/dd>/)
  assert.match(html, /<dt>To<\/dt><dd>me@example\.com<\/dd>/)
  assert.match(html, /<dt>CC<\/dt><dd>cc@example\.com<\/dd>/)
  assert.match(html, /<dt>BCC<\/dt><dd>-<\/dd>/)
  assert.match(html, /<dt>Date<\/dt><dd>LONG\(2026-12-01T09:00:00Z\)<\/dd>/)
  assert.match(html, /<dt>Attachments<\/dt><dd>report\.pdf<\/dd>/)
})

test('buildMailHtmlDocument opens folded quotes and strips scripts for print', (t) => {
  withDom(t)
  const html = buildMailHtmlDocument(printMail, printContent, formatLong)
  const doc = new globalThis.DOMParser().parseFromString(html, 'text/html')
  const fold = doc.querySelector('.mail-body details.guv-quote-fold')
  assert.ok(fold, 'the quote fold is kept')
  assert.ok(fold.hasAttribute('open'), 'the fold is open')
  assert.equal(fold.querySelector('summary'), null, 'the toggle chip is dropped')
  assert.match(fold.textContent, /Earlier message/)
  assert.equal(doc.querySelector('.mail-body script'), null)
  assert.match(html, /@media print/)
  assert.match(html, /details > summary \{ display: none; \}/)
  assert.match(html, /--text: #111111/, 'print forces dark text')
})

test('buildMailHtmlDocument works without a theme and falls back to light colours', (t) => {
  withDom(t)
  const html = buildMailHtmlDocument({}, { plain_body: 'a < b' }, formatLong)
  assert.match(html, /color-scheme: light/)
  assert.match(html, /--card: #ffffff/)
  assert.match(html, /<pre>a &lt; b<\/pre>/)
})

test('expandFoldedQuotes opens folds and un-collapses plain-text quote sections', () => {
  const { DOMParser } = new JSDOM('').window
  const doc = new DOMParser().parseFromString(
    '<details><summary>Other</summary>x</details>'
    + '<details class="guv-signature-fold"><summary>Sig</summary>-- Ada</details>'
    + '<div class="guv-quote-fold-plain"><div class="guv-quote-fold-plain__hidden" data-collapsed="true" hidden>old</div></div>',
    'text/html',
  )
  expandFoldedQuotes(doc)
  const [plain, signature] = doc.querySelectorAll('details')
  assert.ok(plain.hasAttribute('open'))
  assert.ok(plain.querySelector('summary'), 'unrelated details keep their summary')
  assert.ok(signature.hasAttribute('open'))
  assert.equal(signature.querySelector('summary'), null)
  const hidden = doc.querySelector('.guv-quote-fold-plain__hidden')
  assert.equal(hidden.getAttribute('data-collapsed'), 'false')
  assert.equal(hidden.hasAttribute('hidden'), false)
  assert.equal(expandFoldedQuotes(null), null)
})

test('buildMailPlainText carries the same header block', () => {
  const text = buildMailPlainText(printMail, { ...printContent, html_body: '', plain_body: 'Body' }, formatLong)
  assert.match(text, /^Subject: Quarterly <plan>\nFrom: Ada Lovelace <ada@example\.com>\nTo: me@example\.com\nCC: cc@example\.com\nBCC: -\nDate: LONG\(2026-12-01T09:00:00Z\)\nAttachments: report\.pdf\n\nBody$/)
})
