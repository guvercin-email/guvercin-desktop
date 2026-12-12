import assert from 'node:assert/strict'
import test from 'node:test'
import { createSavedSearch, deleteSavedSearch, listSavedSearches } from './savedSearchesApi.js'

function mockFetch(t, respond) {
    const previous = globalThis.fetch
    const calls = []
    globalThis.fetch = async (url, options) => {
        calls.push([options.method, new URL(url).pathname, options.body && JSON.parse(options.body)])
        return respond()
    }
    t.after(() => { globalThis.fetch = previous })
    return calls
}

test('lists, creates and deletes saved searches', async (t) => {
    const record = { id: 3, name: 'Unread', query: { keywords: 'is:unread' } }
    const calls = mockFetch(t, () => Response.json(record))

    assert.deepEqual(await createSavedSearch(7, 'Unread', record.query), record)
    await listSavedSearches(7)
    await deleteSavedSearch(7, 3)

    assert.deepEqual(calls, [
        ['POST', '/api/saved-searches/7', { name: 'Unread', query: record.query }],
        ['GET', '/api/saved-searches/7', undefined],
        ['DELETE', '/api/saved-searches/7/3', undefined],
    ])
})

test('reports the backend message, or the status without one', async (t) => {
    let response = () => Response.json({ message: 'A saved search with this name exists.' }, { status: 400 })
    mockFetch(t, () => response())
    await assert.rejects(createSavedSearch(7, 'a', {}), /name exists/)
    response = () => new Response('oops', { status: 500 })
    await assert.rejects(listSavedSearches(7), /\(500\)/)
})

test('refuses to call without an account', async (t) => {
    const calls = mockFetch(t, () => Response.json([]))
    await assert.rejects(listSavedSearches(null), /account is required/)
    assert.equal(calls.length, 0)
})
