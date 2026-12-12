import assert from 'node:assert/strict'
import { test } from 'node:test'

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
