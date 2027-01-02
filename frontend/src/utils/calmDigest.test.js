import assert from 'node:assert/strict'
import test from 'node:test'
import { createCalmDigest, digestText } from './calmDigest.js'
import { inboxBadgeCount } from './multiAccountNotifications.js'
import {
  NOTIFICATION_SETTINGS_DEFAULTS, getNotificationSettings, notificationDecision,
  saveNotificationSettings, setMailMuteUntil,
} from './notificationSettings.js'

const message = (uid, mail = {}) => ({ mail: { id: String(uid), uid_validity: 5, ...mail }, link: { uid: String(uid), uidValidity: 5 } })
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => message(from + index))
const settle = () => new Promise((resolve) => setImmediate(resolve))

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const state = { seconds: 60, allowed: () => true, shown: true, ...overrides }
  const banners = []
  const digest = createCalmDigest({
    windowSeconds: () => state.seconds,
    qualifies: (accountId, item) => state.allowed(accountId, item),
    deliver: async (accountId, messages) => {
      if (state.shown === 'throw') throw new Error('transport failed')
      if (state.shown) banners.push([accountId, messages.map(({ link }) => Number(link.uid))])
      return state.shown
    },
  })
  return { banners, digest, state, tick: (ms) => t.mock.timers.tick(ms) }
}

test('twenty messages in one poll produce one banner', (t) => {
  const { banners, digest, tick } = setup(t)
  digest.add('1', range(1, 20))
  assert.equal(banners.length, 1)
  assert.equal(banners[0][1].length, 20)
  tick(600_000)
  assert.equal(banners.length, 1)
})

test('the first message is immediate and later ones wait for a fixed window', (t) => {
  const { banners, digest, tick } = setup(t)
  digest.add('1', [message(1)])
  assert.deepEqual(banners, [['1', [1]]])
  tick(30_000)
  digest.add('1', [message(2)])
  tick(29_000)
  digest.add('1', [message(3)]) // does not extend the window
  tick(999)
  assert.equal(banners.length, 1)
  tick(1)
  assert.deepEqual(banners[1], ['1', [2, 3]])
})

test('a digest opens the next window, so a steady stream stays at one banner per window', (t) => {
  const { banners, digest, tick } = setup(t)
  for (let uid = 1; uid <= 18; uid += 1) { // one message every 10 s for 3 minutes
    digest.add('1', [message(uid)])
    tick(10_000)
  }
  assert.equal(banners.length, 4)
  assert.equal(banners.flatMap(([, uids]) => uids).length, 18)
  tick(60_000)
  digest.add('1', [message(19)])
  assert.deepEqual(banners.at(-1), ['1', [19]])
})

test('accounts have independent windows', (t) => {
  const { banners, digest, tick } = setup(t)
  digest.add('1', [message(1)])
  digest.add('2', [message(1)])
  digest.add('2', range(2, 3))
  tick(60_000)
  assert.deepEqual(banners, [['1', [1]], ['2', [1]], ['2', [2, 3]]])
})

test('messages are judged on arrival and again at delivery', (t) => {
  const { banners, digest, state, tick } = setup(t)
  state.allowed = (_id, { link }) => link.uid !== '1'
  digest.add('1', [message(1)])
  assert.equal(banners.length, 0)
  digest.add('1', [message(2)]) // a rejected message must not have opened a window
  assert.deepEqual(banners, [['1', [2]]])
  digest.add('1', range(3, 5))
  state.allowed = () => false
  tick(60_000)
  state.allowed = () => true
  tick(600_000)
  assert.equal(banners.length, 1)
})

test('a zero window notifies per message', (t) => {
  const { banners, digest } = setup(t, { seconds: 0 })
  digest.add('1', range(1, 3))
  digest.add('1', [message(4)])
  assert.deepEqual(banners, [['1', [1]], ['1', [2]], ['1', [3]], ['1', [4]]])
})

test('a banner that was not shown does not hold back the next message', async (t) => {
  for (const shown of [false, 'throw']) {
    await t.test(String(shown), async (t) => {
      const { banners, digest, state } = setup(t, { shown })
      digest.add('1', [message(1)])
      await settle()
      state.shown = true
      digest.add('1', [message(2)])
      assert.deepEqual(banners, [['1', [2]]])
    })
  }
})

test('reconcile drops held messages that were read, removed or re-numbered', (t) => {
  const { banners, digest, tick } = setup(t)
  const row = (uid, extra) => ({ id: String(uid), uid_validity: 5, seen: false, ...extra })
  digest.reconcile('1', [], 50) // nothing held yet
  digest.add('1', [message(1)])
  digest.add('1', range(2, 6))
  digest.reconcile('1', [row(1), row(2), row(3, { seen: true }), row(5, { uid_validity: 6 }), row(6)], 50)
  tick(60_000)
  assert.deepEqual(banners[1], ['1', [2, 6]])
})

test('reconcile keeps a message pushed off a full page but not one deleted from it', (t) => {
  const { banners, digest, tick } = setup(t)
  const row = (uid) => ({ id: String(uid), uid_validity: 5, seen: false })
  digest.add('1', [message(1)])
  digest.add('1', [message(2), message(4)])
  digest.reconcile('1', [row(5), row(3)], 2)
  tick(60_000)
  assert.deepEqual(banners[1], ['1', [2]])
})

test('forget and dispose cancel held digests', (t) => {
  const { banners, digest, tick } = setup(t)
  for (const id of ['1', '2', '3']) {
    digest.add(id, [message(1)])
    digest.add(id, [message(2)])
  }
  digest.forget('1')
  tick(30_000)
  digest.dispose()
  tick(600_000)
  assert.equal(banners.length, 3)
})

test('digest text names a few senders, or only the count when previews are off', () => {
  const t = (key, { count }) => key.replace('{{count}}', count)
  const from = (...names) => names.map((name, index) => message(index + 1, { name, subject: 'Private' }))
  assert.deepEqual(digestText(from('Ada', 'Ada', 'Bo'), { showPreview: true, t }), { title: '3 new messages', body: 'Ada, Bo' })
  assert.deepEqual(digestText(from('A', 'B', 'C', 'D'), { showPreview: true, t }), { title: '4 new messages', body: 'A, B, C, …' })
  assert.deepEqual(digestText(from('', ''), { showPreview: true, t }), { title: '2 new messages', body: '' })
  assert.deepEqual(digestText(from('Ada', 'Bo'), { showPreview: false, t }), { title: 'guvercin', body: '2 new messages' })
})

function stubStorage(t) {
  const values = new Map()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  })
  return values
}

test('a temporary mute beats quiet hours and VIP, and quiet hours beat VIP unless opted in', (t) => {
  stubStorage(t)
  const night = new Date(2026, 11, 30, 23, 0)
  const noon = new Date(2026, 11, 30, 12, 0)
  const vip = { address: 'Boss@Example.test' }
  const other = { address: 'notboss@example.test' }
  const prefs = {
    ...NOTIFICATION_SETTINGS_DEFAULTS, dndEnabled: true, senderMode: 'vip', vipSenders: ['boss@example.test'],
  }
  const bypass = { ...prefs, vipBypassQuietHours: true }
  const decide = (settings, mail, date) => notificationDecision(settings, mail, date, '1')

  assert.equal(decide(prefs, vip, noon), 'allow')
  assert.equal(decide(prefs, other, noon), 'sender')
  assert.equal(decide(prefs, vip, night), 'quiet-hours')
  assert.equal(decide(bypass, vip, night), 'allow')
  assert.equal(decide(bypass, other, night), 'quiet-hours')
  assert.equal(decide({ ...bypass, senderMode: 'all' }, vip, night), 'allow')
  assert.equal(decide({ ...bypass, senderMode: 'all', vipSenders: [] }, {}, night), 'quiet-hours')
  assert.equal(decide({ ...bypass, enabled: false }, vip, noon), 'disabled')

  setMailMuteUntil('1', night.getTime() + 1)
  assert.equal(decide(bypass, vip, night), 'muted')
  assert.equal(notificationDecision(bypass, vip, night, '2'), 'allow')
})

test('settings saved by older versions keep their values and gain the new defaults', (t) => {
  const values = stubStorage(t)
  const old = { enabled: true, soundMode: 'none', senderMode: 'vip', vipSenders: ['a@example.test'], badgeMode: 'total' }
  values.set('notification_settings_1', JSON.stringify(old))
  const loaded = getNotificationSettings('1')
  for (const [key, value] of Object.entries(old)) assert.deepEqual(loaded[key], value)
  assert.equal(loaded.vipBypassQuietHours, false)
  assert.equal(loaded.digestSeconds, 60)
  assert.equal(saveNotificationSettings('1', { ...loaded, digestSeconds: 0 }).digestSeconds, 0)
  assert.equal(getNotificationSettings('1').digestSeconds, 0)
  for (const invalid of [null, '', 7, -60, 'soon']) {
    assert.equal(saveNotificationSettings('1', { digestSeconds: invalid }).digestSeconds, 60)
  }
})

test('the badge counts only the inbox of every account', () => {
  const counts = {
    1: { INBOX: { unread: 3, total: 10 }, Trash: { unread: 50, total: 90 } },
    2: { Inbox: { unread: '4', total: 20 } },
    3: { Archive: { unread: 9, total: 9 } },
    4: undefined,
  }
  assert.equal(inboxBadgeCount(counts), 7)
  assert.equal(inboxBadgeCount(counts, 'total'), 30)
  assert.equal(inboxBadgeCount(counts, 'off'), 0)
  assert.equal(inboxBadgeCount({}), 0)
})
