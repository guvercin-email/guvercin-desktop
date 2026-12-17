import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

test('API authentication stays in a header on the local backend', async (t) => {
  const originalWindow = globalThis.window
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  })

  globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => [23456, 'launch-key'] } }
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url: new URL(url), options })
    return new Response('ok')
  }

  const { apiFetch } = await import('./api.js')
  await apiFetch('/api/mail/1/proxy-image?url=https%3A%2F%2Fexample.test%2Fimage.png', {
    headers: { 'X-Example': 'request header' },
  })
  await apiFetch('https://example.test/api/health')

  const [local, external] = requests
  assert.equal(local.url.origin, 'http://127.0.0.1:23456')
  assert.equal(local.url.searchParams.get('_guv_token'), null)
  assert.equal(local.options.headers.get('Authorization'), 'Bearer launch-key')
  assert.equal(local.options.headers.get('X-Example'), 'request header')
  assert.equal(local.options.redirect, 'error')
  assert.equal(external.options.headers, undefined)
})

test('a native backend startup failure reaches callers without using the browser fallback', async (t) => {
  const originalWindow = globalThis.window
  const originalFetch = globalThis.fetch
  t.after(() => {
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
  })

  globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => { throw 'Database could not be opened' } } }
  const fetch = t.mock.fn()
  globalThis.fetch = fetch

  const { apiReady, apiFetch } = await import('./api.js?startup-failure')
  assert.equal((await apiReady).message, 'Database could not be opened')
  await assert.rejects(apiFetch('/api/auth/accounts'), { message: 'Database could not be opened' })
  assert.equal(fetch.mock.callCount(), 0)
})

test('download names discard traversal and BiDi controls and retain the final extension', async () => {
  const { sanitizeDownloadFilename } = await import('./api.js')
  assert.equal(sanitizeDownloadFilename(
    '../private\\..\\..rap\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069or\u0085\r\n.tar.gz. ',
  ), 'rapor.tar.gz')
  assert.equal(sanitizeDownloadFilename('C:\\folder\\Fatura; Şubat "son".pdf'), 'Fatura; Şubat _son_.pdf')
  for (const name of ['../..', 'C:\\folder\\', '\u202e\u2069\0']) {
    assert.equal(sanitizeDownloadFilename(name), 'attachment')
  }
})

test('Tauri API and Blob anchor downloads use the native picker and can be cancelled', async (t) => {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  const originalFetch = globalThis.fetch
  const { window } = new JSDOM('<a download="../a\u202e.pdf">Download</a>')
  window.URL.createObjectURL = URL.createObjectURL.bind(URL)
  window.URL.revokeObjectURL = URL.revokeObjectURL.bind(URL)
  const saves = []
  let finishAnchor
  const anchorDone = new Promise(resolve => { finishAnchor = resolve })
  window.__TAURI_INTERNALS__ = {
    invoke: async (command, args) => {
      if (command === 'get_backend_connection') return [23456, 'launch-key']
      saves.push([command, args])
      if (saves.length === 2) finishAnchor()
      return 'cancelled'
    },
  }
  const alert = t.mock.method(window, 'alert', () => {})
  globalThis.window = window
  globalThis.document = window.document
  globalThis.fetch = t.mock.fn(async () => new Response(Uint8Array.of(0, 255)))
  t.after(() => {
    window.close()
    globalThis.window = originalWindow
    globalThis.document = originalDocument
    globalThis.fetch = originalFetch
  })

  const { downloadApiFile } = await import('./api.js?native-download')
  assert.equal(await downloadApiFile('/api/attachments/1', '../a\u202e.pdf'), 'cancelled')
  const url = window.URL.createObjectURL(new Blob([Uint8Array.of(0, 255)]))
  const link = window.document.querySelector('a')
  link.href = url
  const click = new window.MouseEvent('click', { bubbles: true, cancelable: true })
  link.dispatchEvent(click)
  window.URL.revokeObjectURL(url)
  assert.equal(click.defaultPrevented, true)
  await anchorDone
  const expected = ['save_export_file', { suggestedName: 'a.pdf', bytes: [0, 255] }]
  assert.deepEqual(saves, [expected, expected])
  assert.equal(globalThis.fetch.mock.callCount(), 1)
  assert.equal(alert.mock.callCount(), 0)
})

test('Tauri Blob anchor download failures report via notify.error instead of window.alert', async (t) => {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  const originalConsoleError = console.error
  const { window } = new JSDOM('<a download="report.pdf">Download</a>')
  window.URL.createObjectURL = URL.createObjectURL.bind(URL)
  window.URL.revokeObjectURL = URL.revokeObjectURL.bind(URL)
  let finishFail
  const failDone = new Promise(resolve => { finishFail = resolve })
  window.__TAURI_INTERNALS__ = {
    invoke: async (command) => {
      if (command === 'get_backend_connection') return [23456, 'launch-key']
      queueMicrotask(finishFail)
      throw new Error('Disk is full')
    },
  }
  const alert = t.mock.method(window, 'alert', () => {})
  console.error = () => {}
  globalThis.window = window
  globalThis.document = window.document

  const { clearNotifications, getNotifications } = await import('./notify.js')
  clearNotifications()

  t.after(() => {
    clearNotifications()
    window.close()
    console.error = originalConsoleError
    globalThis.window = originalWindow
    globalThis.document = originalDocument
  })

  await import('./api.js?native-download-error')
  const url = window.URL.createObjectURL(new Blob([Uint8Array.of(1, 2, 3)]))
  const link = window.document.querySelector('a')
  link.href = url
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await failDone
  await new Promise(resolve => setTimeout(resolve, 10))

  assert.equal(alert.mock.callCount(), 0)
  const items = getNotifications()
  assert.equal(items.length, 1)
  assert.equal(items[0].level, 'error')
  assert.equal(items[0].message, 'Disk is full')
})
