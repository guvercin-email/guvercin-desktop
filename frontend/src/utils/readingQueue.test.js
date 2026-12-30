import test from 'node:test'
import assert from 'node:assert/strict'
import { changeReadingFolder, readingIdentity, readingKey, readingMinutes, readingQueue, readingSource, setReadLater } from './readingQueue.js'

const first = { mailbox: 'INBOX', uid: '42', uid_validity: 1 }

test('only known IMAP generations can be saved or restored, including demo previews', () => {
    assert.deepEqual(readingIdentity({ id: 42, uidValidity: '1' }, 'Inbox'), first)
    for (const uid_validity of [undefined, null, 0, '0', false, '1.5', NaN, Infinity, -1, 4294967296, {}, '1e2']) {
        assert.deepEqual(readingQueue([{ ...first, uid_validity }]), [])
    }
    for (const bad of [{ uid: '' }, { uid: {} }, { mailbox: '' }, { isImported: true }]) {
        assert.equal(readingIdentity({ ...first, ...bad }), null)
    }
    assert.deepEqual(readingQueue(null), [])
    assert.equal(readingIdentity({ id: '42', uid_validity: 7 }), null)
})

test('preserves insertion order even for 51 items, saves only identity and never mutates flags', () => {
    const mail = Object.freeze({ ...first, seen: false, labels: ['a'], subject: 'secret', plain_body: 'private' })
    const second = { ...first, mailbox: 'Work' }
    const third = { ...first, uid_validity: 2 }
    const queue = readingQueue([mail, second, third, mail])
    assert.deepEqual(queue, [first, second, third])
    assert.deepEqual(setReadLater(queue, second, true), queue)
    assert.deepEqual(setReadLater(queue, first, false), [second, third])
    assert.deepEqual(setReadLater([], mail, true), [first])
    const long = Array.from({ length: 51 }, (_, i) => ({ ...first, uid: String(i + 1) }))
    assert.deepEqual(readingQueue(long), long)
    assert.notEqual(readingKey(second), readingKey(first))
})

test('never substitutes a non-anchor, another folder, or a recycled UID', () => {
    const anchor = { mailbox: 'INBOX', uid: '42', uidValidity: 1, isAnchor: true, subject: 'a', from: { address: 'b' } }
    const resolve = (overrides) => readingSource(first, { messages: [{ ...anchor, ...overrides }] })
    assert.deepEqual(resolve({}), { subject: 'a', sender: 'b', target: { mailbox: 'INBOX', uid: '42', uidValidity: 1 } })
    for (const changes of [{ uidValidity: 2 }, { uidValidity: null }, { uid: '43' }, { mailbox: 'Sent' }, { isAnchor: false }]) {
        assert.equal(resolve(changes), null)
    }
    assert.equal(readingSource(first, { messages: [] }), null)
})

test('folder lifecycle preserves identity and neighboring entries', () => {
    const rows = ['A', 'A/B', 'AB', 'A.B'].map((mailbox) => ({ ...first, mailbox }))
    assert.deepEqual(changeReadingFolder(rows, 'A', 'X').map((item) => item.mailbox), ['X', 'X/B', 'AB', 'A.B'])
    assert.deepEqual(changeReadingFolder(rows, 'A'), rows.slice(2))
})

test('only available plain text gives a duration', () => {
    assert.equal(readingMinutes(null), null)
    assert.equal(readingMinutes('  \n '), null)
    assert.equal(readingMinutes('word '.repeat(200)), 1)
    assert.equal(readingMinutes('word\n'.repeat(201)), 2)
})

test('real demo previews reopen in the right folder without changing read status', async (t) => {
    const { installMockApi } = await import('../demo/server.js')
    const { normalizeThread, threadByMessagePath } = await import('./threadApi.js')
    const origin = 'https://guvercin-demo.invalid'
    const previous = globalThis.window
    t.after(() => { globalThis.window = previous })
    globalThis.window = { location: { origin }, fetch: () => assert.fail('Unexpected network request') }
    installMockApi()
    const get = async (path) => (await window.fetch(origin + path)).json()
    for (const mailbox of ['INBOX', 'Sent']) {
        const listPath = '/api/offline/1/local-list?mailbox=' + mailbox
        const { mails: [preview] } = await get(listPath)
        const item = readingIdentity(preview, mailbox)
        const thread = normalizeThread(await get(threadByMessagePath(1, item)))
        const source = readingSource(item, thread)
        assert.equal(source.subject, preview.subject)
        assert.deepEqual(source.target, { mailbox, uid: preview.id, uidValidity: 1 })
        assert.equal((await get(listPath)).mails[0].seen, preview.seen)
    }
})
