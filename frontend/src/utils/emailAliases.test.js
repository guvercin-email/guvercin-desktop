import assert from 'node:assert/strict'
import test from 'node:test'
import {
    createAliasDirectory, filterAliases, generateCatchAllAlias, generatePlusAlias,
    MAX_BACKUP_BYTES, MAX_NOTE_LENGTH, MAX_SERVICE_LENGTH, randomAliasTag, sanitizeLocalPart,
} from './emailAliases.js'

const shop = { address: 'me+shop@example.org', service: 'Çiçek Shop', note: 'Receipts' }
const travel = { address: 'trip.x7k2@customdomain.com', service: 'Rail' }

function memoryStorage() {
    const items = new Map()
    return {
        getItem: key => items.get(key) ?? null,
        setItem: (key, value) => items.set(key, value),
    }
}

test('deterministic tags keep the mailbox intact and normalize only the domain and generated part', () => {
    assert.equal(generatePlusAlias('Me.Smith+old@Mail.Example.ORG', 'Néws'), 'Me.Smith+old+news@mail.example.org')
    assert.equal(generatePlusAlias('me@example.org', 'x7k2', 'Shop'), 'me+shop.x7k2@example.org')
    assert.equal(generateCatchAllAlias('CustomDomain.com', 'Shop', 'x7k2'), 'shop.x7k2@customdomain.com')
    assert.equal(generateCatchAllAlias('example.org', '商店', 'x7k2'), 'x7k2@example.org')
})

test('random defaults use Web Crypto and opaque tags without exposing a label or base mailbox', t => {
    let byte = 0
    t.mock.method(globalThis.crypto, 'getRandomValues', bytes => bytes.fill(byte++))
    assert.equal(generatePlusAlias('me@example.org'), 'me+aaaaaaaaaaaa@example.org')
    assert.equal(generateCatchAllAlias('example.org'), 'bbbbbbbbbbbb@example.org')
    assert.equal(generateCatchAllAlias('example.org', 'Shop'), 'shop.cccccccccccc@example.org')
    assert.equal(randomAliasTag(), 'dddddddddddd')
})

test('entropy failures do not fall back to a predictable tag', t => {
    t.mock.method(globalThis.crypto, 'getRandomValues', () => { throw new Error('Unavailable') })
    assert.throws(() => generatePlusAlias('me@example.org'), /Unavailable/)
    assert.throws(() => generateCatchAllAlias('example.org'), /Unavailable/)
})

test('sanitization removes delimiters, controls, bidi overrides and empty dot segments', () => {
    assert.equal(sanitizeLocalPart('..A\0\r\n:@<>(),;[]" +B...c_2-\u202e.'), 'ab.c_2-')
    assert.equal(sanitizeLocalPart('a'.repeat(63) + '.z'), 'a'.repeat(63))
    assert.equal(sanitizeLocalPart('İ'.repeat(100)), 'i'.repeat(64))
    assert.throws(() => generatePlusAlias('me@example.org', ' ..@\0'))
    assert.throws(() => generateCatchAllAlias('example.org', 'shop', '+++'))
})

test('length limits retain full suffixes and never truncate the delivery mailbox', () => {
    const service = 'a'.repeat(120)
    assert.equal(generatePlusAlias('me@example.org', service), 'me+' + 'a'.repeat(61) + '@example.org')
    for (const address of [
        generateCatchAllAlias('example.org', service, 'x7k2'),
        generatePlusAlias('me@example.org', 'x7k2', service),
    ]) {
        const [local] = address.split('@')
        assert.equal(local.length, 64)
        assert.ok(local.endsWith('.x7k2'))
    }
    const domain = ['x'.repeat(63), 'y'.repeat(63), 'z'.repeat(63), 'org'].join('.')
    assert.equal(generateCatchAllAlias(domain, service, 'x7k2').length, 254)
    assert.equal(generatePlusAlias('a'.repeat(62) + '@example.org', 'x').split('@')[0].length, 64)
    assert.throws(() => generatePlusAlias('a'.repeat(63) + '@example.org', 'x'))
    assert.throws(() => generatePlusAlias('a'.repeat(60) + '@example.org'))
})

test('invalid domains and unsafe source mailboxes fail closed', () => {
    for (const domain of ['', 'local', 'a..org', '-x.org', 'a-.com', 'a_b.test', 'a.com.',
        'a.org/b', 'a.org:80', 'a.org\n', 'b@x.org', 'a'.repeat(64) + '.com', 'a.例子']) {
        assert.throws(() => generateCatchAllAlias(domain, 'site', 'tag'), domain)
        assert.throws(() => generatePlusAlias('me@' + domain, 'tag'), domain)
    }
    for (const email of ['@x.org', 'a', 'a..b@x.org', '.a@x.org', 'a.@x.org', '"a b"@x.org',
        'a\r\nb@x.org', 'a\u202e@x.org', 'a b@x.org', 'a'.repeat(65) + '@x.org']) {
        assert.throws(() => generatePlusAlias(email, 'tag'), email)
    }
})

test('accounts have independent durable directories and no shared fallback account', () => {
    const storage = memoryStorage()
    for (const id of [undefined, null, '', ' ', ' a ', {}, NaN]) {
        assert.throws(() => createAliasDirectory(id, storage))
    }
    const directory = createAliasDirectory(1, storage)
    assert.deepEqual(directory.list(), [])
    const [entry] = directory.add({ ...shop, service: '  Çiçek Shop ', secret: 'omit' })
    assert.deepEqual(entry, { ...shop, status: 'active', lastUsedAt: null, createdAt: entry.createdAt })
    assert.equal(new Date(entry.createdAt).toISOString(), entry.createdAt)
    entry.service = 'changed'
    assert.equal(createAliasDirectory('1', storage).list()[0].service, shop.service)
    assert.deepEqual(createAliasDirectory(2, storage).list(), [])
})

test('updates re-read storage, track successful use and prevent reuse of disabled or deleted rows', () => {
    const storage = memoryStorage()
    const a = createAliasDirectory('me', storage)
    const b = createAliasDirectory('me', storage)
    a.add(shop)
    b.add(travel)
    const used = a.markUsed(shop.address)[1]
    assert.ok(Date.parse(used.lastUsedAt) >= Date.parse(used.createdAt))
    b.setStatus(shop.address, 'disabled')
    assert.throws(() => a.markUsed(shop.address))
    assert.throws(() => a.setStatus(shop.address, 'other'))
    assert.deepEqual(a.setStatus(shop.address, 'active')[1], used)
    assert.equal(b.remove(shop.address).length, 1)
    assert.throws(() => a.markUsed(shop.address))
    assert.deepEqual(a.list().map(item => item.address), [travel.address])
})

test('search folds case and accents, combines status with service or address and excludes private notes', () => {
    const directory = createAliasDirectory('me', memoryStorage())
    directory.add(shop)
    directory.add(travel)
    const items = directory.setStatus(shop.address, 'disabled')
    assert.deepEqual(filterAliases(items), items)
    assert.deepEqual(filterAliases(items, { query: ' CICEK ', status: 'disabled' }), [items[1]])
    assert.deepEqual(filterAliases(items, { query: 'shop', status: 'active' }), [])
    assert.deepEqual(filterAliases(items, { query: 'CUSTOMDOMAIN' }), [items[0]])
    assert.deepEqual(filterAliases(items, { status: 'active' }), [items[0]])
    assert.deepEqual(filterAliases(items, { query: 'Receipts' }), [])
})

test('duplicate addresses, bad metadata and invalid local parts leave the directory intact', () => {
    const directory = createAliasDirectory('me', memoryStorage())
    const before = directory.add(shop)
    for (const fields of [
        { address: 'me+shop@EXAMPLE.ORG' }, { address: 'a'.repeat(65) + '@example.org' },
        { address: 'a\nb@example.org' }, { service: ' ' }, { service: 'a\u202eb' },
        { service: 'a'.repeat(MAX_SERVICE_LENGTH + 1) }, { note: 'n'.repeat(MAX_NOTE_LENGTH + 1) },
    ]) {
        assert.throws(() => directory.add({ ...travel, ...fields }))
    }
    assert.deepEqual(directory.list(), before)
})

test('JSON restores all fields for the same account and merges without replacing local decisions', () => {
    const source = createAliasDirectory(7, memoryStorage())
    source.add(shop)
    source.markUsed(shop.address)
    source.add(travel)
    const backup = source.exportJSON()
    const restored = createAliasDirectory('7', memoryStorage())
    assert.deepEqual(restored.importJSON(backup), source.list())
    restored.remove(travel.address)
    restored.setStatus(shop.address, 'disabled')
    const merged = restored.importJSON(backup)
    assert.equal(merged[0].status, 'disabled')
    assert.equal(merged[1].address, travel.address)
    assert.deepEqual(restored.importJSON(backup), merged)
    assert.throws(() => createAliasDirectory(8, memoryStorage()).importJSON(backup))
})

test('malformed, oversized, duplicate or partially invalid backups are rejected atomically', () => {
    const directory = createAliasDirectory('me', memoryStorage())
    directory.add(shop)
    const before = directory.exportJSON()
    const data = JSON.parse(before)
    const item = data.aliases[0]
    for (const json of ['{', 'null', '[]', 'ü'.repeat(MAX_BACKUP_BYTES / 2 + 1),
        JSON.stringify({ ...data, version: 2 }), JSON.stringify({ ...data, aliases: {} }),
        ...[{}, null, { status: 'unknown' }, { note: 1 }, { address: 'bad' },
            { createdAt: '2026-02-31T00:00:00.000Z' }, { lastUsedAt: 'yesterday' }]
            .map(patch => JSON.stringify({ ...data, aliases: [
                { ...item, ...travel }, patch === null ? null : { ...item, address: travel.address, ...patch },
            ] })),
    ]) {
        assert.throws(() => directory.importJSON(json))
        assert.equal(directory.exportJSON(), before)
    }
})

test('corrupt storage and quota failures are surfaced without a destructive reset', () => {
    const storage = memoryStorage()
    const directory = createAliasDirectory(1, storage)
    directory.add(shop)
    const before = directory.exportJSON()
    storage.setItem = () => { throw new Error('quota') }
    assert.throws(() => directory.remove(shop.address), /quota/)
    assert.equal(directory.exportJSON(), before)
    storage.getItem = () => '{'
    assert.throws(() => directory.list(), SyntaxError)
    assert.throws(() => directory.add(travel), SyntaxError)
})
