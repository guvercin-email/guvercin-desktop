import assert from 'node:assert/strict'
import test from 'node:test'
import { createFolder, deleteFolder, emptyFolder, renameFolder, setFolderSubscription } from './foldersApi.js'

function mockFetch(t, respond) {
    const previous = globalThis.fetch
    const calls = []
    globalThis.fetch = async (url, options) => {
        calls.push([options.method, new URL(url).pathname, JSON.parse(options.body)])
        return respond()
    }
    t.after(() => { globalThis.fetch = previous })
    return calls
}

test('posts folder changes with the account and the exact mailbox names', async (t) => {
    const calls = mockFetch(t, () => new Response(null, { status: 204 }))
    const name = 'İş/2026'
    await createFolder(7, name)
    await renameFolder(7, name, 'Arşiv')
    await deleteFolder(7, name)
    await emptyFolder(7, 'Trash')
    await emptyFolder(7, 'Trash', true)
    await setFolderSubscription(7, name, true)
    await setFolderSubscription(7, name, false)

    assert.deepEqual(calls, [
        ['POST', '/api/folders/7/create', { name }],
        ['POST', '/api/folders/7/rename', { name, new_name: 'Arşiv' }],
        ['POST', '/api/folders/7/delete', { name }],
        ['POST', '/api/folders/7/empty', { name: 'Trash', confirm: false }],
        ['POST', '/api/folders/7/empty', { name: 'Trash', confirm: true }],
        ['POST', '/api/folders/7/subscribe', { name, subscribed: true }],
        ['POST', '/api/folders/7/subscribe', { name, subscribed: false }],
    ])
})

test('surfaces API errors and falls back to the HTTP status', async (t) => {
    let respond = () => Response.json({ message: 'Protected folder' }, { status: 400 })
    mockFetch(t, () => respond())
    await assert.rejects(deleteFolder(7, 'INBOX'), /Protected folder/)
    respond = () => new Response('unavailable', { status: 502 })
    await assert.rejects(createFolder(7, 'Work'), /\(502\)/)
})

test('requires an account before making a request', async (t) => {
    const calls = mockFetch(t, () => new Response(null, { status: 204 }))
    await assert.rejects(createFolder(null, 'Work'), /account is required/)
    assert.equal(calls.length, 0)
})
