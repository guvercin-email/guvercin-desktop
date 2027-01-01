import assert from 'node:assert/strict'
import test from 'node:test'
import { buildColdVaultIndex, buildColdVaultManifest, planColdVault, verifyColdVaultManifest } from './coldVault.js'

const now = Date.parse('2026-03-15T15:32:17Z')
const options = { accountLabel: 'Former work' }
const mail = (id, overrides) => ({
    id: String(id), mailbox: 'INBOX', uid_validity: 5, account_id: 23,
    date: 'Mon, 01 Jan 2024 00:00:00 +0000', seen: true, flagged: false,
    name: 'Şirin', address: 'sender@example.org', subject: 'Yazışma',
    size: 3, raw: new Uint8Array([97, 98, 99]), ...overrides,
})
const ids = plan => plan.candidates.map(item => item.id)

test('UTC anniversaries and custom cutoffs are exclusive, including leap days', () => {
    const rows = [
        mail(1, { date: '2025-03-15T00:00:00Z' }),
        mail(2, { date: '2025-03-15T00:59:59+01:00' }),
        mail(3, { date_ms: Date.parse('2024-03-14T23:59:59.999Z') }),
    ]
    assert.deepEqual(ids(planColdVault(rows, { now })), ['2', '3'])
    assert.deepEqual(ids(planColdVault(rows, { now, years: 2 })), ['3'])
    assert.deepEqual(ids(planColdVault(rows, { cutoff: '2024-03-14' })), [])
    assert.deepEqual(ids(planColdVault(rows, { cutoff: '2025-03-16' })), ['1', '2', '3'])
    for (const cutoff of ['', '2025-02-29', 'garbage']) {
        assert.deepEqual(ids(planColdVault(rows, { cutoff })), [])
    }
    assert.equal(planColdVault([], { now: new Date('2024-02-29') }).beforeMs, Date.parse('2023-02-28'))
})

test('ignores invalid cache dates and treats offset-free ISO timestamps as UTC', () => {
    const rows = ['0', '2023-02-29T00:00:00Z', '2023-01-01T00:00:00'].map((date, id) => mail(id, { date }))
    const plan = planColdVault(rows, { now })
    assert.equal(plan.skipped.undated, 2)
    assert.deepEqual(ids(plan), ['2'])
    assert.equal(buildColdVaultIndex(plan.candidates)()[0].dateMs, Date.UTC(2023, 0, 1))
})

test('protects starred and unread independently, limits the account and never promises savings', () => {
    const rows = [mail(1), mail(2, { seen: false }), mail(3, { flagged: true }),
        mail(4, { unread: true, starred: true }), mail(5, { account_id: 22 })].map(Object.freeze)
    const config = { now, accountId: 23 }
    assert.deepEqual(ids(planColdVault(rows, config)), ['1'])
    assert.deepEqual(ids(planColdVault(rows, { ...config, excludeUnread: false })), ['1', '2'])
    assert.deepEqual(ids(planColdVault(rows, { ...config, excludeStarred: false })), ['1', '3'])
    const plan = planColdVault(rows, { ...config, excludeStarred: false, excludeUnread: false })
    assert.deepEqual(ids(plan), ['1', '2', '3', '4'])
    assert.equal(plan.estimatedBytes, 12)
    assert.equal(plan.potentialImapBytes, 12)
    assert.equal(plan.diskSavedBytes, 0)
    assert.equal(plan.imapSavedBytes, 0)
    assert.equal(plan.deleteFromServer, false)
})

test('planning only reads metadata and accounts separately for unavailable and unsafe rows', () => {
    const rows = [
        { role: 'drafts' }, { mailbox: 'Outbox' }, { pendingMutation: true },
        { date: 'bad' }, { date_ms: 0 }, { rawLength: 0 }, { rawAvailable: false },
        { size: 67108865 }, { rawLength: 2 }, { size: undefined }, { size: 67108864 },
    ].map((props, i) => Object.defineProperty(mail(i, props), 'raw', { get: () => assert.fail('raw read') }))
    const plan = planColdVault(rows, { now })
    assert.deepEqual(plan.skipped, { drafts: 1, outbox: 1, pending: 1, undated: 2, missing: 2, oversize: 1, incomplete: 1 })
    assert.equal(plan.unknownSizes, 1)
    assert.equal(plan.estimatedBytes, 67108864)
    assert.deepEqual(ids(plan), ['9', '10'])
})

test('stable SHA-256 over exact byte views, one content per digest, distinct folder and generation locations', async () => {
    const records = [
        mail(1, { raw: new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4) }),
        mail(1, { mailbox: 'Saved' }),
        mail(1, { uid_validity: 6, raw: new Uint8Array([255, 0, 128]), date: '2023-01-01' }),
    ]
    const manifest = await buildColdVaultManifest(records, options)
    assert.equal(manifest.format, 'guvercin-cold-vault-v1')
    assert.equal(manifest.accountLabel, options.accountLabel)
    assert.equal(manifest.messageCount, 2)
    assert.equal(manifest.locationCount, 3)
    assert.deepEqual(manifest.dateRange, { from: Date.parse('2023-01-01'), to: Date.parse('2024-01-01') })
    assert.equal(manifest.deleteFromServer, false)
    assert.equal(manifest.checksums[0].rawSha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    assert.match(manifest.inventorySha256, /^[a-f0-9]{64}$/)
    assert.doesNotMatch(JSON.stringify(manifest), /Şirin|Yazışma|sender@example/)
    assert.deepEqual(await buildColdVaultManifest(records.toReversed(), options), manifest)
    const copy = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(manifest))).reverse())
    assert.equal(await verifyColdVaultManifest(copy, records.toReversed()), true)
    assert.equal(buildColdVaultIndex(records)().length, 3)
    assert.equal(buildColdVaultIndex(records, copy)().length, 2)
    assert.equal((await buildColdVaultManifest([], options)).dateRange, null)
})

test('verification rejects changed bytes, searchable metadata, identity, policy or inventory', async () => {
    const rows = [mail(1)]
    const manifest = await buildColdVaultManifest(rows, options)
    for (const change of [
        { raw: new Uint8Array([97, 98, 98]) }, { address: 'other' }, { subject: 'other' },
        { hasAttachment: true }, { date: '2023-01-01' }, { uid_validity: 7 }, { mailbox: 'Other' },
    ]) {
        assert.equal(await verifyColdVaultManifest(manifest, [mail(1, change)]), false)
    }
    for (const change of [
        { accountLabel: 'Other' }, { format: 'v2' }, { inventorySha256: '' }, { checksums: [] },
        { deleteFromServer: true }, { extra: true }, { dateRange: null }, { messageCount: 2 },
    ]) {
        assert.equal(await verifyColdVaultManifest({ ...manifest, ...change }, rows), false)
    }
    assert.equal(await verifyColdVaultManifest(manifest, []), false)
    assert.equal(await verifyColdVaultManifest(manifest, rows, { accountLabel: 'Other' }), false)
})

test('requires complete original bytes and valid single-account locations, checks limits before and after read', async () => {
    for (const change of [
        { raw: undefined, preview_snippet: 'abc' }, { raw: 'abc' }, { raw: new Uint8Array(0) },
        { rawLength: 2 }, { size: 4 }, { date: '' }, { id: '' }, { uid_validity: -1 },
    ]) {
        await assert.rejects(buildColdVaultManifest([mail(1, change)], options))
    }
    await assert.rejects(buildColdVaultManifest([mail(1), mail(1, { mailbox: 'inbox' })], options))
    await assert.rejects(buildColdVaultManifest([mail(1), mail(2, { account_id: 24 })], options))
    const calls = []
    const readRaw = async (row, { maxBytes }) => {
        calls.push([row.id, maxBytes])
        return new Uint8Array([255, 254]).buffer
    }
    await assert.rejects(buildColdVaultManifest([mail(1, { size: 67108865 })], { ...options, readRaw }))
    await assert.rejects(buildColdVaultManifest([mail(1, { rawLength: 2 })], { ...options, readRaw }))
    assert.deepEqual(calls, [])
    await assert.rejects(buildColdVaultManifest([mail(2)], { ...options, readRaw }))
    assert.deepEqual(calls, [['2', 67108864]])
})

test('aborting an inventory stops subsequent reads', async () => {
    const controller = new AbortController()
    let reads = 0
    const readRaw = row => {
        reads++
        controller.abort()
        return row.raw
    }
    await assert.rejects(buildColdVaultManifest([mail(1), mail(2)], {
        ...options, signal: controller.signal, readRaw,
    }), { name: 'AbortError' })
    assert.equal(reads, 1)
})

test('offline index folds Turkish, combines filters and returns only headers in descending order', () => {
    const rows = [
        mail(1, { has_attachment: 1, body: 'secret', attachments: [{ name: 'secret' }] }),
        mail(2, { date: '2024-01-02T23:59:59.999Z', sender: 'Çağla', subject: 'İş' }),
        mail(3, { date: '2024-01-03', subject: 'Résumé', hasAttachment: true }),
    ]
    const search = buildColdVaultIndex(rows)
    rows[0].subject = 'changed'
    const find = filters => search(filters).map(item => item.uid)
    assert.deepEqual(find(), ['3', '2', '1'])
    assert.deepEqual(search({ hasAttachment: true }, 1).map(item => item.uid), ['3'])
    assert.deepEqual(search({}, 0), [])
    assert.deepEqual(find({ sender: 'Sirin', subject: 'yazisma', hasAttachment: true }), ['1'])
    assert.deepEqual(find({ query: ' cAGla ', hasAttachment: false }), ['2'])
    assert.deepEqual(find({ query: 'RESUME' }), ['3'])
    assert.deepEqual(find({ sender: 'example.org', subject: 'iş', hasAttachment: false }), [])
    assert.deepEqual(find({ from: '2024-01-01', to: '2024-01-02' }), ['2', '1'])
    assert.deepEqual(find({ from: '2024-01-03', to: '2024-01-02' }), [])
    assert.deepEqual(find({ to: 'bad' }), [])
    assert.deepEqual(find({ query: 'secret' }), [])
    assert.doesNotMatch(JSON.stringify(search()), /secret|raw|account_id/)
})
