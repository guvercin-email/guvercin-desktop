import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

register('../../scripts/jsx-loader.mjs', import.meta.url)

const { OfflineSyncProvider } = await import('../context/OfflineSyncContext.jsx')
const { default: ContactsSection } = await import('./ContactsSection.jsx')

function setupDom(t, fetchImpl) {
  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    HTMLElement: window.HTMLElement,
    fetch: fetchImpl,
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

test('ContactsSection groups non-ASCII Unicode names under their letter instead of #', async (t) => {
  const { root, rootEl } = setupDom(t, async (url) => {
    const s = String(url)
    if (s.includes('/suggestions')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (s.includes('/lists')) return new Response(JSON.stringify({ lists: [], total: 3, favorites: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (s.includes('/address-books')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (/\/api\/contacts\/1(\?|$)/.test(s)) {
      return new Response(JSON.stringify([
        { id: 1, card: { displayName: 'Özlem Kaya', emails: [{ label: 'work', value: 'ozlem@example.test' }] } },
        { id: 2, card: { displayName: 'Çağlar Demir', emails: [{ label: 'work', value: 'caglar@example.test' }] } },
        { id: 3, card: { displayName: '42 Support', emails: [{ label: 'work', value: '42@example.test' }] } },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(ContactsSection, { accountId: '1' })))
    await new Promise((r) => setTimeout(r, 30))
  })

  const groupHeads = Array.from(rootEl.querySelectorAll('.cs-group-head')).map((el) => el.textContent)
  assert.ok(groupHeads.includes('Ö'), `expected Ö group, got ${JSON.stringify(groupHeads)}`)
  assert.ok(groupHeads.includes('Ç'), `expected Ç group, got ${JSON.stringify(groupHeads)}`)
  assert.ok(groupHeads.includes('#'), `expected # group for numeric name, got ${JSON.stringify(groupHeads)}`)
})
