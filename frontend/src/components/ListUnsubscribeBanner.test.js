import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: ListUnsubscribeBanner } = await import('./ListUnsubscribeBanner.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

function mount(t, unsubscribe) {
  const { window } = new JSDOM('<div id="root"></div>')
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
  })
  act(() => root.render(createElement(I18nextProvider, { i18n },
    createElement(ListUnsubscribeBanner, { unsubscribe }))))
  return window
}

test('one-click unsubscribe POSTs to the local API only after the button is clicked', async (t) => {
  const url = 'https://example.com/unsubscribe?token=private'
  const window = mount(t, { url, one_click: true })
  const calls = []
  globalThis.fetch = async (path, options) => {
    calls.push([path, options.method, JSON.parse(options.body)])
    return { ok: true }
  }
  assert.equal(calls.length, 0)
  assert.match(window.document.body.textContent, /example\.com/)
  assert.doesNotMatch(window.document.body.textContent, /token=private/)
  await act(async () => window.document.querySelector('button').click())
  assert.equal(calls.length, 1)
  assert.equal(new URL(calls[0][0]).pathname, '/api/mail/list-unsubscribe')
  assert.deepEqual(calls[0].slice(1), ['POST', { url }])
  assert.match(window.document.querySelector('[role="status"]').textContent, /request accepted/)
})

test('manual unsubscribe opens the mailto URL only after confirmation', (t) => {
  const url = 'mailto:list@example.com?subject=unsubscribe'
  const window = mount(t, { url, one_click: false })
  const opened = []
  window.open = (target) => opened.push(target)
  act(() => window.document.querySelector('button').click())
  assert.deepEqual(opened, [])
  const confirm = window.document.querySelector('button')
  assert.equal(confirm.textContent, 'Open link')
  act(() => confirm.click())
  assert.deepEqual(opened, [url])
})

test('unsafe unsubscribe schemes have no action', (t) => {
  const window = mount(t, { url: 'javascript:alert(1)', one_click: true })
  assert.equal(window.document.querySelector('button'), null)
})
