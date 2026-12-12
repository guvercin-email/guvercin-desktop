import assert from 'node:assert/strict'
import test from 'node:test'
import {
    deleteFollowUp,
    listFollowUps,
    listMutedThreads,
    muteThread,
    saveFollowUp,
    setFollowUpStatus,
    unmuteThread,
} from './followupsApi.js'

test('speaks the follow-up and muted-thread endpoints', async (t) => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { pathname, search } = new URL(url)
        calls.push([options.method, pathname + search, options.body && JSON.parse(options.body)])
        const isEmpty = options.method === 'DELETE' || (options.method === 'POST' && pathname.includes('muted'))
        if (isEmpty) return new Response(null, { status: 204 })
        return new Response(JSON.stringify({ follow_ups: ['f'], muted_threads: ['m'] }))
    })

    assert.deepEqual(await listFollowUps(1), ['f'])
    await saveFollowUp(1, { messageId: '<a@b>', dueAtMs: 5 })
    await setFollowUpStatus(1, 2, 'completed')
    await deleteFollowUp(1, 2)
    assert.deepEqual(await listMutedThreads(1), ['m'])
    await muteThread(1, '<a@b>')
    await unmuteThread(1, '<a@b>&c')

    assert.deepEqual(calls, [
        ['GET', '/api/follow-ups/1', undefined],
        ['POST', '/api/follow-ups/1', { message_id: '<a@b>', subject: '', recipient: '', due_at_ms: 5 }],
        ['POST', '/api/follow-ups/1', { id: 2, status: 'completed' }],
        ['DELETE', '/api/follow-ups/1?id=2', undefined],
        ['GET', '/api/muted-threads/1', undefined],
        ['POST', '/api/muted-threads/1', { thread_key: '<a@b>' }],
        ['DELETE', '/api/muted-threads/1?thread_key=%3Ca%40b%3E%26c', undefined],
    ])
})
