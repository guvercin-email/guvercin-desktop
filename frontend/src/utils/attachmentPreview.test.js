import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { installMockApi } from '../demo/server.js'
import { attachmentPath, listAttachments } from './attachmentsApi.js'
import {
  canPreviewAttachment, classifyAttachment, loadAttachmentPreview, parsePreviewCsv,
  MAX_PREVIEW_BYTES, MAX_TEXT_BYTES, MAX_THUMBNAIL_BYTES,
} from './attachmentPreview.js'

const row = {
  account_id: 1, mailbox: 'Arşiv & işler', uid_validity: 9, uid: '10', attachment_id: '10-0',
  filename: 'notes.txt', content_type: 'text/plain', size_bytes: 20,
}
const png = { ...row, filename: 'logo.png', content_type: 'image/png' }

test('MIME parameters, aliases, extensions on generic types, and literal code previews', () => {
  for (const [content_type, filename, kind] of [
    [' IMAGE/PNG ; x=1', 'file.PNG', 'image'], ['image/jpg', 'file.jpg', 'image'],
    ['image/jpeg', 'file.jpeg', 'image'], ['image/webp', 'file.webp', 'image'],
    ['image/gif', 'file.gif', 'image'], ['image/svg+xml', 'file.svg', 'image'],
    ['application/pdf', 'bill.pdf', 'pdf'], ['application/octet-stream', 'NOTES.MD', 'text'],
    ['text/markdown', 'notes', 'text'], ['application/json; charset=utf-8', 'a.json', 'text'],
    ['text/plain', 'items.csv', 'csv'], ['text/csv', 'items', 'csv'],
    ['application/javascript', 'script.js', 'text'], ['text/x-python', 'app.py', 'text'],
    [null, 'events.log', 'text'], ['', 'app.tsx', 'text'], ['text/css', 'styles.css', 'text'],
  ]) {
    assert.equal(classifyAttachment({ content_type, filename })?.kind, kind, filename)
  }
})

test('unsupported, active, conflicting, oversized and unversioned parts cannot start a request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('no fetch expected'))
  const invalid = [
    { content_type: 'text/html', filename: 'index.txt' }, { content_type: 'application/xhtml+xml' },
    { content_type: 'application/x-msdownload', filename: 'ok.png' }, { filename: 'link.htm' },
    { content_type: 'application/zip' }, { content_type: 'image/bmp' }, { filename: 'trick.svg' },
    { content_type: 'application/pdf', filename: 'image.gif' }, { filename: 'run.exe' },
    { content_type: 'application/octet-stream', filename: 'opaque' },
    { uid: '..' }, { attachment_id: '' }, { account_id: null }, { mailbox: '' },
    ...[0, -1, 0x100000000, 'abc', undefined, null].map((uid_validity) => ({ uid_validity })),
    ...[-1, 0.5, undefined, null, NaN, Infinity, '1', MAX_PREVIEW_BYTES + 1].map((size_bytes) => ({ size_bytes })),
  ]
  for (const change of invalid) {
    const item = { ...row, ...change }
    assert.equal(canPreviewAttachment(item), false, JSON.stringify(change))
    await assert.rejects(loadAttachmentPreview(item))
  }
  assert.equal(canPreviewAttachment({ ...row, size_bytes: MAX_PREVIEW_BYTES }), true)
  assert.equal(canPreviewAttachment({ ...png, size_bytes: MAX_THUMBNAIL_BYTES + 1 }, true), false)
  assert.equal(canPreviewAttachment({ ...png, size_bytes: MAX_THUMBNAIL_BYTES }, true), true)
  assert.equal(fetch.mock.callCount(), 0)
  assert.match(attachmentPath({ ...row, uid_validity: null }), /uid_validity=0$/)
})

test('only the exact local cache identity is used, never the filename or a redirect', async (t) => {
  const controller = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('hello'))
  const preview = await loadAttachmentPreview({ ...row, filename: 'https://example.org/evil.txt' }, controller)
  assert.equal(preview.text, 'hello')
  const [url, init] = fetch.mock.calls[0].arguments
  assert.equal(new URL(url).hostname, '127.0.0.1')
  assert.equal(new URL(url).pathname, '/api/offline/1/local-content/10/attachments/10-0')
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams), { mailbox: row.mailbox, uid_validity: '9' })
  assert.equal(init.signal, controller.signal)
  assert.equal(init.redirect, 'error')
  assert.equal(init.cache, 'no-store')
  controller.abort()
  await assert.rejects(loadAttachmentPreview(row, controller), { name: 'AbortError' })
  assert.equal(fetch.mock.callCount(), 1)
})

test('Content-Length, MIME, and actual streaming limits each cancel the body', async (t) => {
  for (const [headers, bytes] of [
    [{ 'content-length': String(MAX_PREVIEW_BYTES + 1) }, 1],
    [{ 'content-type': 'text/html' }, 1],
    [{ 'content-length': '2' }, MAX_THUMBNAIL_BYTES + 1],
  ]) {
    let cancelled = false
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(bytes)) },
      cancel() { cancelled = true },
    })
    t.mock.method(globalThis, 'fetch', async () => new Response(stream, { headers }))
    await assert.rejects(loadAttachmentPreview(png, { thumbnail: bytes > 1 }))
    assert.equal(cancelled, true)
  }
})

test('UTF-8 prefix is byte bounded and never splits a code point or drains the tail', async (t) => {
  const prefix = 'a'.repeat(MAX_TEXT_BYTES - 1)
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prefix))
      controller.enqueue(new TextEncoder().encode('şç'))
    },
    cancel() { cancelled = true },
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(stream))
  const result = await loadAttachmentPreview(row)
  assert.equal(result.text, prefix)
  assert.equal(result.truncated, true)
  assert.equal(cancelled, true)
  fetch.mock.mockImplementation(async () => new Response(prefix + 'b'))
  assert.equal((await loadAttachmentPreview(row)).truncated, false)
  for (const bytes of [[0xff], [1, 0], [0xc3]]) {
    fetch.mock.mockImplementation(async () => new Response(Uint8Array.from(bytes)))
    await assert.rejects(loadAttachmentPreview(row))
  }
})

test('CSV quotes, limits and literal formulas', () => {
  const parsed = parsePreviewCsv('a,b,c\r\n"one,two","a""b\nc",=1+1\r\n,,')
  assert.deepEqual(parsed, { rows: [['a', 'b', 'c'], ['one,two', 'a"b\nc', '=1+1'], ['', '', '']], truncated: false })
  assert.equal(parsePreviewCsv('a\n'.repeat(100)).truncated, false)
  const tall = parsePreviewCsv('a\n'.repeat(101))
  assert.equal(tall.truncated, true)
  assert.equal(tall.rows.length, 100)
  const wide = parsePreviewCsv('x,'.repeat(20) + 'hidden\nnext')
  assert.equal(wide.truncated, true)
  assert.equal(wide.rows[0].length, 20)
  assert.deepEqual(wide.rows[1], ['next'])
})

test('binary signatures and pixel limits are checked before creating display blobs', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new TextEncoder().encode('<html>')))
  const pdf = { ...row, filename: 'bill.pdf', content_type: 'application/pdf' }
  await assert.rejects(loadAttachmentPreview(pdf))
  await assert.rejects(loadAttachmentPreview(png))
  const header = Buffer.alloc(24)
  header.write('\x89PNG\r\n\x1a\n', 'latin1')
  header.write('IHDR', 12)
  header.writeUInt32BE(6000, 16)
  header.writeUInt32BE(4000, 20)
  fetch.mock.mockImplementation(async () => new Response(header))
  assert.equal((await loadAttachmentPreview(png)).blob.type, 'image/png')
  header.writeUInt32BE(4001, 20)
  await assert.rejects(loadAttachmentPreview(png))
  for (const [filename, content_type, signature] of [
    ['a.gif', 'image/gif', 'GIF89a\x01\x00\x01\x00'],
    ['a.webp', 'image/webp', 'RIFF0000WEBPVP8L0000\x2f0000'],
  ]) {
    const item = { ...row, filename, content_type }
    fetch.mock.mockImplementation(async () => new Response(Buffer.from(signature, 'latin1')))
    assert.equal((await loadAttachmentPreview(item)).blob.type, content_type)
    await assert.rejects(loadAttachmentPreview(png))
  }
})

test('the real demo route serves CSV, PDF and JPEG string part IDs entirely from local fixtures', async (t) => {
  const previous = globalThis.window
  globalThis.window = { location: { origin: 'https://guvercin-demo.invalid' }, fetch: () => assert.fail('network') }
  t.after(() => { globalThis.window = previous })
  installMockApi()
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith('file:')) {
      assert.ok(url.startsWith(new URL('../demo/files/', import.meta.url).href))
      return new Response(await readFile(new URL(url)))
    }
    return window.fetch(url, options)
  })
  assert.deepEqual((await listAttachments(2)).attachments, [])
  const { attachments } = await listAttachments(1)
  for (const [type, kind] of [['text/csv', 'csv'], ['application/pdf', 'pdf'], ['image/jpeg', 'image']]) {
    const attachment = attachments.find((item) => item.content_type === type)
    assert.match(attachment.attachment_id, /^\d+-\d+$/)
    const result = await loadAttachmentPreview(attachment)
    assert.equal(result.kind, kind)
    if (kind === 'csv') assert.deepEqual(result.rows[0], ['Team', 'Q3', 'Q4'])
    else assert.equal(result.blob.size, attachment.size_bytes)
  }
})

test('already available inline bytes need no cache or guessed generation', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('no fetch expected'))
  const text = 'Ö'.repeat(MAX_TEXT_BYTES)
  const inline = { filename: 'notes.md', content_type: 'text/markdown', size: Buffer.byteLength(text),
    data_base64: Buffer.from(text).toString('base64') }
  const result = await loadAttachmentPreview(inline)
  assert.equal(result.truncated, true)
  assert.equal(result.text, text.slice(0, MAX_TEXT_BYTES / 2))
  await assert.rejects(loadAttachmentPreview({ ...inline, size: 1 }))
  assert.equal(fetch.mock.callCount(), 0)
})
