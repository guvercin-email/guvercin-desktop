import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { generateArchiveProof, verifyArchiveProof } from './archiveProof.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const message = {
    from: ' Çağrı  <c@example.test> ',
    to: ['ada@example.test', 'ipek@example.test'],
    date: 'Fri, 1 Jan 2027 12:00:00 +0300',
    subject: 'I\u0307ş\r\n\t sözleşmesi ',
    messageId: '<123@example.test>',
    body: 'Tu\u0308rkçe ✉️\r\nİstanbul  \r📬\n',
    attachments: [
        { filename: 'sözleşme.pdf', bytes: Uint8Array.of(0, 255, 13, 10), size: 4 },
        { filename: 'boş.txt', bytes: new Uint8Array() },
    ],
}
const allPass = { valid: true, checks: { headers: true, body: true, attachments: true, bundle: true }, mismatches: [] }

test('v1 canonical bytes agree with an independent SHA-256 implementation', async () => {
    const manifest = {
        version: 'guvercin-proof-v1',
        algorithm: 'SHA-256',
        headers: hash('{"from":"Çağrı <c@example.test>","to":"ada@example.test, ipek@example.test","date":"Fri, 1 Jan 2027 12:00:00 +0300","subject":"İş sözleşmesi","messageId":"<123@example.test>"}'),
        bodyFormat: 'text',
        body: hash('Türkçe ✉️\nİstanbul  \n📬\n'),
        attachments: [
            { filename: 'sözleşme.pdf', size: 4, sha256: hash(Buffer.from('00ff0d0a', 'hex')) },
            { filename: 'boş.txt', size: 0, sha256: hash('') },
        ],
    }
    const expected = { ...manifest, bundle: hash(JSON.stringify(manifest)) }
    const proof = await generateArchiveProof(message)
    assert.equal(JSON.stringify(proof), JSON.stringify(expected))
    assert.deepEqual(await verifyArchiveProof(message, JSON.stringify(expected)), allPass)
    assert.deepEqual(await verifyArchiveProof(message, expected), allPass)
    assert.deepEqual(await generateArchiveProof(message), proof)
})

test('merged guvercin preview/content and normalized header inputs produce the same proof', async () => {
    const local = {
        from_name: 'Çağrı', from_address: 'c@example.test',
        recipient_to: message.to.join(', '),
        subject: 'İş sözleşmesi', date: message.date, message_id: message.messageId,
        plain_body: 'Türkçe ✉️\nİstanbul  \n📬\n', html_body: '',
        attachments: [
            { filename: 'sözleşme.pdf', size: 4, data_base64: 'AP8NCg==' },
            { name: 'boş.txt', size: 0, base64: '' },
        ],
    }
    const proof = await generateArchiveProof(message)
    assert.deepEqual(await generateArchiveProof(local), proof)
    const headers = {
        'Message-ID': message.messageId, SUBJECT: local.subject, Date: message.date,
        To: message.to.map(address => ({ address })), From: { name: 'Çağrı', email: 'c@example.test' },
    }
    assert.deepEqual(await generateArchiveProof({ headers, body: message.body, attachments: message.attachments }), proof)
})

test('Bcc is never read, hashed, or exported, even inside mixed-case header maps', async () => {
    const { from, to, subject, date, messageId, body } = message
    const headers = { from, to, subject, date, messageId }
    const secret = 'private@example.test'
    const clean = await generateArchiveProof({ headers, body })
    const hidden = {
        body, bcc: secret, cc: secret, raw: secret,
        headers: { ...headers, Bcc: secret, bCC: secret, get bcc() { throw new Error('Bcc accessed') } },
    }
    assert.deepEqual(await generateArchiveProof(hidden), clean)
    assert.deepEqual(await verifyArchiveProof(hidden, clean), allPass)
    const json = JSON.stringify(clean)
    for (const value of [secret, 'example.test', 'İstanbul', 'Çağrı', 'sözleşmesi']) {
        assert.ok(!json.includes(value))
    }
})

test('each selected header is bound, but case and spacing in the body matter', async () => {
    const proof = await generateArchiveProof(message)
    for (const field of ['from', 'to', 'subject', 'date', 'messageId']) {
        const report = await verifyArchiveProof({ ...message, [field]: 'changed' }, proof)
        assert.deepEqual(report.mismatches, ['headers', 'bundle'], field)
        assert.equal(report.valid, false)
    }
    for (const body of [message.body.toLowerCase(), message.body.trimEnd(), message.body.replace('  ', ' ')]) {
        const report = await verifyArchiveProof({ ...message, body }, proof)
        assert.deepEqual(report.mismatches, ['body', 'bundle'])
    }
})

test('multipart proofs cover both the plain and HTML alternatives without rendering remote content', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('network access') })
    const mail = { plain_body: 'İş', html_body: '<img src="https://example.test/image">İş' }
    const proof = await generateArchiveProof(mail)
    assert.equal(proof.body, hash(JSON.stringify({ plain: mail.plain_body, html: mail.html_body })))
    for (const part of ['plain_body', 'html_body']) {
        const report = await verifyArchiveProof({ ...mail, [part]: 'edited' }, proof)
        assert.deepEqual(report.mismatches, ['body', 'bundle'])
    }
    assert.equal(fetch.mock.callCount(), 0)
})

test('binary views respect offsets and lengths, attachment strings count UTF-8 bytes', async () => {
    const view = Uint8Array.of(42, 0, 255, 1).subarray(1, 3)
    const proof = await generateArchiveProof({
        body: view, attachments: [
            { filename: 'a', data: new DataView(view.buffer, 1, 2) },
            { filename: 'b', content: new Blob([view]) },
            { filename: 'c', content: 'ş' },
            new File([view], 'd'),
        ],
    })
    assert.equal(proof.body, hash(Uint8Array.of(0, 255)))
    assert.deepEqual(proof.attachments.map(file => file.sha256), [proof.body, proof.body, hash('ş'), proof.body])
    assert.deepEqual(proof.attachments.map(file => file.size), [2, 2, 2, 2])
})

test('renames, byte changes, removals, duplicates, and reordered attachments all fail', async () => {
    const proof = await generateArchiveProof(message)
    const [first, second] = message.attachments
    for (const attachments of [
        [{ ...first, filename: 'new.pdf' }, second],
        [{ ...first, bytes: [0, 254, 13, 10] }, second],
        [first], [first, second, second], [second, first],
    ]) {
        const report = await verifyArchiveProof({ ...message, attachments }, proof)
        assert.deepEqual(report.checks, { headers: true, body: true, attachments: false, bundle: false })
        assert.deepEqual(report.mismatches, ['attachments', 'bundle'])
    }
})

test('supplied digest, attachment metadata and bundle edits fail independently', async () => {
    const proof = await generateArchiveProof(message)
    for (const key of ['headers', 'body', 'bundle']) {
        const report = await verifyArchiveProof(message, { ...proof, [key]: hash('different') })
        assert.deepEqual(report.mismatches, key === 'bundle' ? ['bundle'] : [key, 'bundle'])
    }
    for (const edit of [{ filename: 'x' }, { size: 3 }, { sha256: hash('different') }]) {
        const changed = structuredClone(proof)
        Object.assign(changed.attachments[0], edit)
        assert.deepEqual((await verifyArchiveProof(message, changed)).mismatches, ['attachments', 'bundle'])
    }
})

test('accepts reordered JSON, indentation and punctuation in filenames, rejects ambiguous or unsupported JSON', async () => {
    const mail = { body: '', attachments: [{ filename: 'file:"a":\\test', bytes: [] }] }
    const proof = await generateArchiveProof(mail)
    const reordered = Object.fromEntries(Object.entries(proof).reverse())
    reordered.attachments = proof.attachments.map(({ filename, size, sha256 }) => ({ size, sha256, filename }))
    assert.deepEqual(await verifyArchiveProof(mail, JSON.stringify(reordered, null, 2)), allPass)
    for (const input of [
        null, undefined, '', '{', '[]', {}, { ...proof, version: 'v2' }, { ...proof, algorithm: 'MD5' },
        { ...proof, bcc: '' }, { ...proof, attachments: [null] }, { ...proof, attachments: {} },
        { ...proof, attachments: [{ ...proof.attachments[0], extra: true }] },
        JSON.stringify(proof).replace('{', '{"body":"shadowed",'),
    ]) {
        const report = await verifyArchiveProof(mail, input)
        assert.equal(report.valid, false)
        assert.deepEqual(report.mismatches, ['invalid-proof'])
        assert.ok(Object.values(report.checks).every(check => check === false))
    }
})

test('incomplete local data cannot yield a proof or a successful verification', async () => {
    const proof = await generateArchiveProof(message)
    for (const invalid of [
        {}, { body: '\ud800' }, { body: '', attachments: 'missing' },
        { ...message, Subject: 'ambiguous' },
        { ...message, attachments: [{ filename: 'a', size: 0, sha256: hash('') }] },
        { ...message, attachments: [{ filename: 'a', data_base64: '$%' }] },
        { ...message, attachments: [{ filename: 'a', bytes: [0], size: 2 }] },
        { ...message, attachments: [{ filename: 'a', bytes: [256] }] },
    ]) {
        await assert.rejects(generateArchiveProof(invalid))
        const report = await verifyArchiveProof(invalid, proof)
        assert.equal(report.valid, false)
        assert.deepEqual(report.mismatches, ['unavailable'])
    }
})
