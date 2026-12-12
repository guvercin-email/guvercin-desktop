import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'

// react-dom looks for a DOM once, at import time.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: SmartInboxTabs } = await import('./SmartInboxTabs.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

const mails = [
  { address: 'ayse@example.com', subject: 'Lunch?' },
  { address: 'billing@shop.example', subject: 'Invoice' },
  { address: 'newsletter@news.example', subject: 'Weekly digest' },
  { address: 'noreply@app.example', subject: 'Security alert' },
  { address: 'ali@example.com', subject: 'Plans' },
]

function mount(t, props) {
  const { window } = new JSDOM('<div id="root"></div>')
  const old = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, old)
  })
  const selected = []
  act(() => root.render(createElement(I18nextProvider, { i18n },
    createElement(SmartInboxTabs, { onSelect: (tab) => selected.push(tab), ...props }))))
  const tab = (name) => window.document.querySelector(`[data-tab="${name}"]`)
  return { window, selected, tab }
}

test('shows a count for every category', (t) => {
  const { window } = mount(t, { mails })
  assert.deepEqual(
    Array.from(window.document.querySelectorAll('[role="tab"]'), (el) => el.textContent),
    ['All5', 'Primary2', 'Newsletters1', 'Notifications1', 'Receipts1'])
})

test('marks the active tab and reports clicks', (t) => {
  const { selected, tab } = mount(t, { mails, active: 'receipts' })
  assert.equal(tab('receipts').getAttribute('aria-selected'), 'true')
  assert.equal(tab('all').getAttribute('aria-selected'), 'false')
  act(() => tab('primary').click())
  assert.deepEqual(selected, ['primary'])
})

test('arrow, Home and End keys move between tabs', (t) => {
  const { window, selected, tab } = mount(t, {})
  for (const key of ['ArrowRight', 'ArrowLeft', 'End', 'a']) {
    act(() => tab('all').dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
  }
  assert.deepEqual(selected, ['primary', 'receipts', 'receipts'])
  assert.equal(tab('all').textContent, 'All0')
})
