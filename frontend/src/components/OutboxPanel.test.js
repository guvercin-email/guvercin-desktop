import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

register('../../scripts/jsx-loader.mjs', import.meta.url)

const { default: OutboxPanel } = await import('./OutboxPanel.jsx')

function setupDom(t) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const rootEl = window.document.querySelector('#root')
  const root = createRoot(rootEl)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
  })
  return { root, rootEl }
}

test('OutboxPanel drops late-resolving items from previous account after account switch', async (t) => {
  let resolveAccount1
  const account1Promise = new Promise((resolve) => { resolveAccount1 = resolve })

  const api = {
    listOutboxItems: async (accountId) => {
      if (accountId === '1') return account1Promise
      return [{ id: 20, subject: 'Account 2 Outbox Msg', recipients: 'b@two.test', status: 'pending', attempt_count: 0 }]
    },
    retryOutboxItem: async () => ({}),
    retryFailedOutboxItems: async () => ({}),
    cancelScheduledSend: async () => ({}),
    deleteOutboxItem: async () => ({}),
  }

  const { root, rootEl } = setupDom(t)

  await act(async () => {
    root.render(createElement(OutboxPanel, { accountId: '1', api }))
    await new Promise((r) => setTimeout(r, 15))
  })

  await act(async () => {
    root.render(createElement(OutboxPanel, { accountId: '2', api }))
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.match(rootEl.textContent, /Account 2 Outbox Msg/)

  await act(async () => {
    resolveAccount1([{ id: 10, subject: 'Stale Account 1 Msg', recipients: 'a@one.test', status: 'pending', attempt_count: 0 }])
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.match(rootEl.textContent, /Account 2 Outbox Msg/)
  assert.doesNotMatch(rootEl.textContent, /Stale Account 1 Msg/)
})
