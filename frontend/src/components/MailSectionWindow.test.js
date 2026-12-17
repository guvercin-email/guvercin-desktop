import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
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

test('the window reveals a selection using measured row height on mount and after remount', async (t) => {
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
  Object.defineProperties(window.HTMLElement.prototype, {
    clientHeight: { get() { return this.matches('.db-mail-list') ? 300 : 0 } },
    offsetHeight: { get() { return 120 } },
  })
  const host = window.document.querySelector('#root')
  const root = createRoot(host)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })

  const mails = Array.from({ length: 200 }, (_, index) => ({
    id: String(index + 1), subject: `Message ${index + 1}`, seen: true,
    date: new Date(Date.UTC(2026, 0, 1) - index * 60000).toISOString(),
  }))
  const noop = () => {}
  let importRequests = 0
  const props = {
    appLayout: { top: ['main'], left: ['mailboxes', 'maillist'], bottom: [], right: [] },
    activeSnoozes: [], folders: ['INBOX'], labels: [], selectedFolder: 'INBOX',
    mails, selectedMail: mails[150], loadingContent: true,
    currentPage: 1, perPage: 200, setCurrentPage: noop, setPerPage: noop,
    tabs: [], tabContents: {}, accountForm: {}, mailboxCounts: {},
    setSelectedMail: noop, setMailContent: noop, setMails: noop, getShortTime: () => '',
    onImportMail: () => { importRequests++ },
  }
  const render = async (changes = {}) => {
    await act(async () => { root.render(createElement(MailSection, { ...props, ...changes })) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  }
  const assertRevealed = () => {
    const list = host.querySelector('.db-mail-list')
    assert.equal(list?.dataset.windowed, 'true')
    assert.equal(list.scrollTop, (151 * 120) - 300)
    assert.match(list.querySelector('.db-mail-item.selected')?.textContent || '', /Message 151/)
    return list
  }

  await render()
  const original = assertRevealed()
  await t.test('the mail sidebar launches Import mail from the keyboard', () => {
    const launcher = host.querySelector('[role="button"][title="Import mail"]')
    assert.ok(launcher)
    act(() => launcher.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    assert.equal(importRequests, 1)
  })
  await render({ loadingMails: true, mails: [] })
  assert.equal(host.querySelector('.db-mail-list'), null)
  await render()
  assert.notEqual(assertRevealed(), original)
})
