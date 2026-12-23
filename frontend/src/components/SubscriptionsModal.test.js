import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { act, createElement } from 'react'
import { registerSubscriptionRoutes } from '../demo/subscriptions.js'
import { store } from '../demo/store.js'
import {
  bulkSenderAction,
  filterSubscriptions,
  safeUnsubscribeUrl,
  unsubscribeMethod,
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

async function mount(t, props, instance = i18n) {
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
  const render = (next) => act(async () => root.render(createElement(I18nextProvider, { i18n: instance },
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

test('manual unsubscribe opens the link only after confirmation, then shows it as waiting', async (t) => {
  const { api, calls } = fakeApi({
    unsubscribeSender: async (accountId, sender, { confirmed = false } = {}) => {
      calls.push(['unsubscribe', accountId, sender, confirmed])
      return confirmed
        ? { status: 'unsubscribed', method: 'link', unsubscribed_at: '2026-12-22T08:00:00Z' }
        : { status: 'confirm', method: 'link', url: 'https://forum.example.org/leave' }
    },
  })
  const { page, row, button } = await mount(t, { api })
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
  // Opening a page is a handoff, not a confirmed unsubscribe: the row waits
  // for the sender's side and never claims "Unsubscribed".
  const forum = row('Forum Digest')
  assert.equal(forum.querySelector('.subs-modal__badge--done'), null)
  const pending = forum.querySelector('.subs-modal__badge--pending')
  assert.equal(pending.textContent, 'Waiting')
  assert.equal(pending.getAttribute('title'), 'forum.example.org')
  assert.ok(forum.classList.contains('is-pending'))
  assert.equal(button(forum, 'Unsubscribe'), undefined)
  const notice = page.querySelector('.subs-modal__notice')
  assert.ok(notice.classList.contains('is-info'))
  assert.equal(notice.textContent, 'Waiting · forum.example.org')
  assert.doesNotMatch(notice.textContent, /accepted/)
})

test('a mailto unsubscribe is a handoff to a draft, distinct from one-click', async (t) => {
  const { api, calls } = fakeApi({
    listSubscriptions: async () => [{
      ...ITEMS[1], unsubscribe_url: null, unsubscribe_mailto: 'mailto:leave@forum.example.org?subject=unsubscribe',
    }],
    unsubscribeSender: async (accountId, sender, { confirmed = false } = {}) => {
      calls.push(['unsubscribe', accountId, sender, confirmed])
      return confirmed
        ? { status: 'unsubscribed', method: 'mailto', unsubscribed_at: '2026-12-22T08:00:00Z' }
        : { status: 'confirm', method: 'mailto', url: 'mailto:leave@forum.example.org?subject=unsubscribe' }
    },
  })
  const { row, button } = await mount(t, { api })
  await act(async () => button(row('Forum Digest'), 'Unsubscribe').click())
  await flush()
  await act(async () => button(row('Forum Digest').querySelector('.subs-modal__confirm'), 'Open link').click())
  await flush()
  const pending = row('Forum Digest').querySelector('.subs-modal__badge--pending')
  assert.ok(pending.classList.contains('subs-modal__badge--mailto'))
  assert.equal(pending.getAttribute('title'), 'leave@forum.example.org')
  assert.equal(row('Forum Digest').querySelector('.subs-modal__badge--done'), null)
})

test('row actions stay calm: no gold primary button anywhere in the list', async (t) => {
  const { api } = fakeApi()
  const { page, row, button } = await mount(t, { api })
  assert.equal(page.querySelectorAll('.subs-modal__btn--primary').length, 0)
  const unsubscribe = button(row('Weekly Kernel'), 'Unsubscribe')
  assert.ok(unsubscribe.classList.contains('subs-modal__btn--outline'))
  await act(async () => button(row('Forum Digest'), 'Move to Trash').click())
  assert.equal(page.querySelectorAll('.subs-modal__btn--primary').length, 0)
  assert.equal(page.querySelector('.subs-modal__notice').textContent, '')
})

test('sender dates follow the UI language even when its strings fall back to English', async (t) => {
  const german = createInstance()
  await german.init({ lng: 'de', fallbackLng: 'en', resources: { en: { translation: en } },
    interpolation: { escapeValue: false } })
  const { api } = fakeApi()
  const { row } = await mount(t, { api }, german)
  const expected = new Intl.DateTimeFormat('de', { dateStyle: 'medium' }).format(new Date('2026-12-20T09:00:00Z'))
  assert.equal(row('Weekly Kernel').querySelector('time').textContent, expected)
  assert.notEqual(expected, new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date('2026-12-20T09:00:00Z')))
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
  assert.ok(safeUnsubscribeUrl('mailto:leave@example.com?subject=unsubscribe&body=Please%0D%0Aunsubscribe'))
  for (const unsafe of ['http://example.com/u', 'javascript:alert(1)', 'https://user:pw@example.com/',
    'mailto://leave@example.com', 'mailto:?subject=unsubscribe', 'mailto:a@example.com?bcc=other@example.com',
    'mailto:a@example.com?subject=leave%0d%0aBcc%3aother@example.com', 'not a url', null]) {
    assert.equal(safeUnsubscribeUrl(unsafe), null, String(unsafe))
  }
  assert.deepEqual(filterSubscriptions(ITEMS, 'weekly.example').map((item) => item.sender_name), ['Weekly Kernel'])
  assert.equal(filterSubscriptions(ITEMS, '  ').length, 3)
  assert.deepEqual(filterSubscriptions(null, 'x'), [])
})

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('ignores a late subscription list after switching accounts or closing', async (t) => {
  const old = deferred()
  const closing = deferred()
  const signals = new Map()
  const { api } = fakeApi({
    listSubscriptions: async (accountId, { signal }) => {
      signals.set(accountId, signal)
      return accountId === 7 ? old.promise : accountId === 8 ? [ITEMS[1]] : closing.promise
    },
  })
  const { page, render, row } = await mount(t, { api })
  await render({ api, accountId: 8 })
  assert.equal(signals.get(7).aborted, true)
  await act(() => old.resolve([ITEMS[0]]))
  assert.ok(row('Forum Digest'))
  assert.equal(row('Weekly Kernel'), undefined)
  await render({ api, accountId: 9 })
  await render({ api, accountId: 9, open: false })
  assert.equal(signals.get(9).aborted, true)
  await act(() => closing.resolve(ITEMS))
  assert.equal(page.querySelector('dialog'), null)
  assert.equal(page.activeElement, page.querySelector('#opener'))
})

test('serializes mutations and reloads a reopened account only after its move finishes', async (t) => {
  const release = deferred()
  const mutations = []
  const changed = []
  const { api, calls } = fakeApi({
    bulkSenderAction: async (accountId, sender, kind) => {
      mutations.push([accountId, sender, kind])
      await release.promise
      return { queued: 1, destination: 'Archive' }
    },
  })
  const props = { api, onChanged: (accountId) => changed.push(accountId) }
  const { page, render, row, button } = await mount(t, props)
  await act(() => {
    button(row('Forum Digest'), 'Archive all').click()
    button(row('Forum Digest'), 'Archive all').click()
    button(row('Weekly Kernel'), 'Unsubscribe').click()
    button(row('Weekly Kernel'), 'Move to Trash').click()
  })
  assert.equal(button(row('Forum Digest'), 'Unsubscribe').disabled, true)
  assert.equal(calls.some(([kind]) => kind === 'unsubscribe'), false)
  assert.deepEqual(mutations, [[7, ITEMS[1].sender_address, 'archive']])
  await render({ ...props, open: false })
  await render(props)
  assert.match(page.querySelector('dialog').textContent, /Loading…/)
  assert.deepEqual(calls, [['list', 7]])
  await act(() => release.resolve())
  assert.deepEqual(calls, [['list', 7], ['list', 7]])
  assert.deepEqual(changed, [7])
})

test('a refresh locks actions before the disabled controls are rendered', async (t) => {
  const refresh = deferred()
  let reads = 0
  const { api, calls } = fakeApi({
    listSubscriptions: async () => ++reads === 1 ? ITEMS : refresh.promise,
  })
  const { page, row, button } = await mount(t, { api })
  await act(() => {
    button(page, 'Refresh').click()
    button(row('Weekly Kernel'), 'Unsubscribe').click()
  })
  assert.deepEqual(calls, [])
  await act(() => refresh.resolve(ITEMS))
  await act(async () => button(row('Weekly Kernel'), 'Unsubscribe').click())
  assert.equal(calls[0][0], 'unsubscribe')
})

test('only records confirmed unsubscribe if the opener succeeds and the same dialog is still open', async (t) => {
  const launch = deferred()
  let launches = 0
  const confirmed = []
  const url = 'https://forum.example.org/leave?utm_source=required-token'
  const { api } = fakeApi({
    unsubscribeSender: async (accountId, _sender, options) => {
      if (options?.confirmed) confirmed.push(accountId)
      return { status: 'confirm', url }
    },
    openExternalUrl: async (href, options) => {
      assert.equal(href, url)
      assert.deepEqual(options, { throwOnError: true, preserveUrl: true })
      if (++launches === 1) throw new Error('Could not open link.')
      await launch.promise
    },
  })
  const { page, render, row, button } = await mount(t, { api })
  const start = () => act(async () => button(row('Forum Digest'), 'Unsubscribe').click())
  const open = () => act(async () => button(row('Forum Digest').querySelector('.subs-modal__confirm'), 'Open link').click())
  await start()
  await open()
  assert.match(page.querySelector('[role="status"]').textContent, /Could not open link/)
  assert.deepEqual(confirmed, [])
  await start()
  await open()
  await render({ api, accountId: 8 })
  await act(() => launch.resolve())
  assert.deepEqual(confirmed, [])
  assert.equal(row('Forum Digest').querySelector('.subs-modal__badge--done'), null)
})

test('renders sender and domain data as text and hides invalid unsubscribe targets', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>'
  const { api } = fakeApi({
    listSubscriptions: async () => [{
      ...ITEMS[0], sender_name: hostile, sender_address: hostile, domain: hostile,
      unsubscribe_url: 'data:text/html,<script>alert(1)</script>', unsubscribe_mailto: null,
    }],
  })
  const { row, button } = await mount(t, { api })
  assert.equal(row(hostile).querySelector('img'), null)
  assert.equal(button(row(hostile), 'Unsubscribe'), undefined)
  await act(() => button(row(hostile), 'Move to Trash').click())
  assert.match(row(hostile).querySelector('.subs-modal__confirm').textContent, /<img src=x onerror=alert\(1\)>/)
  assert.equal(row(hostile).querySelector('img'), null)
})

test('demo subscriptions isolate accounts and cannot move mail to a missing folder', async (t) => {
  const handlers = new Map()
  registerSubscriptionRoutes((method, path, handler) => handlers.set(`${method} ${path}`, handler), {
    json: (value, status) => Response.json(value, { status }),
  })
  const account = String(store.accountId)
  const other = String(Number(account) + 1)
  const list = (id) => handlers.get('GET /api/subscriptions/:id')('GET', [id])
  const bulk = (id, sender_address) => handlers.get('POST /api/subscriptions/:id/bulk-action')(
    'POST', [id], { action: 'archive', sender_address },
  )
  const { subscriptions } = await list(account).json()
  assert.ok(subscriptions.length > 0)
  assert.deepEqual(await list(other).json(), { subscriptions: [] })
  const sender = subscriptions[0].sender_address
  const before = store.mails.map((mail) => mail.mailbox)
  assert.equal((await bulk(other, sender).json()).queued, 0)
  const archive = Object.keys(store.roles).find((mailbox) => store.roles[mailbox] === 'archive')
  delete store.roles[archive]
  t.after(() => { store.roles[archive] = 'archive' })
  assert.equal(bulk(account, sender).status, 400)
  assert.deepEqual(store.mails.map((mail) => mail.mailbox), before)
})

test('reads the recorded unsubscribe method; a missing one means one-click', () => {
  assert.equal(unsubscribeMethod({ unsubscribed_method: 'manual' }), 'manual')
  assert.equal(unsubscribeMethod({ method: 'manual' }), 'manual')
  assert.equal(unsubscribeMethod({ unsubscribed_method: 'mailto' }), 'manual')
  assert.equal(unsubscribeMethod({ unsubscribed_method: 'link' }), 'manual')
  assert.equal(unsubscribeMethod({ unsubscribed_method: 'one_click' }), 'one_click')
  assert.equal(unsubscribeMethod({ unsubscribed_at: '2026-12-02T10:00:00Z' }), 'one_click')
  assert.equal(unsubscribeMethod(null), 'one_click')
})

test('a manual unsubscribe still reads as waiting after the dialog reopens', async (t) => {
  const done = '2026-12-21T10:00:00Z'
  const { api } = fakeApi({
    listSubscriptions: async () => [
      { ...ITEMS[0], unsubscribed_at: done, unsubscribed_method: 'one_click' },
      { ...ITEMS[1], unsubscribed_at: done, unsubscribed_method: 'manual' },
      { ...ITEMS[2], sender_name: 'Mail Only', unsubscribe_mailto: 'mailto:leave@shop.example.net', unsubscribed_at: done, method: 'manual' },
      { ...ITEMS[2], sender_address: 'legacy@old.example.com', sender_name: 'Legacy List', unsubscribed_at: done },
    ],
  })
  const { row, button } = await mount(t, { api })

  const forum = row('Forum Digest')
  assert.equal(forum.querySelector('.subs-modal__badge--pending').textContent, 'Waiting')
  assert.equal(forum.querySelector('.subs-modal__badge--pending').getAttribute('title'), 'forum.example.org')
  assert.ok(forum.classList.contains('is-pending'))
  assert.equal(forum.querySelector('.subs-modal__badge--done'), null)
  assert.equal(button(forum, 'Unsubscribe'), undefined)

  const mailOnly = row('Mail Only')
  assert.ok(mailOnly.querySelector('.subs-modal__badge--mailto'))
  assert.equal(mailOnly.querySelector('.subs-modal__badge--pending').getAttribute('title'), 'leave@shop.example.net')

  for (const name of ['Weekly Kernel', 'Legacy List']) {
    assert.equal(row(name).querySelector('.subs-modal__badge--done').textContent, 'Unsubscribed')
    assert.equal(row(name).querySelector('.subs-modal__badge--pending'), null)
  }
})

test('the demo records how each sender was unsubscribed', async () => {
  const handlers = new Map()
  registerSubscriptionRoutes((method, path, handler) => handlers.set(`${method} ${path}`, handler), {
    json: (value, status) => Response.json(value, { status }),
  })
  const account = String(store.accountId)
  const list = async () => (await handlers.get('GET /api/subscriptions/:id')('GET', [account]).json()).subscriptions
  const unsubscribe = (sender_address, confirmed) => handlers.get('POST /api/subscriptions/:id/unsubscribe')(
    'POST', [account], { sender_address, ...(confirmed && { confirmed }) },
  ).json()
  const before = await list()
  const oneClick = before.find((item) => item.has_one_click_unsubscribe)
  const manual = before.find((item) => !item.has_one_click_unsubscribe && (item.unsubscribe_url || item.unsubscribe_mailto))
  assert.ok(oneClick && manual)
  assert.ok(before.every((item) => !('unsubscribed_method' in item)))

  await unsubscribe(oneClick.sender_address)
  assert.equal((await unsubscribe(manual.sender_address)).status, 'confirm')
  await unsubscribe(manual.sender_address, true)
  const after = new Map((await list()).map((item) => [item.sender_address, item]))
  assert.equal(after.get(oneClick.sender_address).unsubscribed_method, 'one_click')
  assert.equal(after.get(manual.sender_address).unsubscribed_method, 'manual')
})
