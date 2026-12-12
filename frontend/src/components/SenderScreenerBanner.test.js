import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'
import { getSenderDecision, setSenderDecision } from '../utils/senderScreener.js'

// react-dom looks for a DOM once, at import time.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: SenderScreenerBanner } = await import('./SenderScreenerBanner.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

function mount(t, props, { writable = true } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const old = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  const store = new Map()
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        if (!writable) throw new Error('quota')
        store.set(key, value)
      },
    },
  })
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, { window: old.window, document: old.document, IS_REACT_ACT_ENVIRONMENT: old.act })
    if (old.localStorage) Object.defineProperty(globalThis, 'localStorage', old.localStorage)
    else delete globalThis.localStorage
  })
  const decisions = []
  const render = (next) => act(() => root.render(createElement(I18nextProvider, { i18n },
    createElement(SenderScreenerBanner, {
      accountId: 7, onDecision: (...args) => decisions.push(args), ...next,
    }))))
  render(props)
  const button = (decision) => window.document.querySelector(`[data-decision="${decision}"]`)
  return { window, decisions, render, button, text: () => window.document.body.textContent }
}

for (const decision of ['approved', 'blocked']) {
  test(`records that a sender is ${decision} and goes away`, (t) => {
    const { decisions, button, text } = mount(t, { sender: 'Alice <Alice@Example.com>' })
    assert.match(text(), /First message from alice@example\.com\..*Allow Sender.*Block Sender/)
    act(() => button(decision).click())
    assert.equal(getSenderDecision(7, 'alice@example.com'), decision)
    assert.deepEqual(decisions, [[decision, 'alice@example.com']])
    assert.equal(text(), '')
  })
}

test('stays hidden for decided, known and unusable senders', (t) => {
  const { render, text } = mount(t, { sender: 'not an address' })
  assert.equal(text(), '')
  render({ sender: 'bob@example.com', knownContacts: ['bob@example.com'] })
  assert.equal(text(), '')
  setSenderDecision(7, 'carol@example.com', 'blocked')
  render({ sender: 'carol@example.com' })
  assert.equal(text(), '')
  render({ sender: 'dave@example.com', accountId: null })
  assert.equal(text(), '')
})

test('says so, and reports nothing, when the choice cannot be saved', (t) => {
  t.mock.method(console, 'warn', () => {})
  const { window, decisions, button, render } = mount(t, { sender: 'a@example.com' }, { writable: false })
  act(() => button('approved').click())
  assert.deepEqual(decisions, [])
  assert.ok(window.document.querySelector('[role="alert"]'))
  render({ sender: 'b@example.com' })
  assert.equal(window.document.querySelector('[role="alert"]'), null)
})
