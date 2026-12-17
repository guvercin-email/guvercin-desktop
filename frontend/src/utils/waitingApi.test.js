import assert from 'node:assert/strict'
import test from 'node:test'
import {
    daysWaiting,
    deleteWaiting,
    effectiveStatus,
    groupWaiting,
    listWaiting,
    remindWaitingAt,
    reopenWaiting,
    resolveWaiting,
    snoozeWaiting,
    trackWaiting,
} from './waitingApi.js'

test('speaks the waiting-for endpoints', async (t) => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { pathname, search } = new URL(url)
        calls.push([options.method, pathname + search, options.body && JSON.parse(options.body)])
        if (options.method === 'DELETE') return new Response(null, { status: 204 })
        return new Response(JSON.stringify({ items: [{ id: 1 }], id: 1 }))
    })

    assert.deepEqual(await listWaiting(3), [{ id: 1 }])
    await listWaiting(3, 'overdue')
    await listWaiting(3, 'bogus')
    await trackWaiting(3, { mailbox: 'Sent', uid: 42, messageId: '<a@b>', remindAfter: Date.UTC(2030, 0, 1) })
    await trackWaiting(3, { mailbox: 'Sent', uid: '7' })
    await snoozeWaiting(3, 1)
    await remindWaitingAt(3, 1, '2030-02-01T00:00:00Z')
    await resolveWaiting(3, 1)
    await reopenWaiting(3, 1)
    assert.equal(await deleteWaiting(3, 1), undefined)

    assert.deepEqual(calls, [
        ['GET', '/api/waiting/3', undefined],
        ['GET', '/api/waiting/3?status=overdue', undefined],
        ['GET', '/api/waiting/3', undefined],
        ['POST', '/api/waiting/3', { mailbox: 'Sent', uid: '42', message_id: '<a@b>', remind_after: '2030-01-01T00:00:00.000Z' }],
        ['POST', '/api/waiting/3', { mailbox: 'Sent', uid: '7' }],
        ['PATCH', '/api/waiting/3/1', { snooze_days: 2 }],
        ['PATCH', '/api/waiting/3/1', { remind_after: '2030-02-01T00:00:00Z' }],
        ['PATCH', '/api/waiting/3/1', { status: 'resolved' }],
        ['PATCH', '/api/waiting/3/1', { status: 'waiting' }],
        ['DELETE', '/api/waiting/3/1', undefined],
    ])
})

test('surfaces server error messages', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
        new Response(JSON.stringify({ status: 'error', message: 'nope' }), { status: 400 }),
    )
    await assert.rejects(() => snoozeWaiting(1, 1), /nope/)
})

test('days waiting and effective status', () => {
    const now = Date.UTC(2030, 0, 10, 12)
    assert.equal(daysWaiting({ days_waiting: 4 }, now), 4)
    assert.equal(daysWaiting({ sent_at: '2030-01-07T13:00:00Z' }, now), 2)
    assert.equal(daysWaiting({ sent_at: 'garbage' }, now), 0)
    assert.equal(daysWaiting({ sent_at: '2030-02-01T00:00:00Z' }, now), 0)

    assert.equal(effectiveStatus({ status: 'resolved', remind_after: '2000-01-01T00:00:00Z' }, now), 'resolved')
    assert.equal(effectiveStatus({ status: 'waiting', remind_after: '2030-01-10T11:00:00Z' }, now), 'overdue')
    assert.equal(effectiveStatus({ status: 'waiting', remind_after: '2030-01-11T00:00:00Z' }, now), 'waiting')
    assert.equal(effectiveStatus({ status: 'overdue' }, now), 'overdue')
})

test('groups overdue and waiting items in a useful order', () => {
    const now = Date.UTC(2030, 0, 10)
    const items = [
        { id: 1, status: 'waiting', remind_after: '2030-01-15T00:00:00Z', days_waiting: 1 },
        { id: 2, status: 'overdue', remind_after: '2030-01-05T00:00:00Z', days_waiting: 3 },
        { id: 3, status: 'resolved', days_waiting: 9 },
        { id: 4, status: 'waiting', remind_after: '2030-01-12T00:00:00Z', days_waiting: 2 },
        { id: 5, status: 'waiting', remind_after: '2030-01-01T00:00:00Z', days_waiting: 8 },
    ]
    const { overdue, waiting } = groupWaiting(items, now)
    assert.deepEqual(overdue.map((item) => item.id), [5, 2])
    assert.deepEqual(waiting.map((item) => item.id), [4, 1])
    assert.deepEqual(groupWaiting(null, now), { overdue: [], waiting: [] })
})
