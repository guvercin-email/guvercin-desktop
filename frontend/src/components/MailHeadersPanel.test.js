import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: MailHeadersPanel } = await import('./MailHeadersPanel.jsx')

function mount(t, props) {
  const { window } = new JSDOM('<div id="root"></div>')
  const oldGlobals = { window: globalThis.window, document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
  })
  act(() => root.render(createElement(MailHeadersPanel, props)))
  return window.document.querySelector('[role="dialog"]')
}

test('message source can be copied, downloaded and closed', (t) => {
  const actions = []
  const text = 'Subject: <example>'
  const panel = mount(t, { text, onCopy: () => actions.push('copy'),
    onDownload: () => actions.push('download'), onClose: () => actions.push('close') })
  assert.equal(panel.querySelector('pre').textContent, text)
  for (const button of panel.querySelectorAll('button')) button.click()
  assert.deepEqual(actions, ['copy', 'download', 'close'])
})

test('message source controls are disabled while loading', (t) => {
  const panel = mount(t, { text: 'stale source', loading: true })
  assert.equal(panel.querySelector('pre'), null)
  assert.equal(panel.querySelectorAll('button:disabled').length, 2)
  assert.match(panel.textContent, /Loading message source/)
})

test('message source displays a fetch error', (t) => {
  const panel = mount(t, { error: 'Source unavailable' })
  assert.match(panel.textContent, /Source unavailable/)
  assert.equal(panel.querySelectorAll('button:disabled').length, 2)
})

test('Escape closes the message source and focus starts inside it', (t) => {
  const actions = []
  const panel = mount(t, { text: 'Subject: x', onClose: () => actions.push('close') })
  assert.ok(panel.contains(panel.ownerDocument.activeElement))
  panel.ownerDocument.activeElement.dispatchEvent(new panel.ownerDocument.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  assert.deepEqual(actions, ['close'])
})
