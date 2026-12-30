import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeSenderDossier } from './senderDossier.js'

const address = 'ada@example.org'
const preview = (id, fields = {}) => ({ address, id, seen: true, ...fields })

test('empty or unavailable caches have no invented dates, messages or open rate', () => {
    const empty = {
        address, domain: 'example.org', isFreeWebmail: false, isNewsletter: false,
        firstSeenMs: null, lastSeenMs: null, totalReceived: 0, unreadCount: 0,
        openRate: 0, attachmentCount: 0, recentMessages: [],
    }
    for (const cache of [undefined, null, {}, [], [null, {}, { address: 'other@example.org' }]]) {
        assert.deepEqual(analyzeSenderDossier(address, cache), empty)
    }
})

test('matches only the full sender address and ignores sent mail and unrelated list signals', () => {
    const result = analyzeSenderDossier('  ADA@Example.org\t', [
        preview('7', { address: ' Ada@example.ORG ', date: '2026-05-01', seen: false }),
        { id: '6', from: 'Ada <ADA@EXAMPLE.ORG>', seen: true },
        preview('5', { address: 'notada@example.org', list_id: 'unrelated' }),
        preview('4', { address: 'ada+tag@example.org' }),
        preview('3', { address: 'ada@example.org.test', has_attachments: true }),
        preview('2', { is_sent: true }),
        preview('1', { isSent: true }),
    ])
    assert.equal(result.address, address)
    assert.equal(result.totalReceived, 2)
    assert.equal(result.unreadCount, 1)
    assert.equal(result.openRate, 0.5)
    assert.equal(result.attachmentCount, 0)
    assert.equal(result.isNewsletter, false)
    assert.deepEqual(result.recentMessages.map(mail => mail.id), ['7', '6'])
})

test('invalid addresses never match missing or unsafe senders', () => {
    for (const sender of [undefined, null, 1, '', '  ', 'bad', 'a\u202eb@example.org', 'a@b.org,ada@example.org']) {
        const result = analyzeSenderDossier(sender, [{ address: sender }, {}, preview('1')])
        assert.equal(result.address, '')
        assert.equal(result.domain, '')
        assert.equal(result.totalReceived, 0)
    }
})

test('compares RFC mail dates and ISO offsets by instant, including the epoch', () => {
    const result = analyzeSenderDossier(address, [
        preview('a', { date: '2026-03-13T00:30:00+03:00' }),
        preview('b', { date: 'Thu, 12 Mar 2026 22:00:00 +0000' }),
        preview('c', { date: '1970-01-01' }),
    ])
    assert.equal(result.firstSeenMs, 0)
    assert.equal(result.lastSeenMs, Date.UTC(2026, 2, 12, 22))
    assert.deepEqual(result.recentMessages.map(mail => mail.id), ['b', 'a', 'c'])
    assert.equal(result.openRate, 1)
})

test('bad dates count toward the totals but sort last and cannot move either endpoint', () => {
    const bad = [undefined, 'garbage', '0', null, {}, '2026-02-29', '2026-13-01', '30 Feb 2024 12:00:00 +0000']
        .map((date, id) => preview(id, { date, seen: false, date_ms: Infinity }))
    const unknown = analyzeSenderDossier(address, bad)
    assert.equal(unknown.totalReceived, bad.length)
    assert.equal(unknown.openRate, 0)
    assert.equal(unknown.firstSeenMs, null)
    assert.equal(unknown.lastSeenMs, null)
    const mixed = analyzeSenderDossier(address, [...bad, preview(8, { date: '2024-02-29' })])
    assert.equal(mixed.firstSeenMs, Date.UTC(2024, 1, 29))
    assert.equal(mixed.lastSeenMs, mixed.firstSeenMs)
    assert.deepEqual(mixed.recentMessages.map(mail => mail.id), [8, 0, 1, 2, 3])
})

test('keeps the newest five clickable summaries in stable order without mutating the cache', () => {
    const cache = Object.freeze([2, 8, 1, 5, 6, 3, 4, 7].map(id => Object.freeze(preview(id, {
        subject: '  Same subject  ', date_ms: id === 5 ? 6 : id, mailbox: 'Archive', uid_validity: 77,
        preview_snippet: 'Private text',
    }))))
    const result = analyzeSenderDossier(address, cache)
    assert.equal(result.totalReceived, 8)
    assert.equal(result.firstSeenMs, 1)
    assert.deepEqual(result.recentMessages.map(mail => mail.id), [8, 7, 5, 6, 4])
    assert.deepEqual(result.recentMessages[0], {
        id: 8, subject: 'Same subject', mailbox: 'Archive', uid_validity: 77, dateMs: 8,
    })
})

test('rows without usable ids still contribute to dates, counts and the read fraction', () => {
    const result = analyzeSenderDossier(address, [
        preview(undefined, { date: '2025-01-01' }), preview(' '), preview('3', { seen: false }),
    ])
    assert.equal(result.firstSeenMs, Date.UTC(2025, 0, 1))
    assert.equal(result.openRate, 2 / 3)
    assert.deepEqual(result.recentMessages.map(mail => mail.id), ['3'])
})

test('counts messages with files once and uses the MIME hint only without explicit data', () => {
    const result = analyzeSenderDossier(address, [
        preview('1', { has_attachments: true, attachments: [{}, {}] }),
        preview('2', { attachments: [{}, {}] }),
        preview('3', { content_type: 'Multipart/Mixed; boundary=files' }),
        preview('4', { content_type: 'multipart/alternative' }),
        preview('5', { has_attachments: false, content_type: 'multipart/mixed' }),
        preview('6', { attachments: [] }),
    ])
    assert.equal(result.attachmentCount, 3)
})

test('accepts normalized thread summaries and carries their mailbox identity', () => {
    const result = analyzeSenderDossier(address, [{
        from: { address }, uid: '42', mailbox: 'Work', uidValidity: 123,
        dateMs: 5000, isUnread: false, hasAttachments: true, subject: 'Plan',
    }])
    assert.equal(result.openRate, 1)
    assert.equal(result.attachmentCount, 1)
    assert.deepEqual(result.recentMessages, [
        { id: '42', mailbox: 'Work', uid_validity: 123, dateMs: 5000, subject: 'Plan' },
    ])
})

test('webmail classification uses exact domains and does not imply bulk mail', () => {
    for (const domain of ['GMAIL.COM', 'outlook.com', 'proton.me', 'yahoo.com']) {
        const result = analyzeSenderDossier(`ada@${domain}`, [])
        assert.equal(result.domain, domain.toLowerCase())
        assert.equal(result.isFreeWebmail, true)
        assert.equal(result.isNewsletter, false)
    }
    assert.equal(analyzeSenderDossier('ada@team.gmail.com', []).isFreeWebmail, false)
})

test('newsletter signals include list metadata, bulk headers and inbox subject heuristics', () => {
    for (const signal of [
        { list_id: 'digest.example.org' },
        { list_unsubscribe: '<mailto:leave@example.org>' },
        { headers: { PrEcEdEnCe: 'BULK' } },
        { subject: 'Weekly digest' },
    ]) {
        const result = analyzeSenderDossier(address, [preview('1'), preview('2', signal)])
        assert.equal(result.isNewsletter, true)
    }
    assert.equal(analyzeSenderDossier(address, [preview('1', { subject: 'Lunch?' })]).isNewsletter, false)
    const sender = 'newsletter@example.org'
    assert.equal(analyzeSenderDossier(sender, [{ from: { address: sender } }]).isNewsletter, true)
})
