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
const { default: RulesEditor } = await import('./RulesEditor.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

const rule = (id, position, extra) => ({
  id, position, name: `Rule ${id}`, enabled: true, expression: `from:${id}`,
  actions: [{ type: 'star' }], stop_processing: false, created_at: '', ...extra,
})

async function mount(t, confirmed = true) {
  const { window } = new JSDOM('<div id="root"></div>')
  const old = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(window, { confirm: () => confirmed })
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const calls = []
  globalThis.fetch = async (url, options) => {
    const { pathname } = new URL(url)
    calls.push([options.method, pathname, options.body && JSON.parse(options.body)])
    if (pathname.endsWith('/preview')) {
      return Response.json({ scanned: 3, matches: [{ uid: '9', subject: 'Big offer', sender_address: 'a@b.c' }] })
    }
    return Response.json(options.method === 'GET' ? [rule(1, 0), rule(2, 5)] : {})
  }
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, old)
  })
  await act(async () => root.render(createElement(I18nextProvider, { i18n },
    createElement(RulesEditor, { accountId: 7 }))))
  const $ = (selector) => window.document.querySelector(selector)
  const click = (selector) => act(async () => $(selector).click())
  const type = (selector, value) => act(async () => {
    const input = $(selector)
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const changes = () => calls.filter(([method]) => method !== 'GET')
  return { window, calls, changes, $, click, type }
}

test('lists rules and replaces a rule to toggle it', async (t) => {
  const { window, calls, changes, click } = await mount(t)
  assert.deepEqual(calls[0].slice(0, 2), ['GET', '/api/rules/7'])
  assert.match(window.document.body.textContent, /Rule 1.*Rule 2/)
  await click('[aria-label="Enable Rule 1"]')
  const [method, path, body] = changes()[0]
  assert.deepEqual([method, path], ['PUT', '/api/rules/7/1'])
  assert.equal(body.enabled, false)
  assert.equal(body.expression, 'from:1')
  assert.equal(calls.at(-1)[0], 'GET')
})

test('reordering renumbers the positions', async (t) => {
  const { changes, click } = await mount(t)
  await click('[aria-label="Move Rule 2 up"]')
  assert.deepEqual(changes().map(([, path, body]) => [path, body.position]),
    [['/api/rules/7/2', 0], ['/api/rules/7/1', 1]])
})

test('creates and previews a new rule', async (t) => {
  const { window, changes, $, click, type } = await mount(t)
  assert.equal($('[type="submit"]').disabled, true)
  await type('[name="name"]', 'Offers')
  await type('[name="expression"]', 'subject:offer')
  await click('[data-do="preview-draft"]')
  assert.match(window.document.body.textContent, /1 of 3 inbox messages match/)
  assert.match(window.document.body.textContent, /Big offer/)
  assert.equal(changes()[0][1], '/api/rules/7/preview')
  assert.equal(changes()[0][2].rule.expression, 'subject:offer')
  await click('[type="submit"]')
  const [method, path, body] = changes()[1]
  assert.deepEqual([method, path], ['POST', '/api/rules/7'])
  assert.deepEqual(body.actions, [{ type: 'mark_read' }])
  assert.equal($('[name="name"]').value, '')
})

test('a rule is deleted only after confirmation', async (t) => {
  const refused = await mount(t, false)
  await refused.click('[data-do="delete"]')
  assert.deepEqual(refused.changes(), [])
})

test('a confirmed delete reaches the backend', async (t) => {
  const { changes, click } = await mount(t)
  await click('[data-do="delete"]')
  assert.deepEqual(changes()[0].slice(0, 2), ['DELETE', '/api/rules/7/1'])
})
