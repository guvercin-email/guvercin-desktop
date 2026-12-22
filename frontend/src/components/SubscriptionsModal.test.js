import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'
import {
  bulkSenderAction,
  filterSubscriptions,
  safeUnsubscribeUrl,
  unsubscribeSender,
} from '../utils/subscriptionsApi.js'

// react-dom looks for a DOM once, at import time; without one it ignores typing.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: SubscriptionsModal } = await import('./SubscriptionsModal.jsx')

const en = JSON.parse(await readFile(new URL('../locales/en/translation.json', import.meta.url), 'utf8'))
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })

const ITEMS = [
  {
    sender_address: 'news@weekly.example.com', sender_name: 'Weekly Kernel', domain: 'weekly.example.com',
    message_count: 4, unread_count: 2, latest_date: '2026-12-20T09:00:00Z', has_one_click_unsubscribe: true,
    unsubscribe_url: 'https://weekly.example.com/u?t=1', unsubscribe_mailto: null, unsubscribed_at: null,
    sample_uid: '41', sample_folder: 'INBOX', list_id: 'Weekly <weekly.example.com>',
  },
  {
    sender_address: 'digest@forum.example.org', sender_name: 'Forum Digest', domain: 'forum.example.org',
    message_count: 2, unread_count: 0, latest_date: '2026-12-18T09:00:00Z', has_one_click_unsubscribe: false,
    unsubscribe_url: 'https://forum.example.org/leave', unsubscribe_mailto: null, unsubscribed_at: null,
    sample_uid: '12', sample_folder: 'Archive', list_id: null,
  },
  {
    sender_address: 'offers@shop.example.net', sender_name: 'Ünlü Mağaza', domain: 'shop.example.net',
    message_count: 1, unread_count: 0, latest_date: '2026-12-01T09:00:00Z', has_one_click_unsubscribe: false,
    unsubscribe_url: null, unsubscribe_mailto: null, unsubscribed_at: '2026-12-02T10:00:00Z',
    sample_uid: '3', sample_folder: 'INBOX', list_id: null,
  },
]

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))

function fakeApi(overrides = {}) {
  const calls = []
  const api = {
    listSubscriptions: async (accountId) => {
      calls.push(['list', accountId])
      return structuredClone(ITEMS)
    },
    unsubscribeSender: async (accountId, sender, options = {}) => {
      calls.push(['unsubscribe', accountId, sender, Boolean(options.confirmed)])
      return { status: 'unsubscribed', method: 'one_click', unsubscribed_at: '2026-12-22T08:00:00Z' }
    },
    bulkSenderAction: async (accountId, sender, action) => {
      calls.push(['bulk', accountId, sender, action])
      return { status: 'queued', action, destination: action === 'trash' ? 'Trash' : 'Archive', queued: 3 }
    },
    openExternalUrl: async (url) => calls.push(['open', url]),
    ...overrides,
  }
  return { api, calls }
}

async function mount(t, props) {
  const { window } = new JSDOM('<!doctype html><html><body><button id="opener">open</button><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, previous)
  })
  const render = (next) => act(async () => root.render(createElement(I18nextProvider, { i18n },
    createElement(SubscriptionsModal, { open: true, accountId: 7, onClose: () => {}, ...next }))))
  window.document.querySelector('#opener').focus()
  await render(props)
  await flush()
  const page = window.document
  const rows = () => [...page.querySelectorAll('.subs-modal__item')]
  const row = (name) => rows().find((node) => node.textContent.includes(name))
  const button = (scope, label) => [...scope.querySelectorAll('button')].find((node) => node.textContent === label)
  return { window, page, render, rows, row, button }
}

test('lists senders with counts, unread and unsubscribed badges, and filters them', async (t) => {
  const { api, calls } = fakeApi()
  const { page, window, rows, row, button } = await mount(t, { api })

  const dialog = page.querySelector('dialog')
  assert.equal(dialog.open, true)
  assert.equal(page.getElementById(dialog.getAttribute('aria-labelledby')).textContent, 'Subscriptions')
  assert.deepEqual(calls, [['list', 7]])
  assert.equal(rows().length, 3)
  assert.match(page.querySelector('.subs-modal__summary').textContent, /Subscriptions: 3/)

  const weekly = row('Weekly Kernel')
  assert.match(weekly.textContent, /news@weekly\.example\.com/)
  assert.match(weekly.textContent, /4 messages/)
  assert.equal(weekly.querySelector('.subs-modal__badge--unread').textContent, '2')
  assert.equal(weekly.querySelector('time').getAttribute('datetime'), '2026-12-20T09:00:00Z')
  assert.equal(weekly.querySelector('.subs-modal__badge--done'), null)

  const shop = row('Ünlü Mağaza')
  assert.equal(shop.querySelector('.subs-modal__badge--done').textContent, 'Unsubscribed')
  assert.equal(button(shop, 'Unsubscribe'), undefined, 'already unsubscribed senders offer no unsubscribe')
  assert.ok(button(shop, 'Archive all'))
  assert.ok(button(shop, 'Move to Trash'))

  const search = page.querySelector('input[type="search"]')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(() => {
    setValue.call(search, 'UNLU magaza')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.deepEqual(rows().map((node) => node.querySelector('.subs-modal__address').textContent), ['offers@shop.example.net'])
  assert.match(page.querySelector('.subs-modal__summary').textContent, /Subscriptions: 1/)

  await act(() => {
    setValue.call(search, 'nothing matches')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(rows().length, 0)
  assert.match(page.body.textContent, /No results/)
})

test('one-click unsubscribe marks the sender as unsubscribed', async (t) => {
  const { api, calls } = fakeApi()
  const { page, row, button } = await mount(t, { api })
  await act(async () => button(row('Weekly Kernel'), 'Unsubscribe').click())
  await flush()
  assert.deepEqual(calls.at(-1), ['unsubscribe', 7, 'news@weekly.example.com', false])
  assert.equal(row('Weekly Kernel').querySelector('.subs-modal__badge--done').textContent, 'Unsubscribed')
  assert.equal(button(row('Weekly Kernel'), 'Unsubscribe'), undefined)
  assert.match(page.querySelector('.subs-modal__notice').textContent, /Unsubscribe request accepted/)
  assert.equal(calls.some(([kind]) => kind === 'open'), false)
})

test('manual unsubscribe opens the link only after confirmation, then records it', async (t) => {
  const { api, calls } = fakeApi({
    unsubscribeSender: async (accountId, sender, { confirmed = false } = {}) => {
      calls.push(['unsubscribe', accountId, sender, confirmed])
      return confirmed
        ? { status: 'unsubscribed', method: 'link', unsubscribed_at: '2026-12-22T08:00:00Z' }
        : { status: 'confirm', method: 'link', url: 'https://forum.example.org/leave' }
    },
  })
  const { row, button } = await mount(t, { api })
  await act(async () => button(row('Forum Digest'), 'Unsubscribe').click())
  await flush()
  assert.equal(calls.some(([kind]) => kind === 'open'), false)
  const confirm = row('Forum Digest').querySelector('.subs-modal__confirm')
  assert.match(confirm.textContent, /Open unsubscribe link\? · forum\.example\.org/)

  await act(async () => button(confirm, 'Cancel').click())
  assert.equal(row('Forum Digest').querySelector('.subs-modal__confirm'), null)
  assert.equal(calls.some(([kind]) => kind === 'open'), false)

  await act(async () => button(row('Forum Digest'), 'Unsubscribe').click())
  await flush()
  await act(async () => button(row('Forum Digest').querySelector('.subs-modal__confirm'), 'Open link').click())
  await flush()
  assert.deepEqual(calls.slice(-2), [
    ['open', 'https://forum.example.org/leave'],
    ['unsubscribe', 7, 'digest@forum.example.org', true],
  ])
  assert.equal(row('Forum Digest').querySelector('.subs-modal__badge--done').textContent, 'Unsubscribed')
})

test('an unsafe link from the server is never opened', async (t) => {
  const { api, calls } = fakeApi({
    unsubscribeSender: async () => ({ status: 'confirm', method: 'link', url: 'javascript:alert(1)' }),
  })
  const { page, row, button } = await mount(t, { api })
  await act(async () => button(row('Forum Digest'), 'Unsubscribe').click())
  await flush()
  assert.equal(row('Forum Digest').querySelector('.subs-modal__confirm'), null)
  assert.equal(calls.some(([kind]) => kind === 'open'), false)
  assert.match(page.querySelector('.subs-modal__notice.is-error').textContent, /Could not unsubscribe/)
})

test('Move to Trash needs confirmation; Archive all runs at once and reports the move', async (t) => {
  const { api, calls } = fakeApi()
  let changed = 0
  const { page, row, button } = await mount(t, { api, onChanged: () => { changed += 1 } })

  await act(async () => button(row('Weekly Kernel'), 'Move to Trash').click())
  const confirm = row('Weekly Kernel').querySelector('.subs-modal__confirm')
  assert.match(confirm.textContent, /Move all messages from Weekly Kernel to Trash\?/)
  assert.equal(calls.some(([kind]) => kind === 'bulk'), false)
  await act(async () => button(confirm, 'Cancel').click())
  assert.equal(calls.some(([kind]) => kind === 'bulk'), false)

  await act(async () => button(row('Weekly Kernel'), 'Move to Trash').click())
  await act(async () => button(row('Weekly Kernel').querySelector('.subs-modal__confirm'), 'Move to Trash').click())
  await flush()
  assert.deepEqual(calls.filter(([kind]) => kind === 'bulk'), [['bulk', 7, 'news@weekly.example.com', 'trash']])
  assert.match(page.querySelector('.subs-modal__notice').textContent, /Moved 3 messages to Trash/)
  assert.equal(changed, 1)
  assert.equal(calls.filter(([kind]) => kind === 'list').length, 2, 'the list reloads after a move')

  await act(async () => button(row('Forum Digest'), 'Archive all').click())
  await flush()
  assert.deepEqual(calls.filter(([kind]) => kind === 'bulk').at(-1), ['bulk', 7, 'digest@forum.example.org', 'archive'])
  assert.equal(changed, 2)
})

test('errors are shown with a retry, the empty state explains the hub, and close works', async (t) => {
  let fail = true
  let closed = 0
  const { api } = fakeApi({
    listSubscriptions: async () => {
      if (fail) throw new Error('Account not found')
      return []
    },
  })
  const { page, button } = await mount(t, { api, onClose: () => { closed += 1 } })
  assert.match(page.querySelector('[role="alert"]').textContent, /Account not found/)
  fail = false
  await act(async () => button(page, 'Try again').click())
  await flush()
  assert.match(page.body.textContent, /No subscriptions found/)
  assert.match(page.body.textContent, /Newsletters and mailing lists in your downloaded mail appear here\./)
  await act(async () => page.querySelector('.db-sidebar-dialog__close').click())
  assert.equal(closed, 1)
})

test('the modal renders nothing when closed and restores focus when it unmounts', async (t) => {
  const { api } = fakeApi()
  const { page, render } = await mount(t, { api })
  assert.ok(page.querySelector('dialog'))
  await render({ api, open: false })
  assert.equal(page.querySelector('dialog'), null)
  assert.equal(page.activeElement, page.querySelector('#opener'))
})

test('API helpers send the documented requests and validate input', async (t) => {
  const previous = { window: globalThis.window, fetch: globalThis.fetch }
  const { window } = new JSDOM('', { url: 'http://localhost/' })
  const requests = []
  globalThis.window = window
  globalThis.fetch = async (url, options) => {
    requests.push([new URL(url).pathname, options.method, options.body && JSON.parse(options.body)])
    return { ok: true, status: 200, json: async () => ({ status: 'queued' }) }
  }
  t.after(() => {
    window.close()
    Object.assign(globalThis, previous)
  })

  await unsubscribeSender(3, 'a@example.com')
  await unsubscribeSender(3, 'a@example.com', { confirmed: true })
  await bulkSenderAction(3, 'a@example.com', 'archive')
  await assert.rejects(bulkSenderAction(3, 'a@example.com', 'delete'), /Unknown action/)
  assert.deepEqual(requests, [
    ['/api/subscriptions/3/unsubscribe', 'POST', { sender_address: 'a@example.com' }],
    ['/api/subscriptions/3/unsubscribe', 'POST', { sender_address: 'a@example.com', confirmed: true }],
    ['/api/subscriptions/3/bulk-action', 'POST', { sender_address: 'a@example.com', action: 'archive' }],
  ])

  assert.equal(safeUnsubscribeUrl('https://example.com/u')?.host, 'example.com')
  assert.equal(safeUnsubscribeUrl('mailto:leave@example.com')?.protocol, 'mailto:')
  for (const unsafe of ['http://example.com/u', 'javascript:alert(1)', 'https://user:pw@example.com/', 'not a url', null]) {
    assert.equal(safeUnsubscribeUrl(unsafe), null, String(unsafe))
  }
  assert.deepEqual(filterSubscriptions(ITEMS, 'weekly.example').map((item) => item.sender_name), ['Weekly Kernel'])
  assert.equal(filterSubscriptions(ITEMS, '  ').length, 3)
  assert.deepEqual(filterSubscriptions(null, 'x'), [])
})
