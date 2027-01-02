import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizePrintHtml, buildPrintDocument, estimatePrintPageCount } from '../mailPrintLayout.js'

test('rebuilds inert formatting without executable markup or secondary fetches', () => {
  const input = `<script>alert(1)</script><iframe srcdoc="bad"></iframe><object>bad</object><embed>
    <form><input>bad</form><style>@import "bad"</style><svg onload="bad"></svg>
    <p onclick="bad" style="background:url(bad)"><a href="javascript:bad"><b>Safe &amp; sound</b></a></p>`
  assert.equal(sanitizePrintHtml(input).trim(), '<p><b>Safe &amp; sound</b></p>')
})

test('blocks remote images including encoded schemes and strips srcset and unsafe URLs', () => {
  const input = '<img src="hTTps&#58;//example.org/a" onerror="bad"><img src="//example.org/b"><img src="http://example.org/c"><img src="cid:logo" srcset="bad"><img src="data:image/png;base64,AAAA"><img src="javascript:bad"><img src="data:text/html,bad">'
  const safe = sanitizePrintHtml(input)
  assert.equal(safe.match(/Remote image blocked/g).length, 3)
  assert.doesNotMatch(safe, /example.org|bad/)
  assert.match(safe, /cid:logo/)
  assert.match(safe, /data:image\/png/)
  const allowed = sanitizePrintHtml(input, { allowRemoteImages: true })
  assert.match(allowed, /example.org\/a/)
  assert.doesNotMatch(allowed, /onerror|bad/)
})

test('tracking pixels stay removed even with consent', () => {
  for (const attrs of ['width=1 height=1', 'style="height: 1px; width: 1px"', 'width="0"']) {
    assert.equal(sanitizePrintHtml(`<img src="https://example.org/p" ${attrs}>`, { allowRemoteImages: true }), '')
  }
})

const message = {
  subject: '<script>subject</script>', from_address: 'sender', to: 'recipient', cc: 'copy',
  bcc: 'hidden-address', Bcc: 'hidden-address', headers: { BCC: 'hidden-address' },
  plain_body: '<img onerror="bad">', attachments: [{ filename: '<file>' }], privateNotes: '<secret>',
}

test('escapes all metadata and plain text, excludes blind recipients even with notes enabled', () => {
  const html = buildPrintDocument(message)
  assert.match(html, /sender.*recipient.*copy/)
  assert.match(html, /&lt;file&gt;/)
  assert.match(html, /&lt;img/)
  assert.doesNotMatch(html, /secret|bcc|hidden-address|<script/i)
  const custom = buildPrintDocument([message], { includePrivateNotes: true, pageTitle: '</title><script>', locale: 'fr' })
  assert.match(custom, /&lt;secret&gt;/)
  assert.match(custom, /lang="fr"/)
  assert.doesNotMatch(custom, /bcc|hidden-address|<script/i)
  assert.doesNotMatch(buildPrintDocument(message, { includeHeaders: false, includeAttachmentsList: false }), /sender|recipient|&lt;file/)
})

test('orders threads by date without mutating input and keeps undated order', () => {
  const thread = [{ subject: 'later', date: '2026-02-01' }, { subject: 'earlier', date: '2026-01-01' }]
  assert.match(buildPrintDocument(thread), /earlier[\s\S]*later/)
  assert.equal(thread[0].subject, 'later')
  assert.match(buildPrintDocument([...thread, {}]), /later[\s\S]*earlier/)
})

test('page count reflects visible text, compact spacing and thread length', () => {
  const long = { text: 'x'.repeat(20000) }
  const pages = estimatePrintPageCount(long)
  assert.equal(estimatePrintPageCount([]), 1)
  assert.equal(estimatePrintPageCount(message), 1)
  assert.equal(estimatePrintPageCount(long), pages)
  assert.ok(pages > estimatePrintPageCount(long, { compactMode: true }))
  assert.ok(estimatePrintPageCount([long, long]) > pages)
  assert.equal(estimatePrintPageCount({ privateNotes: long.text }), 1)
})

test('supports local thread timestamps, private notes and HTML bodies', () => {
  const thread = [
    { date_ms: 2000, html_body: '<b>second</b>', private_note: 'hidden note' },
    { dateMs: 1000, plain_body: 'first' },
  ]
  assert.match(buildPrintDocument(thread), /first[\s\S]*<b>second<\/b>/)
  assert.doesNotMatch(buildPrintDocument(thread), /hidden note/)
  assert.match(buildPrintDocument(thread, { includePrivateNotes: true }), /hidden note/)
})
