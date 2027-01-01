import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

// react-dom looks for a DOM once, at import time.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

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

test('ContactsSection keeps lists and counts when switching to a CardDAV address book', async (t) => {
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const contactFetches = []
  const { root, rootEl } = setupDom(t, async (url) => {
    const s = String(url)
    if (s.includes('/suggestions')) return json([])
    if (s.includes('/lists')) return json({ lists: [{ list_id: 7, name: 'Team', count: 2 }], total: 5, favorites: 1 })
    if (s.includes('/address-books')) return json([{ href: '/dav/work/', name: 'Work book' }])
    if (/\/api\/contacts\/1(\?|$)/.test(s)) {
      contactFetches.push(s)
      return json([{ id: 1, card: { displayName: 'Ada Lovelace', emails: [] } }])
    }
    return json({})
  })

  await act(async () => {
    root.render(createElement(OfflineSyncProvider, null, createElement(ContactsSection, { accountId: '1' })))
    await new Promise((r) => setTimeout(r, 30))
  })
  const navText = () => Array.from(rootEl.querySelectorAll('.cs-nav-item')).map((el) => el.textContent.trim())
  assert.ok(navText().some((text) => /Team/.test(text)), `expected the Team list, got ${JSON.stringify(navText())}`)
  const book = Array.from(rootEl.querySelectorAll('.cs-nav-item')).find((el) => /Work book/.test(el.textContent))
  assert.ok(book, 'the address book should be listed')

  await act(async () => {
    book.click()
    // A fixed delay is too short on a busy machine.
    const deadline = Date.now() + 5000
    do await new Promise((r) => setTimeout(r, 30))
    while (!/address_?[bB]ook=/.test(contactFetches.at(-1)) && Date.now() < deadline)
  })
  assert.ok(book.classList.contains('active'))
  assert.match(contactFetches.at(-1), /address_?[bB]ook=/)
  assert.ok(navText().some((text) => /Team/.test(text)), 'the account lists must stay visible')
  const allContacts = Array.from(rootEl.querySelectorAll('.cs-nav-item')).find((el) => /All contacts/.test(el.textContent))
  assert.equal(allContacts.querySelector('.cs-nav-count').textContent, '5')
})

test('contact email check rejects obvious typos and accepts real addresses', async () => {
  const { isPlausibleContactEmail, invalidContactEmailIndexes } = await import('./ContactsSection.jsx')
  for (const good of ['ayla@example.com', ' priya.raman+work@mail.example.co.uk ', 'çağlar@örnek.com.tr', "o'neil@example.ie"]) {
    assert.equal(isPlausibleContactEmail(good), true, good)
  }
  for (const bad of ['a@@example.test', 'name@example', 'name@', '@example.com', 'name example@x.com',
    'name@example..com', 'name@.example.com', 'name@example.com.', 'Name <name@example.com>', 'a@b.c, d@e.f', 'mailto:a@b.co']) {
    assert.equal(isPlausibleContactEmail(bad), false, bad)
  }
  assert.deepEqual(invalidContactEmailIndexes({
    emails: [{ value: 'ok@example.com' }, { value: '' }, { value: '   ' }, { value: 'broken@@example.com' }, { value: 'x@y' }],
  }), [3, 4])
  assert.deepEqual(invalidContactEmailIndexes({}), [])
})
