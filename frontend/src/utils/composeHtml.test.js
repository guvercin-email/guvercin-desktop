import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  buildComposePreviewCsp,
  buildComposePreviewDocument,
  htmlToPlainText,
  sanitizeComposeHtml,
  seedHtmlFromPlainText,
} from './composeHtml.js'

function createWindow() {
  return new JSDOM('<!doctype html><html><body></body></html>').window
}

test('seedHtmlFromPlainText preserves paragraphs and line breaks', () => {
  const seeded = seedHtmlFromPlainText('hello\nworld\n\nsecond')
  assert.equal(seeded, '<p>hello<br>world</p>\n<p>second</p>')
})

test('sanitizeComposeHtml removes active content and unsafe urls', () => {
  const win = createWindow()
  const sanitized = sanitizeComposeHtml(
    '<p onclick="alert(1)">Hi</p><script>alert(1)</script><img src="javascript:alert(1)"><img src="cid:ok">',
    win,
  )

  assert.equal(sanitized, '<p>Hi</p><img><img src="cid:ok">')
})

test('sanitizeComposeHtml preserves inline styles and remote images', () => {
  const win = createWindow()
  const sanitized = sanitizeComposeHtml(
    '<p style="color:red">Hello</p><img src="https://example.com/image.png">',
    win,
  )

  assert.match(sanitized, /style="color:\s*red;?"/)
  assert.match(sanitized, /src="https:\/\/example\.com\/image\.png"/)
})

test('htmlToPlainText converts sanitized html to text', () => {
  const win = createWindow()
  const plain = htmlToPlainText('<p>Hello<br>World</p>', win)
  assert.equal(plain, 'HelloWorld')
})

test('buildComposePreviewDocument wraps sanitized fragment in an html shell', () => {
  const win = createWindow()
  const preview = buildComposePreviewDocument('<script>x</script><p>Safe</p>', win)
  assert.match(preview, /<!DOCTYPE html>/)
  assert.match(preview, /<p>Safe<\/p>/)
  assert.doesNotMatch(preview, /<script>/)
})

test('buildComposePreviewDocument injects a strict CSP and no-referrer meta first in <head>', () => {
  const win = createWindow()
  const preview = buildComposePreviewDocument('<p>Hi</p><img src="https://tracker.example/p.gif">', win)
  const doc = new JSDOM(preview).window.document
  const metas = Array.from(doc.head.querySelectorAll('meta'))
  assert.equal(metas[0].getAttribute('http-equiv'), 'Content-Security-Policy')
  const csp = metas[0].getAttribute('content')
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /img-src 'self' data: blob: cid:(;|$)/)
  assert.doesNotMatch(csp, /https?:/)
  assert.match(csp, /script-src 'none'/)
  assert.match(csp, /connect-src 'none'/)
  assert.match(csp, /base-uri 'none'/)
  const referrer = doc.head.querySelector('meta[name="referrer"]')
  assert.equal(referrer?.getAttribute('content'), 'no-referrer')
})

test('buildComposePreviewCsp only allows remote images when opted in', () => {
  assert.doesNotMatch(buildComposePreviewCsp(), /https:/)
  assert.match(buildComposePreviewCsp({ allowRemoteImages: true }), /img-src [^;]*https:/)
  assert.doesNotMatch(buildComposePreviewCsp({ allowRemoteImages: true }), /style-src [^;]*https:/)
})

test('preview CSP is not part of the outgoing sanitized HTML', () => {
  const win = createWindow()
  const outgoing = sanitizeComposeHtml(
    '<meta http-equiv="Content-Security-Policy" content="x"><p>Body</p><img src="https://example.com/a.png">',
    win,
  )
  assert.doesNotMatch(outgoing, /Content-Security-Policy|referrer/i)
  assert.match(outgoing, /src="https:\/\/example\.com\/a\.png"/)
})
