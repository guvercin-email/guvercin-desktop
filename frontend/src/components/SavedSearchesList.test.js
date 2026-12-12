import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'

// react-dom looks for a DOM once, at import time; without one it ignores typing.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: SavedSearchesList } = await import('./SavedSearchesList.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

async function mount(t, { confirmed = true, currentQuery, failSave = false } = {}) {
  const { window } = new JSDOM('<div id="root"></div>')
  const old = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(window, { confirm: () => confirmed })
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  let stored = [{ id: 1, name: 'Unread', query: { readStatus: 'unread' } }]
  const changes = []
  globalThis.fetch = async (url, options) => {
    const { pathname } = new URL(url)
    if (options.method === 'GET') return Response.json(stored)
    const body = options.body && JSON.parse(options.body)
    changes.push([options.method, pathname, body])
    if (options.method === 'DELETE') stored = []
    else if (failSave) return Response.json({ message: 'A saved search with this name exists.' }, { status: 400 })
    else stored = [...stored, { id: 2, ...body }]
    return Response.json({})
  }
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, old)
  })
  const applied = []
  await act(async () => root.render(createElement(I18nextProvider, { i18n },
    createElement(SavedSearchesList, { accountId: 7, currentQuery, onApply: (query) => applied.push(query) }))))
  const $ = (selector) => window.document.querySelector(selector)
  const click = (selector) => act(async () => $(selector).click())
  const type = (value) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call($('input'), value)
    $('input').dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  return { window, changes, applied, $, click, type, text: () => window.document.body.textContent }
}

test('lists saved searches and applies the clicked one', async (t) => {
  const { applied, click, $, text } = await mount(t)
  assert.match(text(), /Unread/)
  await click('.saved-searches__apply')
  assert.deepEqual(applied, [{ readStatus: 'unread' }])
  assert.equal($('form'), null)
})

test('saves the current search under a trimmed name', async (t) => {
  const currentQuery = { keywords: 'from:ayse' }
  const { changes, click, type, $, text } = await mount(t, { currentQuery })
  assert.equal($('[type="submit"]').disabled, true)
  await type('  Ayse  ')
  await click('[type="submit"]')
  assert.deepEqual(changes, [['POST', '/api/saved-searches/7', { name: 'Ayse', query: currentQuery }]])
  assert.match(text(), /Ayse/)
  assert.equal($('input').value, '')
})

test('keeps the name and shows why saving failed', async (t) => {
  const { click, type, $ } = await mount(t, { currentQuery: {}, failSave: true })
  await type('Unread')
  await click('[type="submit"]')
  assert.match($('[role="alert"]').textContent, /name exists/)
  assert.equal($('input').value, 'Unread')
})

test('deletes only after confirmation', async (t) => {
  const refused = await mount(t, { confirmed: false })
  await refused.click('.saved-searches__delete')
  assert.deepEqual(refused.changes, [])
})

test('a confirmed delete removes the search', async (t) => {
  const { changes, click, text } = await mount(t)
  await click('.saved-searches__delete')
  assert.deepEqual(changes, [['DELETE', '/api/saved-searches/7/1', undefined]])
  assert.match(text(), /No saved searches/)
})
