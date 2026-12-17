import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

register('../../scripts/jsx-loader.mjs', import.meta.url)

const { OfflineSyncProvider } = await import('../context/OfflineSyncContext.jsx')
const { default: CalendarSection } = await import('./CalendarSection.jsx')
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
  return { window, root, rootEl }
}

test('CalendarSection drops late-resolving calendars from previous account after account switch', async (t) => {
  let resolveAccount1Cals
  const account1CalsPromise = new Promise((resolve) => { resolveAccount1Cals = resolve })

  const { root, rootEl } = setupDom(t, async (url) => {
    const s = String(url)
    if (s.includes('/api/calendar/1/calendars')) {
      const body = await account1CalsPromise
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/api/calendar/2/calendars')) {
      return new Response(JSON.stringify({
        calendars: [{ calendarId: 20, name: 'Work Cal 2', color: '#246bce', isVisible: true, isDefault: true, count: 0 }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/events')) {
      return new Response(JSON.stringify({ events: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/backend')) {
      return new Response(JSON.stringify({ backend: 'local' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(CalendarSection, { accountId: '1' })))
    await new Promise((r) => setTimeout(r, 15))
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(CalendarSection, { accountId: '2' })))
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.match(rootEl.textContent, /Work Cal 2/)

  await act(async () => {
    resolveAccount1Cals({
      calendars: [{ calendarId: 10, name: 'Stale Cal 1', color: '#2e7d32', isVisible: true, isDefault: true, count: 0 }],
    })
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.match(rootEl.textContent, /Work Cal 2/)
  assert.doesNotMatch(rootEl.textContent, /Stale Cal 1/)
})

test('ContactsSection handles suggestions fetch rejection and drops stale account contacts on switch', async (t) => {
  let resolveAccount1Contacts
  const account1ContactsPromise = new Promise((resolve) => { resolveAccount1Contacts = resolve })

  const { root, rootEl } = setupDom(t, async (url) => {
    const s = String(url)
    if (s.includes('/suggestions')) {
      throw new Error('Offline')
    }
    if (/\/api\/contacts\/1(\?|$)/.test(s)) {
      const body = await account1ContactsPromise
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (/\/api\/contacts\/2(\?|$)/.test(s)) {
      return new Response(JSON.stringify([
        { id: 2, card: { displayName: 'Bob Account Two', emails: [{ label: 'work', value: 'bob@two.test' }] } },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (s.includes('/lists')) {
      return new Response(JSON.stringify({ lists: [], total: 0, favorites: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (s.includes('/books')) {
      return new Response(JSON.stringify({ books: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(ContactsSection, { accountId: '1' })))
    await new Promise((r) => setTimeout(r, 15))
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(ContactsSection, { accountId: '2' })))
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.match(rootEl.textContent, /Bob Account Two/)

  await act(async () => {
    resolveAccount1Contacts([
      { id: 1, card: { displayName: 'Alice Stale One', emails: [{ label: 'work', value: 'alice@one.test' }] } },
    ])
    await new Promise((r) => setTimeout(r, 25))
  })
  assert.match(rootEl.textContent, /Bob Account Two/)
  assert.doesNotMatch(rootEl.textContent, /Alice Stale One/)
})
