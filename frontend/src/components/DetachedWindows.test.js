import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { clearNotifications, getNotifications } from '../utils/notify.js'
import { detachedComposeRecoveryKey } from '../utils/compose.js'

register('../../scripts/jsx-loader.mjs', import.meta.url)

const { default: DetachedMailWindow } = await import('../pages/DetachedMailWindow.jsx')
const { default: DetachedComposeWindow } = await import('../pages/DetachedComposeWindow.jsx')

function setupDom(t, { invokeImpl, fetchImpl } = {}) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  window.URL.createObjectURL = URL.createObjectURL.bind(URL)
  window.URL.revokeObjectURL = URL.revokeObjectURL.bind(URL)
  window.close = t.mock.fn()
  if (invokeImpl) {
    window.__TAURI_INTERNALS__ = { invoke: invokeImpl }
  }
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    HTMLElement: window.HTMLElement,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  if (fetchImpl) globalThis.fetch = fetchImpl
  clearNotifications()

  const rootEl = window.document.querySelector('#root')
  const root = createRoot(rootEl)
  t.after(() => {
    act(() => root.unmount())
    clearNotifications()
    window.close()
    Object.assign(globalThis, oldGlobals)
  })
  return { window, root, rootEl }
}

test('DetachedMailWindow mounts without TDZ error and reports base64 attachment download errors via notify', async (t) => {
  const payload = {
    accountId: 7,
    accountEmail: 'user@example.test',
    mailbox: 'INBOX',
    preferOffline: true,
    mail: {
      id: '99',
      mailbox: 'INBOX',
      uid_validity: 5,
      subject: 'Detached Subject',
      address: 'sender@example.test',
      seen: true,
    },
    mailContent: {
      subject: 'Detached Subject',
      plain_body: 'Hello detached',
      attachments: [
        {
          id: 'att-1',
          filename: 'broken.txt',
          content_type: 'text/plain',
          size: 12,
          data_base64: '%%%not-valid-base64%%%',
        },
      ],
    },
  }

  const originalConsoleError = console.error
  console.error = () => {}
  t.after(() => { console.error = originalConsoleError })

  const { root, rootEl } = setupDom(t, {
    invokeImpl: async (cmd) => {
      if (cmd === 'get_mail_window_data') return JSON.stringify(payload)
      return null
    },
    fetchImpl: async () => new Response(JSON.stringify({ mailboxes: ['INBOX'], roles: {} }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  })

  await act(async () => {
    root.render(createElement(DetachedMailWindow, { initialLabel: 'mail-win-1' }))
    await new Promise((r) => setTimeout(r, 20))
  })

  assert.match(rootEl.textContent, /Detached Subject/)
  assert.match(rootEl.textContent, /broken\.txt/)

  const downloadBtn = [...rootEl.querySelectorAll('button')].find((b) => b.textContent === 'Download')
  assert.ok(downloadBtn)

  await act(async () => {
    downloadBtn.click()
    await Promise.resolve()
  })

  const items = getNotifications()
  assert.equal(items.length, 1)
  assert.equal(items[0].level, 'error')
  assert.match(items[0].message, /Failed to download attachment/i)
})

test('DetachedComposeWindow removes expired recovery drafts on load', async (t) => {
  const key = detachedComposeRecoveryKey('42')
  const { window, root } = setupDom(t, {
    invokeImpl: async (cmd) => {
      if (cmd === 'get_compose_window_data') {
        return JSON.stringify({
          accountId: '42',
          accountEmail: 'a@example.test',
          source: 'new',
          draft: { from: 'a@example.test', subject: '', plainBody: '' },
        })
      }
      return null
    },
    fetchImpl: async () => new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  })

  window.localStorage.setItem(key, JSON.stringify({
    savedAt: Date.now() - 8 * 86400000,
    draft: { subject: 'Expired draft', plainBody: 'Old body' },
  }))

  await act(async () => {
    root.render(createElement(DetachedComposeWindow, { initialLabel: 'compose-exp-1' }))
    await new Promise((r) => setTimeout(r, 30))
  })

  assert.equal(window.localStorage.getItem(key), null)
})
