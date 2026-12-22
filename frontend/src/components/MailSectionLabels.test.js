import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import test from 'node:test'
import { createInstance } from 'i18next'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { markDefaultPromptShown } from '../utils/defaultMailClient.js'

register('../../scripts/jsx-loader.mjs', import.meta.url)
// Vite resolves extensionless imports in the mail workspace. Mirror that in Node.
register(new URL(`data:text/javascript,${encodeURIComponent(String.raw`
  export function resolve(specifier, context, nextResolve) {
    if (/^\.{1,2}\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(specifier + '.js', context)
    }
    return nextResolve(specifier, context)
  }
`)}`))
const { MailSection } = await import('../pages/dashboard/MailSection.jsx')

const turkish = JSON.parse(readFileSync(new URL('../locales/tr/translation.json', import.meta.url), 'utf8'))

test('mail row selection controls are announced in the interface language', async (t) => {
  for (const key of ['Select mail', 'Unselect mail', 'Enter selection mode']) {
    assert.ok(turkish[key] && turkish[key] !== key, `tr lacks a translation of "${key}"`)
  }
  const i18n = createInstance()
  await i18n.init({ lng: 'tr', resources: { tr: { translation: turkish } }, interpolation: { escapeValue: false } })

  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/', pretendToBeVisual: true })
  const globals = {
    window, document: window.document, localStorage: window.localStorage,
    sessionStorage: window.sessionStorage, MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout,
  }
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, globalThis[name]]))
  Object.assign(globalThis, globals)
  markDefaultPromptShown()
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const host = window.document.querySelector('#root')
  const root = createRoot(host)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })

  const mails = [1, 2, 3].map((id) => ({
    id: String(id), subject: `Message ${id}`, seen: true, uid_validity: 1,
    date: new Date(Date.UTC(2026, 0, id)).toISOString(),
  }))
  const noop = () => {}
  const props = {
    appLayout: { top: ['main'], left: ['mailboxes', 'maillist'], bottom: [], right: [] },
    activeSnoozes: [], folders: ['INBOX'], labels: [], selectedFolder: 'INBOX',
    mails, selectedMail: null, currentPage: 1, perPage: 50, setCurrentPage: noop, setPerPage: noop,
    tabs: [], tabContents: {}, accountForm: {}, mailboxCounts: {},
    setSelectedMail: noop, setMailContent: noop, setMails: noop, getShortTime: () => '',
  }
  await act(async () => {
    root.render(createElement(I18nextProvider, { i18n }, createElement(MailSection, props)))
  })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

  const toggles = () => [...host.querySelectorAll('.db-mail-item .db-mail-avatar-toggle')]
  assert.equal(toggles().length, 3)
  for (const toggle of toggles()) {
    assert.equal(toggle.getAttribute('aria-label'), turkish['Select mail'])
    assert.equal(toggle.getAttribute('title'), turkish['Enter selection mode'])
  }

  await act(async () => toggles()[0].click())
  assert.equal(toggles()[0].getAttribute('aria-pressed'), 'true')
  assert.equal(toggles()[0].getAttribute('aria-label'), turkish['Unselect mail'])
  assert.equal(toggles()[1].getAttribute('title'), turkish['Select mail'])
})
