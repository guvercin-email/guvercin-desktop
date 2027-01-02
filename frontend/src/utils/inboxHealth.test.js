import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeInboxHealth, formatQuietHours } from './inboxHealth.js'

const utc = { timeZone: 'UTC' }
const address = 'news@example.org'
const message = { address, seen: false }
const at = (hour) => ({ ...message, date_ms: Date.UTC(2026, 0, 1, hour) })

test('empty and missing snapshots yield finite totals, no suggested range and three tips', () => {
    for (const input of [[], null, undefined, {}, [null, 0, 'bad', []]]) {
        const health = analyzeInboxHealth(input)
        assert.equal(health.total, 0)
        assert.equal(health.unread, 0)
        assert.equal(health.unreadRatio, 0)
        assert.equal(health.score, 0)
        assert.deepEqual(health.arrivalHours, Array(24).fill(0))
        assert.equal(health.quietHours, null)
        assert.deepEqual(health.noisySenders, [])
        assert.deepEqual(health.largestSenders, [])
        assert.equal(new Set(health.recommendations).size, 3)
        assert.ok(health.recommendations.every((tip) => typeof tip === 'string' && tip.trim()))
    }
})

test('cache rows and previews share a normalized address, with ratios based on all their messages', () => {
    const result = analyzeInboxHealth([
        { from: 'News Team <News@Example.ORG>', seen: false },
        { sender_address: '  NEWS@example.org ', seen: 0 },
        { ...message, seen: 1 },
        { ...message, seen: true },
        { address: 'other@example.org', seen: false },
    ])
    assert.equal(result.total, 5)
    assert.equal(result.unread, 3)
    assert.equal(result.unreadRatio, 0.6)
    assert.deepEqual(result.noisySenders, [
        { sender: address, total: 4, unread: 2, unreadRatio: 0.5, sizeBytes: 0, attachmentCount: 0 },
    ])
    assert.equal(result.score, 44)
})

test('sorts recurring unread by backlog, then unread share, then address regardless of input order', () => {
    const series = (name, unread, read = 0) => Array.from({ length: unread + read }, (_, i) => ({
        address: name + '@example.org', seen: i >= unread,
    }))
    const mails = [
        ...series('b', 2), ...series('c', 2, 1), ...series('d', 3, 6),
        ...series('a', 2), ...series('e', 1, 10), ...series('f', 0, 4),
    ]
    const result = analyzeInboxHealth(mails)
    assert.deepEqual(result.noisySenders.map((row) => row.sender), [
        'd@example.org', 'a@example.org', 'b@example.org', 'c@example.org',
    ])
    assert.deepEqual(analyzeInboxHealth(mails.toReversed()), result)
})

test('missing and unsafe addresses affect totals and hours but never create a filter or recommendation', () => {
    const mails = [undefined, 'bad', 'hidden\u202e@example.org', 'a@example.org,b@example.org']
        .flatMap((address) => Array(2).fill({ ...at(12), address, size: 100 }))
    const result = analyzeInboxHealth(mails, utc)
    assert.equal(result.total, 8)
    assert.equal(result.unread, 8)
    assert.equal(result.arrivalHours[12], 8)
    assert.deepEqual(result.noisySenders, [])
    assert.deepEqual(result.largestSenders, [])
    assert.doesNotMatch(result.recommendations.join(' '), /@/)
})

test('size ranking uses message bytes once, falls back to attachment sizes, and breaks ties by file count', () => {
    const { largestSenders } = analyzeInboxHealth([
        { ...message, size: 500, attachments: [{ size: 450 }] },
        { ...message, size_bytes: 500, attachment_count: 2, has_attachments: true },
        { address: 'a@example.org', attachments: [{ size: 600 }, { size: 400 }] },
        { address: 'b@example.org', size_bytes: 1500 },
        { address: 'c@example.org', attachmentCount: 4 },
        { address: 'd@example.org', has_attachments: true },
        { address: 'd@example.org', content_type: 'multipart/mixed; boundary=x' },
        { address: 'empty@example.org', attachment_count: 0, content_type: 'multipart/mixed' },
        { address: 'bad@example.org', size: -4, size_bytes: Infinity, attachment_count: -9 },
    ])
    assert.deepEqual(largestSenders.map(({ sender, sizeBytes, attachmentCount }) =>
        [sender, sizeBytes, attachmentCount]), [
        ['b@example.org', 1500, 0], [address, 1000, 3], ['a@example.org', 1000, 2],
        ['c@example.org', 0, 4], ['d@example.org', 0, 2],
    ])
})

test('bins RFC dates, ISO dates and cache timestamps in the requested zone, including midnight', () => {
    const mails = [
        at(21), { date: 'Thu, 01 Jan 2026 23:30:00 +0200' },
        { date_ms: 0, date_value: '2026-01-01T20:00:00Z' },
        { date: Date.UTC(2026, 0, 1, 12) },
    ]
    const { arrivalHours } = analyzeInboxHealth(mails, { timeZone: 'Europe/Istanbul' })
    const expected = Array(24).fill(0)
    expected[0] = 2
    expected[23] = 1
    expected[15] = 1
    assert.deepEqual(arrivalHours, expected)
    const local = new Date(mails[0].date_ms).getHours()
    assert.equal(analyzeInboxHealth([mails[0]]).arrivalHours[local], 1)
    assert.equal(analyzeInboxHealth([mails[0]], { timeZone: 'invalid' }).arrivalHours[local], 1)
})

test('malformed or incomplete dates cannot create a false quiet window or hide a sender', () => {
    const mails = [null, '', '0', 'nonsense', '2026-02-30T00:00:00Z', '2025-01-01', '25:77', Infinity, {}]
        .map((date) => ({ ...message, date, date_ms: 0 }))
    const result = analyzeInboxHealth(mails)
    assert.equal(result.noisySenders[0].unread, mails.length)
    assert.deepEqual(result.arrivalHours, Array(24).fill(0))
    assert.equal(result.quietHours, null)
})

test('finds a continuous eight-hour minimum across midnight and prefers 22:00 on equal traffic', () => {
    const all = Array.from({ length: 24 }, (_, h) => at(h))
    const busy = all.slice(4, 20)
    const quiet = analyzeInboxHealth([...all, ...busy], utc).quietHours
    assert.deepEqual(quiet, { start: 20, end: 4, arrivals: 8 })
    assert.equal(formatQuietHours(quiet), '20:00–04:00')
    assert.deepEqual(analyzeInboxHealth(all, utc).quietHours, { start: 22, end: 6, arrivals: 8 })
    assert.deepEqual(analyzeInboxHealth([...all.slice(0, 7), ...all.slice(15)], utc).quietHours,
        { start: 7, end: 15, arrivals: 0 })
})

test('score rewards clearing unread mail, stays bounded, and is independent of size and date coverage', () => {
    const scores = Array.from({ length: 21 }, (_, read) => analyzeInboxHealth(
        Array.from({ length: 20 }, (_, i) => ({ ...message, seen: i < read })),
    ).score)
    assert.equal(scores[0], 0)
    assert.equal(scores.at(-1), 100)
    assert.deepEqual(scores, scores.toSorted((a, b) => a - b))
    assert.equal(analyzeInboxHealth([{ ...at(10), size: 50000000, seen: true }]).score, 100)
})

test('uses only summary fields and gives specific, distinct, plain-language actions', () => {
    const preview = Object.freeze({
        ...at(12),
        get body() { throw new Error('must not read bodies') },
        get subject() { throw new Error('must not read subjects') },
    })
    const mails = Object.freeze([preview, preview, { address: 'files@example.org', size: 100, seen: true }])
    const health = analyzeInboxHealth(mails, utc)
    const tips = health.recommendations
    assert.equal(tips.length, 3)
    assert.match(tips[0], /Filter.*news@example.org/)
    assert.match(tips[1], /Review.*files@example.org/)
    assert.match(tips[2], /silencing.*22:00–06:00/)
    assert.doesNotMatch(tips.join(' '), /{{|undefined|NaN/)
    assert.deepEqual(analyzeInboxHealth(mails, utc), health)
})
