import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  isAllowedAttachmentImagePath,
  loadMailImages,
  openEphemeralPeekUrl,
  openExternalUrl,
  sanitizeMailHtml,
  stripTrackingParams,
} from './externalLinks.js'

function withDom(cb) {
  const win = new JSDOM('<!doctype html><html><body></body></html>').window
  const oldDOMParser = global.DOMParser
  try {
    global.DOMParser = win.DOMParser
    cb()
  } finally {
    if (oldDOMParser === undefined) delete global.DOMParser
    else global.DOMParser = oldDOMParser
  }
}

const ALLOW = { remoteImages: 'auto' }

test('sanitizeMailHtml moves first srcset candidate to src when src is missing', () => {
  withDom(() => {
    const html = '<img srcset="https://example.com/a.jpg 1x, https://example.com/b.jpg 2x" loading="lazy">'
    const out = sanitizeMailHtml(html, ALLOW)
    assert.match(out, /src="https:\/\/example\.com\/a\.jpg"/)
    assert.doesNotMatch(out, /srcset=/)
    assert.doesNotMatch(out, /loading=/)
  })
})

test('sanitizeMailHtml ignores javascript: srcset candidates and removes srcset', () => {
  withDom(() => {
    const html = '<img srcset="javascript:alert(1), https://example.com/c.jpg 2x">'
    const out = sanitizeMailHtml(html, ALLOW)
    assert.doesNotMatch(out, /src="javascript:/)
    // srcset should be removed even if no src was produced
    assert.doesNotMatch(out, /srcset=/)
  })
})

test('remote images are withheld by default', () => {
  withDom(() => {
    const out = sanitizeMailHtml('<img src="https://tracker.example/pixel.gif">')
    // The live src is gone; only the parked copy remains.
    assert.doesNotMatch(out, /(?<!data-blocked-)src="https:\/\/tracker\.example/)
    assert.match(out, /data-blocked-src="https:\/\/tracker\.example\/pixel\.gif"/)
    assert.match(out, /data-blocked-remote="1"/)
  })
})

test('omitting the option withholds rather than loads', () => {
  withDom(() => {
    // A caller that forgets to pass the account preference must not leak.
    const out = sanitizeMailHtml('<img src="//tracker.example/pixel.gif">')
    assert.match(out, /data-blocked-src/)
  })
})

test('inline url() backgrounds and remote stylesheets are withheld too', () => {
  withDom(() => {
    const html = '<link rel="stylesheet" href="https://tracker.example/s.css">'
      + '<div style="background-image:url(https://tracker.example/bg.png);color:red">x</div>'
    const out = sanitizeMailHtml(html, { remoteImages: 'block' })
    assert.doesNotMatch(out, /tracker\.example\/s\.css/)
    // The live style attribute no longer reaches out; unrelated declarations
    // survive, and the original is parked for "load images".
    assert.match(out, /style="background-image:none;\s*color:red"/)
    assert.match(out, /data-blocked-style="background-image:url\(https:\/\/tracker\.example/)
  })
})

test('data: and cid: images are never withheld', () => {
  withDom(() => {
    const html = '<img src="cid:logo@1"><img src="data:image/gif;base64,R0lGOD">'
    const out = sanitizeMailHtml(html)
    assert.match(out, /src="cid:logo@1"/)
    assert.match(out, /src="data:image\/gif/)
    assert.doesNotMatch(out, /data-blocked-remote/)
  })
})

test('prompt mode adds a load-images bar, block mode does not', () => {
  withDom(() => {
    const html = '<img src="https://tracker.example/pixel.gif">'
    const prompt = sanitizeMailHtml(html, {
      remoteImages: 'prompt',
      labels: { blocked: 'Blocked here', load: 'Load them' },
    })
    assert.match(prompt, /__guvercin_remote_bar/)
    assert.match(prompt, /Blocked here/)
    assert.match(prompt, /Load them/)

    const blocked = sanitizeMailHtml(html, { remoteImages: 'block' })
    assert.doesNotMatch(blocked, /__guvercin_remote_bar/)
  })
})

test('allowing remote images leaves the document untouched', () => {
  withDom(() => {
    const out = sanitizeMailHtml('<img src="https://example.com/a.jpg">', ALLOW)
    assert.match(out, /src="https:\/\/example\.com\/a\.jpg"/)
    assert.doesNotMatch(out, /data-blocked/)
    assert.doesNotMatch(out, /__guvercin_remote_bar/)
  })
})

test('scripts the message brings with it are still removed in prompt mode', () => {
  withDom(() => {
    const html = '<script>steal()</script><img src="https://tracker.example/p.gif" onerror="steal()">'
    const out = sanitizeMailHtml(html, { remoteImages: 'prompt' })
    assert.doesNotMatch(out, /steal\(\)/)
  })
})


test('mail documents have a restrictive policy and no active navigation markup', () => {
  withDom(() => {
    const input = '<meta http-equiv="refresh" content="0;url=https://example.test/">'
      + '<base href="https://example.test/"><svg><animate attributeName="href"></animate></svg>'
      + '<a href="data:text/html,content">Unsafe link</a><a href="https://example.test/">Safe link</a>'
    const out = new DOMParser().parseFromString(sanitizeMailHtml(input), 'text/html')
    assert.equal(out.querySelector('base, svg, meta[http-equiv="refresh"]'), null)
    assert.equal(out.querySelector('a').hasAttribute('href'), false)
    assert.equal(out.querySelectorAll('a')[1].dataset.externalHref, 'https://example.test/')
    assert.match(out.querySelector('meta[http-equiv="Content-Security-Policy"]').content, /default-src 'none'/)
  })
})

test('cached inline attachments work with relative and legacy backend URLs while remote images are blocked', () => {
  withDom(() => {
    const path = '/api/offline/1/local-content/42/attachments/0?mailbox=INBOX&uid_validity=7'
    const html = `<img src="${path}"><img src="http://127.0.0.1:5000${path}">`
    const out = new DOMParser().parseFromString(
      sanitizeMailHtml(html, {
        accountId: 1,
        mailbox: 'INBOX',
        uid: '42',
        uidValidity: 7,
        attachments: [{ id: 0 }],
      }),
      'text/html',
    )
    assert.equal(out.images[1].getAttribute('data-guv-image'), path)
    assert.equal(out.images[0].getAttribute('data-guv-image'), path)
    assert.equal(out.images[0].getAttribute('src'), null)
    assert.equal(out.querySelector('[data-blocked-src]'), null)
  })
})

test('sanitizeMailHtml blocks cross-message attachment URLs while allowing same-message CID attachments', () => {
  withDom(() => {
    const scope = {
      accountId: 1,
      mailbox: 'Sent',
      uid: '42',
      uidValidity: 7,
      attachments: [{ id: 0 }, { id: 1 }],
      remoteImages: 'auto',
    }
    const sameOffline = '/api/offline/1/local-content/42/attachments/0?mailbox=Sent&uid_validity=7'
    const sameOnline = '/api/mail/1/content/42/attachments/1?mailbox=Sent&uid_validity=7'
    const blockedUrls = [
      '/api/offline/1/local-content/999/attachments/0?mailbox=Sent&uid_validity=7',
      '/api/offline/1/local-content/42/attachments/0?mailbox=INBOX&uid_validity=7',
      '/api/offline/1/local-content/42/attachments/0?mailbox=Sent&uid_validity=8',
      '/api/offline/1/local-content/42/attachments/0?mailbox=Sent',
      '/api/offline/1/local-content/42/attachments/9?mailbox=Sent&uid_validity=7',
      '/api/offline/2/local-content/42/attachments/0?mailbox=Sent&uid_validity=7',
      'http://127.0.0.1:5000/api/offline/1/local-content/999/attachments/0?mailbox=Sent&uid_validity=7',
      '/api/offline/1/inline-assets/other-message-asset',
      '/api/offline/1/local-raw/42?mailbox=Sent&uid_validity=7',
    ]
    const html = [sameOffline, sameOnline, ...blockedUrls]
      .map((url) => `<img src="${url}">`)
      .join('')

    const out = new DOMParser().parseFromString(sanitizeMailHtml(html, scope), 'text/html')
    const imgs = Array.from(out.images)
    assert.equal(imgs[0].getAttribute('data-guv-image'), sameOffline)
    assert.equal(imgs[1].getAttribute('data-guv-image'), sameOnline)

    for (let i = 2; i < imgs.length; i += 1) {
      assert.equal(imgs[i].getAttribute('data-guv-image'), null, `should block ${blockedUrls[i - 2]}`)
      assert.equal(imgs[i].getAttribute('src'), null, `should strip src for ${blockedUrls[i - 2]}`)
      assert.equal(imgs[i].getAttribute('data-blocked-src'), null, `should not park ${blockedUrls[i - 2]}`)
    }
  })
})

test('sanitizeMailHtml fails closed on local attachment URLs when message scope is omitted', () => {
  withDom(() => {
    const path = '/api/offline/1/local-content/42/attachments/0?mailbox=INBOX&uid_validity=7'
    const out = new DOMParser().parseFromString(
      sanitizeMailHtml(`<img src="${path}">`, { accountId: 1 }),
      'text/html',
    )
    assert.equal(out.images[0].getAttribute('data-guv-image'), null)
    assert.equal(out.images[0].getAttribute('src'), null)
  })
})

test('loadMailImages only fetches attachment URLs matching the open message scope', async () => {
  const win = new JSDOM('<!doctype html><html><body></body></html>').window
  const oldFetch = global.fetch
  const oldFileReader = global.FileReader
  const requested = []
  global.fetch = async (url) => {
    requested.push(String(url))
    return { ok: false }
  }
  global.FileReader = win.FileReader
  try {
    const same = '/api/offline/1/local-content/42/attachments/0?mailbox=Sent&uid_validity=7'
    const crossUid = '/api/offline/1/local-content/99/attachments/0?mailbox=Sent&uid_validity=7'
    const crossMailbox = '/api/offline/1/local-content/42/attachments/0?mailbox=INBOX&uid_validity=7'
    const rawEndpoint = '/api/offline/1/local-raw/42?mailbox=Sent&uid_validity=7'
    win.document.body.innerHTML = [same, crossUid, crossMailbox, rawEndpoint]
      .map((path) => `<img data-guv-image="${path}">`)
      .join('')

    await loadMailImages(win.document, {
      accountId: 1,
      mailbox: 'Sent',
      uid: '42',
      uidValidity: 7,
      attachments: [{ id: 0 }],
    })

    assert.equal(requested.length, 1)
    assert.ok(requested[0].endsWith(same))
    assert.equal(isAllowedAttachmentImagePath(same, { accountId: 1, mailbox: 'Sent', uid: '42', uidValidity: 7, attachments: [{ id: 0 }] }), true)
    assert.equal(isAllowedAttachmentImagePath(crossUid, { accountId: 1, mailbox: 'Sent', uid: '42', uidValidity: 7, attachments: [{ id: 0 }] }), false)
  } finally {
    if (oldFetch === undefined) delete global.fetch
    else global.fetch = oldFetch
    if (oldFileReader === undefined) delete global.FileReader
    else global.FileReader = oldFileReader
  }
})

test('stripTrackingParams removes every known tracking parameter', () => {
  const names = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_anything', 'fbclid', 'gclid',
    'dclid', 'msclkid', 'mc_cid', 'mc_eid', 'igshid', '_hsenc', '_hsmi', 'vero_id',
    'oly_enc_id', 'oly_anon_id']
  for (const name of names) {
    assert.equal(stripTrackingParams(`https://example.com/p?${name}=1`), 'https://example.com/p', name)
  }
})

test('stripTrackingParams keeps other parameters and fragments as written', () => {
  const cases = [
    ['https://e.com/?id=7&utm_source=a&q=a+b%20c#top', 'https://e.com/?id=7&q=a+b%20c#top'],
    ['https://e.com/?UTM_Source=a&FBCLID=b&ok', 'https://e.com/?ok'],
    ['https://e.com/?utm%5Fsource=a&x=', 'https://e.com/?x='],
    ['https://e.com/?tag=1&tag=2&gclid=3', 'https://e.com/?tag=1&tag=2'],
    ['https://e.com/?next=https%3A%2F%2Ff.com%2F%3Futm_source%3Da', 'https://e.com/?next=https%3A%2F%2Ff.com%2F%3Futm_source%3Da'],
    ['//e.com/a?fbclid=1#x?utm_source=2', '//e.com/a#x?utm_source=2'],
    ['https://e.com/#/route?utm_source=a', 'https://e.com/#/route?utm_source=a'],
  ]
  for (const [input, expected] of cases) assert.equal(stripTrackingParams(input), expected, input)
})

test('stripTrackingParams leaves clean, similar-looking and non-web values alone', () => {
  for (const value of [
    'https://e.com', 'https://e.com/?', 'https://e.com/?utm=1&myfbclid=2&gclid_x=3',
    'https://e.com/?%E0%A4%A=1', 'mailto:a@e.com?subject=utm_source', 'tel:+901234', '', null, undefined,
  ]) assert.equal(stripTrackingParams(value), value)
})

test('sanitizeMailHtml strips tracking from anchors and button-style links', () => {
  withDom(() => {
    const out = sanitizeMailHtml(
      '<a href="https://e.com/a?id=1&amp;utm_source=n#s">a</a>'
      + '<div data-url="https://e.com/b?mc_eid=2">b</div>'
      + '<button onclick="location.href=\'https://e.com/c?fbclid=3\'">c</button>')
    const doc = new DOMParser().parseFromString(out, 'text/html')
    assert.deepEqual(
      Array.from(doc.querySelectorAll('[data-external-href]'), (el) => el.getAttribute('data-external-href')),
      ['https://e.com/a?id=1#s', 'https://e.com/b', 'https://e.com/c'])
  })
})

test('openExternalUrl opens the cleaned address', async () => {
  const oldWindow = global.window
  const opened = []
  global.window = { open: (url) => opened.push(url) }
  try {
    await openExternalUrl('www.example.com/?v=1&utm_medium=mail')
    await openExternalUrl('https://www.example.com/?v=1&utm_medium=mail', { preserveUrl: true })
    assert.deepEqual(opened, ['https://www.example.com/?v=1', 'https://www.example.com/?v=1&utm_medium=mail'])
  } finally {
    if (oldWindow === undefined) delete global.window
    else global.window = oldWindow
  }
})

function installPeekWindow(t, native) {
  const oldWindow = global.window
  t.after(() => {
    if (oldWindow === undefined) delete global.window
    else global.window = oldWindow
  })
  const open = t.mock.fn()
  const invoke = t.mock.fn(async () => {})
  global.window = { open, __TAURI_INTERNALS__: native ? { invoke } : undefined }
  return { open, invoke }
}

test('peek sends only the cleaned target to the native command', async (t) => {
  const { open, invoke } = installPeekWindow(t, true)
  const url = 'https://example.com/?utm%5Fsource=a&x=%2f&UTM_medium=b&fbclid=c&gbraid=d#top'
  assert.equal(await openEphemeralPeekUrl(url), true)
  assert.equal(invoke.mock.callCount(), 1)
  assert.deepEqual(invoke.mock.calls[0].arguments.slice(0, 2), [
    'open_ephemeral_peek_window', { url: 'https://example.com/?x=%2f#top' },
  ])
  assert.equal(open.mock.callCount(), 0)
})

test('peek never falls back to a normal browser when native access fails', async (t) => {
  const { open, invoke } = installPeekWindow(t, true)
  invoke.mock.mockImplementation(async () => { throw new Error('denied') })
  assert.equal(await openEphemeralPeekUrl('https://example.com'), false)
  assert.equal(invoke.mock.callCount(), 1)
  assert.equal(open.mock.callCount(), 0)
})

test('web peek strips tracking and isolates the new tab from the opener and referrer', async (t) => {
  const { open } = installPeekWindow(t, false)
  for (const base of ['http://example.com', 'https://8.8.8.8', 'https://[2606:4700:4700::1111]']) {
    assert.equal(await openEphemeralPeekUrl(base + '/?gclid=1&q=a+b%20c#top'), true)
    assert.deepEqual(open.mock.calls.at(-1).arguments, [
      base + '/?q=a+b%20c#top', '_blank', 'noopener,noreferrer',
    ])
  }
  assert.equal(open.mock.callCount(), 3)
})

for (const native of [true, false]) {
  test('peek rejects malformed, non-web and non-public targets in ' + (native ? 'Tauri' : 'web'), async (t) => {
    const { open, invoke } = installPeekWindow(t, native)
    for (const url of [
      null, undefined, '', 'www.example.com', '//example.com', 'https:example.com',
      'https:///example.com', 'https://', 'http://[bad]', 'http://example.com:99999',
      'https://example.com\n', 'https://example.com\\@other.example', 'https://@example.com',
      'https://user:pass@example.com/', 'file:///etc/passwd', 'javascript:alert(1)',
      'data:text/html,x', 'asset://localhost', 'tauri://localhost', 'mailto:a@example.com', 'tel:1',
      'http://LOCALHOST.', 'http://tauri.localhost', 'http://printer.local', 'http://intranet',
      'https://metadata.google.internal', 'http://localhost%2e', 'http://127.0.0.1:5500/api',
      'http://127.1', 'http://2130706433', 'http://0x7f000001', 'http://0177.0.0.1',
      'http://0.0.0.0', 'http://10.2.3.4', 'http://100.64.0.1', 'http://169.254.169.254',
      'http://172.16.0.1', 'http://172.31.255.255', 'http://192.168.1.1', 'http://224.0.0.1',
      'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://[fe80::1]', 'http://[fd00::1]',
      'http://[2002:7f00:1::]', 'http://[2001:db8::1]',
    ]) {
      assert.equal(await openEphemeralPeekUrl(url), false, String(url))
    }
    assert.equal(invoke.mock.callCount(), 0)
    assert.equal(open.mock.callCount(), 0)
  })
}
