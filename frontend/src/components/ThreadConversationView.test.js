import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: ThreadConversationView, defaultFormatDate } = await import('./ThreadConversationView.jsx')

const SENT_AT = Date.UTC(2026, 11, 21, 15, 4)
const thread = {
  subject: 'Quarterly plan',
  messages: [
    { mailbox: 'INBOX', uid: '1', subject: 'Quarterly plan', from: { name: 'Ada' }, date_ms: SENT_AT, is_anchor: true },
  ],
}

async function render(t, language) {
  const i18n = createInstance()
  await i18n.init({ lng: language, resources: { [language]: { translation: {} } } })
  const { window } = new JSDOM('<div id="root"></div>')
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const host = window.document.querySelector('#root')
  const root = createRoot(host)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })
  await act(async () => {
    root.render(createElement(I18nextProvider, { i18n }, createElement(ThreadConversationView, { thread })))
  })
  return host
}

test('thread dates follow the interface language, not the system locale', async (t) => {
  for (const language of ['de', 'ja']) {
    await t.test(language, async (t) => {
      const host = await render(t, language)
      const expected = new Date(SENT_AT).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' })
      assert.notEqual(expected, new Date(SENT_AT).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))
      assert.ok(host.textContent.includes(expected), `${language}: ${host.textContent}`)
    })
  }
})

test('the default date formatter falls back to the raw date', () => {
  assert.equal(defaultFormatDate({ dateMs: 0, date: 'Mon, 21 Dec 2026' }, 'de'), 'Mon, 21 Dec 2026')
  assert.equal(
    defaultFormatDate({ dateMs: SENT_AT }, 'de'),
    new Date(SENT_AT).toLocaleString('de', { dateStyle: 'medium', timeStyle: 'short' }),
  )
})
