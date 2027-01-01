import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CACHE_BUDGETS, cacheBudgetStatus, formatCacheSize, getCacheBudget, planLocalEviction,
  setCacheBudget, summarizeCache,
} from './cacheBudget.js'

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const identity = { account_id: 1, mailbox: 'INBOX', uid_validity: 10, uid: '7' }
const message = (overrides = {}) => ({
  ...identity, cached_bytes: 100, can_refetch: true, ...overrides,
})
const part = (id, size, overrides = {}) => ({
  ...identity, attachment_id: id, size_bytes: size, filename: 'same.pdf', ...overrides,
})

test('limits use exact binary units and unlimited has no implied target', () => {
  assert.deepEqual(CACHE_BUDGETS, {
    unlimited: null, '512 MiB': 512 * MiB, '1 GiB': GiB, '2 GiB': 2 * GiB, '5 GiB': 5 * GiB,
  })
  for (const [name, limitBytes] of Object.entries(CACHE_BUDGETS)) {
    assert.deepEqual(cacheBudgetStatus(limitBytes, name), { limitBytes, overBytes: 0 })
    assert.equal(cacheBudgetStatus(limitBytes + 1, name).overBytes, limitBytes ? 1 : 0)
    assert.equal(cacheBudgetStatus(limitBytes - 1, name).overBytes, 0)
  }
  assert.deepEqual(cacheBudgetStatus(GiB, 'constructor'), { limitBytes: null, overBytes: 0 })
})

test('sizes use localized binary units, including byte boundaries and invalid input', () => {
  for (const [size, label] of [
    [0, '0 B'], [1023, '1,023 B'], [1024, '1 KiB'], [MiB, '1 MiB'],
    [GiB, '1 GiB'], [5 * GiB, '5 GiB'], [1.25 * GiB, '1.3 GiB'],
    [NaN, '0 B'], [Infinity, '0 B'], [-42, '0 B'],
  ]) assert.equal(formatCacheSize(size), label)
  assert.equal(formatCacheSize(1.5 * MiB, 'tr'), '1,5 MiB')
})

test('deduplicates MIME parts and charges the full local message only once', () => {
  const messages = Object.freeze([Object.freeze(message()), message(), message({ uid: '8', cached_bytes: 11 })])
  const attachments = Object.freeze([part('a', 30), part('b', 40), part('a', 30)])
  const usage = summarizeCache('1', messages, attachments)
  assert.equal(usage.totalBytes, 111)
  assert.equal(usage.attachmentBytes, 70)
  assert.equal(usage.messageBytes, 41)
  assert.equal(usage.reclaimableBytes, 111)
  assert.deepEqual(usage.attachments.map(p => p.sizeBytes), [40, 30])
  const expected = { messages: [identity], attachmentCount: 2, reclaimableBytes: 100 }
  assert.deepEqual(planLocalEviction(usage.attachments), expected)
  assert.deepEqual(planLocalEviction(usage.attachments.slice(0, 1)), expected)
  assert.deepEqual(planLocalEviction([usage.messages[0], ...usage.attachments]), expected)
})

test('same UID in another folder or UIDVALIDITY is independent and other accounts cannot join', () => {
  const rows = [{}, { mailbox: 'Sent' }, { uid_validity: 11 }, { account_id: 2 }]
  const usage = summarizeCache(1, rows.map(message), [
    part(1, 1, { mailbox: 'inbox' }), part(1, 2, rows[1]), part(1, 3, rows[2]),
    part(1, 4, rows[3]), part(1, 5, { uid_validity: 12 }), part(1, 6, { account_id: undefined }),
  ])
  assert.equal(usage.totalBytes, 300)
  assert.equal(usage.attachmentBytes, 6)
  assert.deepEqual(planLocalEviction(usage.attachments), {
    messages: [{ ...identity, uid_validity: 11 }, { ...identity, mailbox: 'Sent' }, identity],
    attachmentCount: 3, reclaimableBytes: 300,
  })
  assert.equal(summarizeCache(null, rows.map(message)).totalBytes, 0)
})

test('ranks the entire snapshot before truncation and breaks size ties by identity', () => {
  const rows = Array.from({ length: 55 }, (_, i) => ({ uid: String(i + 1) }))
  const messages = rows.map(row => message({ ...row, cached_bytes: 2 * Number(row.uid) }))
  const parts = rows.map(row => part('a', Number(row.uid), row))
  parts.push(part('b', 55, rows.at(-1)))
  const usage = summarizeCache(1, messages, parts)
  assert.equal(usage.messages[0].identity.uid, '55')
  assert.deepEqual(usage.attachments.slice(0, 3).map(p => p.sizeBytes), [55, 55, 54])
  assert.deepEqual(usage, summarizeCache(1, messages.reverse(), parts.reverse()))
})

test('protected and unverifiable copies contribute to usage but never to reclaim', () => {
  for (const protection of [
    { is_draft: true }, { mailbox: 'Archive.Drafts' }, { mailbox: 'INBOX/Taslaklar' },
    { mailbox_role: 'drafts' }, { draft_send_options: {} }, { is_imported: true },
    { has_pending_actions: true }, { can_refetch: undefined }, { can_refetch: false },
    { uid: 'local-import' }, { uid: '07' }, { uid: '0' }, { uid: '4294967296' },
    { uid_validity: null }, { uid_validity: 0 }, { uid_validity: -1 }, { uid_validity: 1.5 },
  ]) {
    const usage = summarizeCache(1, [message(protection)], [part('x', 75, protection)])
    assert.equal(usage.totalBytes, 100)
    assert.equal(usage.attachmentBytes, 75)
    assert.equal(usage.reclaimableBytes, 0)
    assert.deepEqual(planLocalEviction(usage.attachments), { messages: [], attachmentCount: 0, reclaimableBytes: 0 })
  }
})

test('budget plan skips protected messages, stops at the target and exposes shortfalls', () => {
  const usage = summarizeCache(1, [
    message({ uid: '1', cached_bytes: GiB, is_draft: true }),
    message({ uid: '2', cached_bytes: 40 }), message({ uid: '3', cached_bytes: 60 }),
  ])
  const { overBytes } = cacheBudgetStatus(usage.totalBytes, '1 GiB')
  assert.equal(overBytes, 100)
  assert.equal(usage.reclaimableBytes, 100)
  assert.deepEqual(planLocalEviction(usage.messages, overBytes).messages.map(m => m.uid), ['3', '2'])
  assert.equal(planLocalEviction(usage.messages, 1).reclaimableBytes, 60)
  assert.equal(planLocalEviction(usage.messages, 60).reclaimableBytes, 60)
  assert.equal(planLocalEviction(usage.messages, 101).reclaimableBytes, 100)
  assert.equal(planLocalEviction(usage.messages, 0).reclaimableBytes, 0)
  assert.equal(planLocalEviction(usage.messages, NaN).reclaimableBytes, 0)
  assert.equal(planLocalEviction(usage.messages, cacheBudgetStatus(usage.totalBytes, 'unlimited').overBytes).messages.length, 0)
})

test('ignores missing cache data, remote estimates, orphans and invalid byte counts', () => {
  assert.deepEqual(summarizeCache(1, null, null), summarizeCache(1))
  const rows = [undefined, 0, -3, Infinity, NaN, '200', 1.5, 2 ** 53].map((cached_bytes, i) =>
    message({ uid: String(i + 1), cached_bytes, estimated_bytes: GiB, size_bytes: GiB }))
  assert.deepEqual(summarizeCache(1, [null, {}, ...rows], [null, part('x', 80)]), summarizeCache(1))
  const usage = summarizeCache(1, [message()], [part('', 80), part(1, -1), part(2, NaN), part(3, Infinity)])
  assert.equal(usage.messageBytes, 100)
  assert.equal(usage.attachments.length, 0)
  assert.throws(() => summarizeCache(1, [message({ cached_bytes: Number.MAX_SAFE_INTEGER }), message({ uid: '2' })]), RangeError)
})

test('conflicting snapshots and oversized part indexes cannot authorize cleanup', () => {
  for (const messages of [[message(), message({ is_draft: true })], [message(), message({ cached_bytes: 90 })], [message()]]) {
    const usage = summarizeCache(1, messages, [part(1, messages.length === 1 ? 101 : 50)])
    assert.equal(usage.totalBytes, 100)
    assert.equal(usage.attachmentBytes + usage.messageBytes, 100)
    assert.equal(usage.reclaimableBytes, 0)
  }
})

test('rejects invalid preferences and missing account IDs before accessing storage', () => {
  assert.equal(getCacheBudget(null), 'unlimited')
  assert.equal(setCacheBudget(null, '2 GiB'), false)
  assert.equal(setCacheBudget(1, '__proto__'), false)
})
