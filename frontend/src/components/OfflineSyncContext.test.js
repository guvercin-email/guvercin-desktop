import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { OPEN_MAIL_DEEPLINK } from '../utils/multiAccountNotifications.js'

register('../../scripts/jsx-loader.mjs', import.meta.url)

const { OfflineSyncProvider, useOfflineSync } = await import('../context/OfflineSyncContext.jsx')

function StatusProbe({ onValue }) {
  const ctx = useOfflineSync()
  onValue(ctx)
  return null
}

test('OfflineSyncProvider handles numeric accountId in deeplink and resets queue/sync state on account switch', async (t) => {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/dashboard',
  })
  Object.defineProperty(window.document, 'hidden', { value: false, configurable: true })
  window.localStorage.setItem('current_account_id', '1')
  window.sessionStorage.setItem('guvercin_active_account_id', '1')

  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  let openedContentRequests = 0
  let blockAccount2Status = true
  let latestCtx = null

  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url) => {
      const s = String(url)
      if (s.includes('/api/auth/accounts')) {
        return new Response(JSON.stringify({
          accounts: [
            { account_id: 1, email_address: 'one@example.test' },
            { account_id: 2, email_address: 'two@example.test' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (s.includes('/api/offline/1/status')) {
        return new Response(JSON.stringify({
          backend_reachable: true,
          imap_reachable: true,
          smtp_reachable: true,
          sync_state: 'syncing',
          queue_depth: 5,
          last_sync_at: '2026-01-01T00:00:00Z',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (s.includes('/api/offline/2/status') && blockAccount2Status) {
        return new Promise(() => {})
      }
      if (s.includes('/api/offline/1/local-content/42')) {
        openedContentRequests += 1
        return new Response(JSON.stringify({
          subject: 'Deep Link Subject',
          from_address: 'alice@example.test',
          plain_body: 'Hello from notification',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (s.includes('/mailbox-counts')) {
        return new Response(JSON.stringify({ counts: { INBOX: { unread: 2, total: 10 } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ mails: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })

  const rootEl = window.document.querySelector('#root')
  const root = createRoot(rootEl)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(StatusProbe, { onValue: (v) => { latestCtx = v } })))
    await new Promise((r) => setTimeout(r, 30))
  })

  assert.equal(latestCtx.queueDepth, 5)
  assert.equal(latestCtx.lastSyncAt, '2026-01-01T00:00:00Z')
  assert.equal(latestCtx.syncState, 'syncing')

  // Dispatch deeplink with numeric accountId: 1 (accounts map is string-keyed)
  await act(async () => {
    window.dispatchEvent(new window.CustomEvent(OPEN_MAIL_DEEPLINK, {
      detail: { accountId: 1, mailbox: 'INBOX', uid: '42', uidValidity: 9 },
    }))
    await new Promise((r) => setTimeout(r, 30))
  })
  assert.equal(openedContentRequests, 1)
  assert.match(rootEl.textContent, /Deep Link Subject/)

  // Switch to account 2 whose status request hasn't resolved yet; stale account 1 metrics must reset
  await act(async () => {
    window.dispatchEvent(new window.CustomEvent('guvercin-account-session-changed', {
      detail: { accountId: 2 },
    }))
    await new Promise((r) => setTimeout(r, 10))
  })

  assert.equal(latestCtx.queueDepth, 0)
  assert.equal(latestCtx.lastSyncAt, null)
  assert.equal(latestCtx.syncState, 'idle')
})
