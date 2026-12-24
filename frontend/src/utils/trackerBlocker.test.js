import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { blockMailTrackers } from './trackerBlocker.js'

function analyze(html) {
  const dom = new JSDOM(html)
  try {
    const { blockedTrackerCount, images } = blockMailTrackers(dom.window.document)
    return { blockedTrackerCount, sources: images.map(({ src }) => src), html: dom.serialize() }
  } finally {
    dom.window.close()
  }
}

test('blocks remote pixels with absolute dimensions from attributes or inline styles', () => {
  const result = analyze(
    '<img src="https://example.test/one" width="1" height="1">' +
    '<img src="//example.test/two" style="width:.5px; height:0">' +
    '<img src="https://example.test/three" width="80" height="90" style="width:1px;height:1px">' +
    '<input type="IMAGE" src="https://example.test/four" width="1" height="1">',
  )
  assert.equal(result.blockedTrackerCount, 4)
  assert.deepEqual(result.sources, [])
  assert.doesNotMatch(result.html, /example\.test/)
})

test('preserves local spacers, normal icons and uncertain dimensions', () => {
  const result = analyze(
    '<img src="cid:small" width="1" height="1">' +
    '<img src="data:image/gif;base64,AAAA" width="1" height="1">' +
    '<img src="http://127.0.0.1:8080/api/offline/1/local-content/1/attachments/1" width="1" height="1">' +
    '<img src="https://example.test/icon" width="1" height="20">' +
    '<img src="https://example.test/responsive" width="1" height="1" style="width:75%">' +
    '<img src="https://example.test/minimum" width="1" height="1" style="min-width:16px">' +
    '<img src="https://example.test/grid" width="1" height="1em">',
  )
  assert.equal(result.blockedTrackerCount, 0)
  assert.deepEqual(result.sources, [
    'cid:small', 'data:image/gif;base64,AAAA',
    'http://127.0.0.1:8080/api/offline/1/local-content/1/attachments/1', 'https://example.test/icon',
    'https://example.test/responsive', 'https://example.test/minimum', 'https://example.test/grid',
  ])
})

test('matches known tracking hosts and paths with correct domain boundaries', () => {
  const result = analyze(
    '<img src="//U1.CT.SENDGRID.NET./wf/open?UPN=1">' +
    '<img src="https://us2.list-manage.com/track/open.php?x=1">' +
    '<img src="https://r.superhuman.com/some-open" width="100">' +
    '<img src="https://mailtrack.io/trace/open">' +
    '<img src="https://branded.example.test/wf/open" hidden>' +
    '<img src="https://notct.sendgrid.net/logo.png">' +
    '<img src="https://ct.sendgrid.net.example.test/logo.png">' +
    '<img src="https://us2.list-manage.com/logo.png">' +
    '<img src="https://mailtrack.io/logo.png">' +
    '<img src="https://branded.example.test/wf/open">',
  )
  // The branded target occurs twice, so its hidden occurrence blocks both.
  assert.equal(result.blockedTrackerCount, 5)
  assert.deepEqual(result.sources, [
    'https://notct.sendgrid.net/logo.png', 'https://ct.sendgrid.net.example.test/logo.png',
    'https://us2.list-manage.com/logo.png', 'https://mailtrack.io/logo.png',
  ])
})

test('deduplicates normalized targets without conflating distinct queries', () => {
  const result = analyze(
    '<img src="//EXAMPLE.test.:443/open?id=1#one" width="1" height="1">' +
    '<img src="https://example.test/open?id=1#two" width="200" height="200">' +
    '<img src="https://example.test/open?id=2" width="1" height="1">' +
    '<img src="https://example.test/open?id=3" width="200" height="200">',
  )
  assert.equal(result.blockedTrackerCount, 2)
  assert.deepEqual(result.sources, ['https://example.test/open?id=3'])
})

test('checks every srcset candidate and leaves only eligible fallback sources', () => {
  const result = analyze(
    '<picture><source srcset="https://ct.sendgrid.net/open 2x, https://example.test/wide 3x">' +
    '<img src="https://ct.sendgrid.net/open" srcset="https://example.test/photo 1x, https://t.yesware.com/open 2x"></picture>' +
    '<img srcset="data:image/gif;base64,AAAA 1x, https://r.superhuman.com/open 2x">' +
    '<img width="1" height="1" srcset="//example.test/pixel 1x, //example.test/pixel2 2x">',
  )
  assert.equal(result.blockedTrackerCount, 5)
  assert.deepEqual(result.sources, ['https://example.test/photo', 'data:image/gif;base64,AAAA'])
  assert.doesNotMatch(result.html, /\bsrc(?:set)?=/)
})
