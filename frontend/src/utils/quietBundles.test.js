import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildScreenerQueue, groupQuietBundles, readBundlePreferences, writeBundlePreferences,
} from './quietBundles.js'
import { readScreenerState, setDomainDecision, setSenderDecision } from './senderScreener.js'

function storage() {
  const values = new Map()
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
}

const accountId = 1
const options = { accountId, knownContacts: [], screenerState: { addresses: {}, domains: {} } }
const noon = new Date(2026, 5, 1, 12).getTime()
const preview = (id, address, extra) => Object.freeze({ id: String(id), date: noon + id, address, ...extra })
const news = (id, extra) => preview(id, 'digest@paper.test', extra)
const pair = (address, extra) => [preview(1, address, extra), preview(2, address, extra)]

test('primary stays on top, with collapsible newest-first groups and no duplicate members', () => {
  const personal = preview(0, 'ada@example.org')
  const mails = Object.freeze([
    news(1), preview(2, 'billing@store.test'), personal, news(3, { seen: true }),
    preview(4, 'notifications@code.test'), preview(5, 'billing@store.test'),
    preview(6, 'notifications@code.test'),
  ])
  const rows = groupQuietBundles(mails, options)
  assert.equal(rows[0].mail, personal)
  assert.deepEqual(rows.map((row) => row.category), ['primary', 'notifications', 'receipts', 'newsletters'])
  assert.deepEqual(rows.slice(1).map(({ type, expanded, count, unreadCount, mails }) =>
    [type, expanded, count, unreadCount, mails.map((mail) => mail.id)]), [
    ['bundle', false, 2, 2, ['6', '4']],
    ['bundle', false, 2, 2, ['5', '2']],
    ['bundle', false, 2, 1, ['3', '1']],
  ])
  const expandedKeys = new Set([rows[2].key])
  const expanded = groupQuietBundles([...mails].reverse(), { accountId, expandedKeys })
  assert.deepEqual(expanded, rows.map((row, i) => i === 2 ? { ...row, expanded: true } : row))
  assert.ok(groupQuietBundles(mails, { accountId: 2, expandedKeys }).every((row) => !row.expanded))
})

test('list bundles require exact list, category and domain and may span local days', () => {
  const list_id = 'weekly.paper.test'
  const mails = [
    news(1, { list_id }),
    preview(2, 'other@paper.test', { headers: { 'List-ID': list_id }, date: noon + 86400000 }),
    preview(3, 'other@sub.paper.test', { list_id }),
    news(4, { list_id: 'other.paper.test' }),
    news(5, { list_id, subject: 'Order confirmation' }),
  ]
  const rows = groupQuietBundles(mails, options)
  assert.deepEqual(rows[0].mails, [mails[1], mails[0]])
  assert.deepEqual(rows.slice(1).map(({ mail }) => mail.id), ['5', '4', '3'])
})

test('without a list ID only the same address on the same local day bundles', () => {
  const midnight = new Date(2026, 5, 2).getTime()
  const rows = groupQuietBundles([
    news(1, { date: midnight - 1 }), news(2, { date: midnight }), news(3, { date: midnight + 1 }),
    preview(4, 'news@paper.test', { date: midnight }), news(5, { date: 'invalid' }), news(6, { date: null }),
  ], options)
  assert.deepEqual(rows.filter((row) => row.type === 'bundle').map((row) => row.mails.map((m) => m.id)), [['3', '2']])
  assert.equal(rows.length, 5)
})

test('singletons, stars, VIPs, security alerts and codes stay visible', () => {
  for (const extra of [
    { flagged: true }, { vip: true }, { urgent: true }, { subject: 'New sign-in' },
    { subject: 'Your verification code' }, { subject: 'Güvenlik uyarısı' },
  ]) {
    assert.ok(groupQuietBundles([news(1), news(2, extra)], options).every((row) => row.type === 'mail'))
  }
  const rows = groupQuietBundles(pair('digest@paper.test'), { accountId, vipSenders: ['DIGEST@paper.test'] })
  assert.deepEqual(rows.map((row) => row.category), ['primary', 'primary'])
  assert.equal(groupQuietBundles(pair('security@example.org'), options).length, 2)
})

test('uses the preview snippet and honors explicit inbox and newsletter routes before classification', () => {
  const receipts = pair('no-reply@shop.test', { preview_snippet: 'Your receipt' })
  assert.equal(groupQuietBundles(receipts, options)[0].category, 'receipts')
  const screenerState = {
    addresses: { 'no-reply@shop.test': { decision: 'approved', splitKey: 'primary' } },
    domains: { 'shop.test': { decision: 'approved', splitKey: 'newsletters' } },
  }
  const rows = groupQuietBundles([...receipts, preview(3, 'hi@shop.test'), preview(4, 'hi@shop.test')],
    { accountId, screenerState })
  assert.deepEqual(rows.map((row) => row.category), ['primary', 'primary', 'newsletters'])
  assert.equal(rows[2].count, 2)
})

test('only category flags persist per account and disabling a bundle leaves flat mail', () => {
  const store = storage()
  const defaults = { newsletters: true, receipts: true, notifications: true }
  assert.equal(writeBundlePreferences(1, { receipts: false, primary: true, newsletters: 'false', subject: 'private' }, store), true)
  const preferences = readBundlePreferences('1', store)
  assert.deepEqual(preferences, { ...defaults, receipts: false })
  assert.deepEqual(JSON.parse([...store.values.values()][0]), preferences)
  assert.deepEqual(readBundlePreferences(2, store), defaults)
  const rows = groupQuietBundles([...pair('billing@store.test'), news(3), news(4)], { accountId, preferences })
  assert.deepEqual(rows.map(({ type }) => type), ['bundle', 'mail', 'mail'])
  assert.equal(writeBundlePreferences(1, null, store), true)
  assert.equal(store.values.size, 0)
})

test('missing account, unavailable storage and invalid JSON do not corrupt preferences', () => {
  const defaults = readBundlePreferences(null)
  assert.equal(writeBundlePreferences(null, {}, storage()), false)
  assert.equal(writeBundlePreferences(1, {}, {}), false)
  assert.deepEqual(readBundlePreferences(1, {}), defaults)
  assert.deepEqual(readBundlePreferences(1, { getItem: () => '{' }), defaults)
})

test('queue waits for both snapshots and never re-queues contacts, even with explicit pending records', () => {
  const mails = ['a', 'b', 'c', 'd', 'e', 'f', 'me'].map((name, i) => preview(i, name + '@test.org'))
  for (const missing of [{ accountId: null }, { knownContacts: null }, { screenerState: null }]) {
    assert.equal(buildScreenerQueue(mails, { ...options, ...missing }), null)
  }
  const screenerState = {
    addresses: { 'a@test.org': { decision: 'pending' } },
    domains: { 'test.org': { decision: 'pending' } },
  }
  const knownContacts = [
    'Alice <A@Test.org>', { email: 'b@test.org' }, { address: 'c@test.org' },
    { emails: ['d@test.org', { value: 'e@test.org' }] }, { card: { emails: [{ value: 'f@test.org' }] } },
  ]
  assert.deepEqual(buildScreenerQueue(mails, { accountId, knownContacts, screenerState, ownAddresses: ['ME@test.org'] }), [])
  assert.equal(screenerState.addresses['a@test.org'].decision, 'pending')
})

test('existing address and exact domain decisions stay local to their account and are never rewritten', () => {
  const store = storage()
  setSenderDecision(1, 'allow@test.org', 'approved', store)
  setSenderDecision(1, 'block@test.org', 'blocked', store)
  setDomainDecision(1, 'ok.org', 'approved', store)
  setDomainDecision(1, 'stop.org', 'blocked', store)
  setSenderDecision(1, 'override@stop.org', 'approved', store)
  const before = new Map(store.values)
  const mails = ['allow@test.org', 'block@test.org', 'x@ok.org', 'x@stop.org', 'override@stop.org', 'x@sub.ok.org']
    .map((address, i) => preview(i, address))
  const screenerState = readScreenerState(1, store)
  assert.deepEqual(buildScreenerQueue(mails, { ...options, screenerState }).map((s) => s.address), ['x@sub.ok.org'])
  assert.deepEqual(groupQuietBundles(mails, { accountId, screenerState }).map((row) => row.mail.address),
    ['x@sub.ok.org', 'override@stop.org', 'x@ok.org', 'allow@test.org'])
  assert.equal(buildScreenerQueue(mails, { ...options, accountId: 2, screenerState: readScreenerState(2, store) }).length, 6)
  assert.deepEqual(store.values, before)
})

test('one queue item per normalized address, preserving plus tags, newest subject and date even out of order', () => {
  const mails = [
    preview(1, 'New <A+tag@Test.org>', { subject: ' One ', date: '2026-01-02 05:00:00' }),
    preview(2, 'a+tag@test.org', { subject: 'Older', date: '2026-01-02T06:00:00+03:00' }),
    preview(3, 'a@test.org', { date: 'bad' }),
    { from: 'b@test.org', date: '2026-01-03T00:00:00Z', subject: 'Two' },
    preview(4, 'a+tag@test.org', { date: null }),
  ]
  assert.deepEqual(buildScreenerQueue(mails, options), [
    { accountId, address: 'b@test.org', count: 1, sampleSubject: 'Two', date: Date.UTC(2026, 0, 3) },
    { accountId, address: 'a+tag@test.org', count: 3, sampleSubject: 'One', date: Date.UTC(2026, 0, 2, 5) },
    { accountId, address: 'a@test.org', count: 1, sampleSubject: '', date: null },
  ])
})

test('malformed, multiple or disguised From addresses never become action targets', () => {
  const mails = [null, 'a', 'a@b.org, c@d.org', 'A <a@b.org>, C <c@d.org>', 'ab\u202ecd@b.org', 'A <a@b.org> trailing']
    .map((address, i) => preview(i, address))
  assert.deepEqual(buildScreenerQueue(mails, options), [])
  assert.equal(groupQuietBundles(mails, options).length, mails.length)
})

test('both views respect account, INBOX visibility and UID generations', () => {
  const first = news(1, { accountId: '1', mailbox: 'Inbox', uid_validity: 1 })
  const mails = [
    first, first, news(1, { uid_validity: 2 }), news(2, { account_id: 2 }),
    news(3, { folder: 'Sent' }), news(4, { mailbox: 'Trash' }), news(5, { spam: true }),
    news(6, { snoozed: true }), news(7, { blocked: true }), news(8, { deleted: true }), null,
  ]
  assert.deepEqual(groupQuietBundles(mails, options).map((row) => row.count), [2])
  assert.deepEqual(buildScreenerQueue(mails, options).map((row) => row.count), [2])
})
