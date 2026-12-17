import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OPEN_MAIL_DEEPLINK, aggregateUnreadCounts, createNotificationDelivery, createNotificationEngine,
  mailDeepLink, resolveAccountShortcutIndex, updateUnreadBadge,
} from './multiAccountNotifications.js'

const message = (id, uid_validity = 5, seen = false) => ({ id, uid_validity, seen })

test('initial sync and backfill establish a silent watermark for each account', () => {
  const engine = createNotificationEngine()
  const history = Array.from({ length: 100 }, (_, index) => message(index + 1))
  assert.deepEqual(engine.observe(1, 'INBOX', [], { ready: false }), [])
  assert.deepEqual(engine.observe(1, 'INBOX', history.slice(0, 30), { ready: false }), [])
  assert.deepEqual(engine.observe(1, 'INBOX', history), [])
  assert.deepEqual(engine.observe(2, 'INBOX', [message(101)]), [])
  assert.deepEqual(engine.observe(1, 'inbox', [message(8), message(100), message(102, 5, true)]), [])
  assert.deepEqual(engine.observe(1, 'INBOX', [message(102)]), [])
  const arrivals = engine.observe(1, 'INBOX', [message(103), message(103), message(99)])
  assert.deepEqual(arrivals.map(({ link }) => link.uid), ['103'])
  assert.deepEqual(engine.observe(1, 'INBOX', [message(103)]), [])
})

test('an empty inbox can receive mail and a changed UIDVALIDITY rebaselines silently', () => {
  const engine = createNotificationEngine()
  assert.deepEqual(engine.observe(1, 'INBOX', []), [])
  assert.equal(engine.observe(1, 'INBOX', [message(20)]).length, 1)
  assert.deepEqual(engine.observe(1, 'INBOX', [message(19), message(1, 6)]), [])
  assert.deepEqual(engine.observe(1, 'INBOX', [message(1, 6)]), [])
  assert.equal(engine.observe(1, 'INBOX', [message(2, 6)]).length, 1)
  assert.deepEqual(engine.observe(1, 'Archive', [message(2, 6)]), [])
})

test('deduplicates concurrent delivery across transports using account, mailbox and UID', async () => {
  const calls = []
  const deliver = createNotificationDelivery({
    native: async (link) => {
      calls.push(['native', link.accountId, link.mailbox, link.uid])
      return link.accountId === '1'
    },
    web: (link) => {
      calls.push(['web', link.accountId, link.mailbox, link.uid])
      return true
    },
  })
  const link = mailDeepLink(1, 'INBOX', message(2))
  assert.deepEqual(await Promise.all([deliver(link), deliver({ ...link })]), [true, false])
  assert.equal(await deliver({ ...link, accountId: '2' }), true)
  assert.equal(await deliver({ ...link, accountId: '2' }), false)
  assert.equal(await deliver({ ...link, mailbox: 'Archive' }), true)
  assert.equal(await deliver({ ...link, uidValidity: 6 }), true)
  assert.deepEqual(calls, [
    ['native', '1', 'INBOX', '2'],
    ['native', '2', 'INBOX', '2'],
    ['web', '2', 'INBOX', '2'],
    ['native', '1', 'Archive', '2'],
    ['native', '1', 'INBOX', '2'],
  ])
})

test('clicking a passive-account notification dispatches only the exact message identity', async () => {
  const engine = createNotificationEngine()
  const target = new EventTarget()
  target.CustomEvent = CustomEvent
  const received = []
  target.addEventListener(OPEN_MAIL_DEEPLINK, (event) => received.push(event.detail))
  let click
  const deliver = createNotificationDelivery({
    target,
    native: () => { throw new Error('Native notifications unavailable') },
    web: (_link, _options, open) => {
      click = open
      return true
    },
  })
  engine.observe('active', 'INBOX', [message(22)])
  engine.observe('passive', 'INBOX', [message(21)])
  const [{ link }] = engine.observe('passive', 'INBOX', [{ ...message(22), subject: 'Private' }])
  assert.equal(await deliver(link), true)
  assert.deepEqual(received, [])
  click()
  assert.deepEqual(received, [{ accountId: 'passive', mailbox: 'INBOX', uid: '22', uidValidity: 5 }])
})

test('aggregates unread counts and skips the native badge outside Tauri', async () => {
  assert.deepEqual(aggregateUnreadCounts({
    first: { INBOX: { unread: 35, total: 80 }, Archive: { unread: '2' } },
    second: { INBOX: { unread: 9 }, Trash: { unread: -2 }, Invalid: { unread: Infinity } },
    empty: {},
  }), {
    unreadCountsByAccount: { first: 37, second: 9, empty: 0 },
    totalUnreadCount: 46,
  })
  assert.deepEqual(aggregateUnreadCounts({}), { unreadCountsByAccount: {}, totalUnreadCount: 0 })
  await updateUnreadBadge(46)
  await updateUnreadBadge(46, {})
})

test('publishes the aggregate badge through Tauri and tolerates a missing command', async (t) => {
  const calls = []
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (...args) => {
        calls.push(args)
        if (args[1].count === 0) throw new Error('Command unavailable')
      },
    },
  }
  t.after(() => { delete globalThis.window })
  await updateUnreadBadge(46)
  await updateUnreadBadge(0)
  assert.deepEqual(calls.map(([command, params]) => [command, params]), [
    ['set_unread_badge', { count: 46 }],
    ['set_unread_badge', { count: 0 }],
  ])
})

test('Ctrl/Cmd shortcuts resolve account positions and ignore editable targets', () => {
  const resolve = (overrides, count = 9) => resolveAccountShortcutIndex({ ctrlKey: true, key: '1', ...overrides }, count)
  assert.equal(resolve({}), 0)
  assert.equal(resolve({ ctrlKey: false, metaKey: true, key: '9' }), 8)
  assert.equal(resolve({ key: '3' }, 2), -1)
  assert.equal(resolve({}, 1), -1)
  for (const options of [
    { key: '0' }, { key: '10' }, { ctrlKey: false }, { altKey: true }, { shiftKey: true },
    { repeat: true }, { isComposing: true }, { defaultPrevented: true },
    { target: { isContentEditable: true } },
    { target: { closest: (selector) => selector.includes('input') ? {} : null } },
    { composedPath: () => [{ closest: (selector) => selector.includes('textarea') ? {} : null }, {}] },
  ]) assert.equal(resolve(options), -1)
})
