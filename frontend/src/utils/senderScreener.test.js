import assert from 'node:assert/strict'
import test from 'node:test'
import {
    autoApproveKnownContacts,
    clearScreenerState,
    getSenderDecision,
    isKnownContact,
    normalizeSenderAddress,
    normalizeSenderDomain,
    readScreenerState,
    setDomainDecision,
    setSenderDecision,
} from './senderScreener.js'

function createMemoryStorage() {
    const map = new Map()
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)) },
        removeItem: (key) => { map.delete(key) },
    }
}

test('normalizeSenderAddress and normalizeSenderDomain handle display names and casing', () => {
    assert.equal(normalizeSenderAddress('Alice <Alice.Smith@Example.COM>'), 'alice.smith@example.com')
    assert.equal(normalizeSenderAddress('  BOB@COMPANY.ORG  '), 'bob@company.org')
    assert.equal(normalizeSenderAddress('not-an-email'), '')

    assert.equal(normalizeSenderDomain('Alice <Alice@Example.COM>'), 'example.com')
    assert.equal(normalizeSenderDomain('@Sub.Domain.Org'), 'sub.domain.org')
    assert.equal(normalizeSenderDomain('invalid'), '')
})

test('per-account sender and domain decisions persist and follow precedence', () => {
    const storage = createMemoryStorage()

    setDomainDecision('acc-1', 'partner.org', 'approved', storage)
    setSenderDecision('acc-1', 'spammer@partner.org', 'blocked', storage)

    // Address decision overrides domain decision.
    assert.equal(getSenderDecision('acc-1', 'spammer@partner.org', { storage }), 'blocked')
    // Other addresses on the approved domain inherit approval.
    assert.equal(getSenderDecision('acc-1', 'hello@partner.org', { storage }), 'approved')
    // Unknown senders default to pending.
    assert.equal(getSenderDecision('acc-1', 'stranger@unknown.net', { storage }), 'pending')
    // Decisions are isolated per account.
    assert.equal(getSenderDecision('acc-2', 'hello@partner.org', { storage }), 'pending')
})

test('known-contact auto-approval approves known contacts without overriding explicit blocks', () => {
    const storage = createMemoryStorage()
    const contacts = [
        'Friend <friend@example.com>',
        { email: 'colleague@company.com' },
        { emails: [{ value: 'team@company.com' }] },
    ]

    assert.equal(isKnownContact('FRIEND@example.com', contacts), true)
    assert.equal(isKnownContact('team@company.com', contacts), true)
    assert.equal(isKnownContact('other@example.com', contacts), false)

    // Explicit block takes precedence over knownContacts lookup.
    setSenderDecision('acc-1', 'friend@example.com', 'blocked', storage)
    assert.equal(getSenderDecision('acc-1', 'friend@example.com', { knownContacts: contacts, storage }), 'blocked')
    assert.equal(getSenderDecision('acc-1', 'colleague@company.com', { knownContacts: contacts, storage }), 'approved')

    // Bulk auto-approval skips blocked senders and persists the rest.
    const added = autoApproveKnownContacts('acc-1', contacts, storage)
    assert.equal(added, 2)
    assert.equal(getSenderDecision('acc-1', 'friend@example.com', { storage }), 'blocked')
    assert.equal(getSenderDecision('acc-1', 'colleague@company.com', { storage }), 'approved')
    assert.equal(getSenderDecision('acc-1', 'team@company.com', { storage }), 'approved')
})

test('invalid decisions throw and clearScreenerState resets account state', () => {
    const storage = createMemoryStorage()
    assert.throws(() => setSenderDecision('acc-1', 'a@b.com', 'unknown', storage))
    assert.throws(() => setDomainDecision('acc-1', 'b.com', 'invalid', storage))

    setSenderDecision('acc-1', 'a@b.com', 'approved', storage)
    assert.equal(Object.keys(readScreenerState('acc-1', storage).addresses).length, 1)

    clearScreenerState('acc-1', storage)
    assert.deepEqual(readScreenerState('acc-1', storage), { addresses: {}, domains: {} })
})

test('an approval keeps its inbox category until the sender is decided on again', () => {
    const storage = createMemoryStorage()
    const entry = () => readScreenerState('acc-1', storage).addresses['news@shop.org']

    setSenderDecision('acc-1', 'News <news@shop.org>', 'approved', storage, 'newsletters')
    autoApproveKnownContacts('acc-1', ['friend@example.com'], storage)
    assert.equal(entry().splitKey, 'newsletters')

    setSenderDecision('acc-1', 'news@shop.org', 'approved', storage, 'made-up')
    assert.equal('splitKey' in entry(), false)
    setSenderDecision('acc-1', 'news@shop.org', 'blocked', storage, 'newsletters')
    assert.equal('splitKey' in entry(), false)
})
