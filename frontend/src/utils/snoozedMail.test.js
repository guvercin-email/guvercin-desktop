import test from 'node:test'
import assert from 'node:assert/strict'
import { loadSnoozedMail } from './snoozedMail.js'

function setup(status) {
    const store = new Map([['snoozed_mail_7', JSON.stringify([
        { key: 'future', subject: 'Later', until: Date.now() + 60_000 },
        { key: 'expired', subject: 'Past', until: 1 },
    ])]])
    globalThis.localStorage = {
        getItem: (key) => store.get(key) ?? null,
        removeItem: (key) => store.delete(key),
    }
    const posts = []
    globalThis.fetch = async (_url, options = {}) => {
        if (options.method === 'POST') {
            posts.push(JSON.parse(options.body))
            return new Response(null, { status })
        }
        return Response.json({ snoozes: [] })
    }
    return { store, posts }
}

test('legacy snoozes are migrated once', async () => {
    const { store, posts } = setup(204)
    await Promise.all([loadSnoozedMail(7), loadSnoozedMail(7)])
    await loadSnoozedMail(7)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].if_absent, true)
    assert.deepEqual(posts[0].entries.map((entry) => entry.key), ['future'])
    assert.equal(store.has('snoozed_mail_7'), false)
})

test('a failed migration keeps the local copy', async () => {
    const { store } = setup(500)
    await assert.rejects(loadSnoozedMail(7))
    assert.equal(store.has('snoozed_mail_7'), true)
})
