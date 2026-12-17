import assert from 'node:assert/strict'
import test from 'node:test'
import {
    ackReminders,
    createReminderScheduler,
    DEFAULT_HIDDEN_INTERVAL_MS,
    DEFAULT_INTERVAL_MS,
    fetchDueReminders,
    fetchSyncHealth,
    naiveNowMs,
} from './reminderScheduler.js'

// A manual clock with timers, so the scheduler runs without real waiting.
function fakeClock(start = 1_000_000) {
    let now = start
    let nextId = 1
    const timers = new Map()
    return {
        now: () => now,
        setTimer(fn, ms) {
            const id = nextId++
            timers.set(id, { fn, at: now + Math.max(0, ms) })
            return id
        },
        clearTimer: (id) => timers.delete(id),
        timerCount: () => timers.size,
        delays: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b),
        // Advance time, firing timers in order; awaits async work between them.
        async advance(ms) {
            const target = now + ms
            for (;;) {
                const next = [...timers.entries()]
                    .filter(([, t]) => t.at <= target)
                    .sort((a, b) => a[1].at - b[1].at)[0]
                if (!next) break
                const [id, timer] = next
                timers.delete(id)
                now = timer.at
                timer.fn()
                await flush()
            }
            now = target
            await flush()
        },
    }
}

const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
}

function fakeVisibility(hidden = false) {
    const listeners = new Set()
    return {
        isHidden: () => hidden,
        subscribe(fn) {
            listeners.add(fn)
            return () => listeners.delete(fn)
        },
        set(value) {
            hidden = value
            listeners.forEach((fn) => fn())
        },
        listenerCount: () => listeners.size,
    }
}

// Backend stand-in that honours acknowledgements like the real fired_reminders table.
function fakeBackend(store = new Set()) {
    const state = { reminders: [], fired: store, fetches: [], acks: [], failAcks: 0, failFetches: 0 }
    state.fetchDue = async (accountId, params) => {
        state.fetches.push({ accountId, ...params })
        if (state.failFetches > 0) {
            state.failFetches -= 1
            throw new Error('offline')
        }
        const window = params.nowMs + params.windowMinutes * 60_000
        return state.reminders.filter((r) => !state.fired.has(r.key) && r.fireAtMs <= window)
    }
    state.ack = async (accountId, keys) => {
        state.acks.push({ accountId, keys })
        if (state.failAcks > 0) {
            state.failAcks -= 1
            throw new Error('ack failed')
        }
        keys.forEach((key) => state.fired.add(key))
        return { acknowledged: keys.length, received: keys.length }
    }
    return state
}

function setup({ backend = fakeBackend(), hidden = false, accounts = [1], ...options } = {}) {
    const clock = fakeClock()
    const visibility = fakeVisibility(hidden)
    const fired = []
    const errors = []
    const scheduler = createReminderScheduler({
        getAccountIds: () => accounts,
        onReminder: (reminder, accountId) => fired.push([accountId, reminder.key]),
        onError: (error, accountId) => errors.push([accountId, error.message]),
        fetchDue: backend.fetchDue,
        ack: backend.ack,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        visibility,
        ...options,
    })
    return { clock, visibility, fired, errors, scheduler, backend }
}

test('naiveNowMs reads the local wall clock as UTC', () => {
    const date = new Date(2026, 6, 23, 9, 30)
    assert.equal(new Date(naiveNowMs(date)).toISOString(), '2026-07-23T09:30:00.000Z')
})

test('speaks the reminder and sync-health endpoints', async (t) => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { pathname, search } = new URL(url)
        calls.push([options.method, pathname + search, options.body && JSON.parse(options.body)])
        if (pathname.includes('%2F')) return new Response(JSON.stringify({ message: 'nope' }), { status: 400 })
        if (pathname.endsWith('/due')) return new Response(JSON.stringify({ reminders: [{ key: 'task:1@2' }] }))
        if (pathname.endsWith('/ack')) return new Response(JSON.stringify({ acknowledged: 1, received: 1 }))
        return new Response(JSON.stringify({ healthy: true }))
    })

    assert.deepEqual(await fetchDueReminders(3, { windowMinutes: 2.4, nowMs: 1000 }), [{ key: 'task:1@2' }])
    assert.deepEqual(await ackReminders(3, ['task:1@2']), { acknowledged: 1, received: 1 })
    assert.deepEqual(await ackReminders(3, []), { acknowledged: 0, received: 0 })
    assert.deepEqual(await fetchSyncHealth(3), { healthy: true })
    await assert.rejects(fetchSyncHealth('x/../y'), /nope/)

    assert.deepEqual(calls, [
        ['GET', '/api/calendar/3/reminders/due?window_minutes=2&now_ms=1000', undefined],
        ['POST', '/api/calendar/3/reminders/ack', { reminder_keys: ['task:1@2'] }],
        ['GET', '/api/calendar/3/sync-health', undefined],
        ['GET', '/api/calendar/x%2F..%2Fy/sync-health', undefined],
    ])
})

test('requires its callbacks', () => {
    assert.throws(() => createReminderScheduler({ onReminder() {} }), /getAccountIds/)
    assert.throws(() => createReminderScheduler({ getAccountIds: () => [] }), /onReminder/)
})

test('fires due reminders once, oldest first, and acknowledges them', async () => {
    const { clock, fired, scheduler, backend } = setup()
    backend.reminders = [
        { key: 'event:1@5:15', fireAtMs: clock.now() - 10 },
        { key: 'task:2@3', fireAtMs: clock.now() - 500 },
    ]
    await scheduler.start()
    assert.deepEqual(fired, [[1, 'task:2@3'], [1, 'event:1@5:15']])
    assert.deepEqual(backend.acks, [{ accountId: 1, keys: ['task:2@3', 'event:1@5:15'] }])

    // Later polls return nothing new: no double fire.
    await clock.advance(DEFAULT_INTERVAL_MS * 3)
    assert.equal(fired.length, 2)
    assert.equal(backend.fetches.length, 4)
    scheduler.stop()
})

test('asks for a window covering the next poll and fires future reminders on time', async () => {
    const { clock, fired, scheduler, backend } = setup()
    const start = clock.now()
    backend.reminders = [{ key: 'event:9@0:5', fireAtMs: start + 30_000 }]
    await scheduler.start()
    assert.equal(backend.fetches[0].windowMinutes, 2)
    assert.equal(backend.fetches[0].nowMs, start)
    assert.deepEqual(fired, [])
    assert.equal(scheduler.pendingCount(), 1)

    await clock.advance(29_999)
    assert.deepEqual(fired, [])
    await clock.advance(1)
    assert.deepEqual(fired, [[1, 'event:9@0:5']])
    assert.deepEqual(backend.acks.at(-1).keys, ['event:9@0:5'])
    assert.equal(scheduler.pendingCount(), 0)

    // The next poll does not schedule it again.
    await clock.advance(DEFAULT_INTERVAL_MS)
    assert.equal(fired.length, 1)
    scheduler.stop()
})

test('cancels a scheduled reminder that disappears from the backend', async () => {
    const { clock, fired, scheduler, backend } = setup()
    backend.reminders = [{ key: 'event:4@0:1', fireAtMs: clock.now() + 90_000 }]
    await scheduler.start()
    assert.equal(scheduler.pendingCount(), 1)
    backend.reminders = []
    await clock.advance(DEFAULT_INTERVAL_MS)
    assert.equal(scheduler.pendingCount(), 0)
    await clock.advance(DEFAULT_INTERVAL_MS)
    assert.deepEqual(fired, [])
    scheduler.stop()
})

test('a restarted scheduler never re-fires acknowledged reminders', async () => {
    const persisted = new Set()
    const first = setup({ backend: fakeBackend(persisted) })
    first.backend.reminders = [{ key: 'task:7@1', fireAtMs: first.clock.now() - 1 }]
    await first.scheduler.start()
    first.scheduler.stop()
    assert.deepEqual(first.fired, [[1, 'task:7@1']])

    // New process: empty memory, same persistent backend.
    const second = setup({ backend: fakeBackend(persisted) })
    second.backend.reminders = first.backend.reminders
    await second.scheduler.start()
    await second.clock.advance(DEFAULT_INTERVAL_MS)
    assert.deepEqual(second.fired, [])
    second.scheduler.stop()
})

test('retries failed acknowledgements without firing twice', async () => {
    const { clock, fired, errors, scheduler, backend } = setup()
    backend.failAcks = 1
    backend.reminders = [{ key: 'task:3@1', fireAtMs: clock.now() }]
    await scheduler.start()
    assert.deepEqual(errors, [[1, 'ack failed']])
    assert.equal(scheduler.unackedCount(), 1)
    assert.ok(scheduler.hasFired('task:3@1'))

    // Still returned by the backend, but already shown in this session.
    await clock.advance(DEFAULT_INTERVAL_MS)
    assert.deepEqual(fired, [[1, 'task:3@1']])
    assert.equal(scheduler.unackedCount(), 0)
    assert.ok(backend.fired.has('task:3@1'))
    scheduler.stop()
})

test('reports fetch and callback errors and keeps polling', async () => {
    const backend = fakeBackend()
    const { clock, fired, errors, scheduler } = setup({
        backend,
        accounts: [1, 2],
        onReminder: () => {
            throw new Error('boom')
        },
    })
    backend.failFetches = 1
    backend.reminders = [{ key: 'task:1@1', fireAtMs: clock.now() }]
    await scheduler.start()
    assert.equal(errors[0][1], 'offline')
    assert.deepEqual(errors.slice(1), [[2, 'boom']])
    assert.deepEqual(fired, [])
    assert.ok(scheduler.hasFired('task:1@1'))
    await clock.advance(DEFAULT_INTERVAL_MS)
    assert.equal(backend.fetches.length, 4)
    scheduler.stop()
})

test('dispatches per account and de-duplicates the account list', async () => {
    const backend = fakeBackend()
    const { clock, fired, scheduler } = setup({ backend, accounts: [1, 2, 1] })
    backend.reminders = [{ key: 'task:5@1', fireAtMs: clock.now() }]
    await scheduler.start()
    assert.deepEqual(backend.fetches.map((f) => f.accountId), [1, 2])
    // Same key from two accounts is still delivered only once.
    assert.equal(fired.length, 1)
    scheduler.stop()
})

test('slows down while hidden and polls at once when shown', async () => {
    const { clock, visibility, scheduler, backend } = setup()
    await scheduler.start()
    assert.equal(backend.fetches.length, 1)
    assert.deepEqual(clock.delays(), [DEFAULT_INTERVAL_MS])

    visibility.set(true)
    assert.deepEqual(clock.delays(), [DEFAULT_HIDDEN_INTERVAL_MS])
    await clock.advance(DEFAULT_HIDDEN_INTERVAL_MS - 1)
    assert.equal(backend.fetches.length, 1)
    await clock.advance(1)
    assert.equal(backend.fetches.length, 2)
    // Hidden polls look further ahead to cover the longer gap.
    assert.equal(backend.fetches[1].windowMinutes, 6)

    visibility.set(false)
    await flush()
    assert.equal(backend.fetches.length, 3)
    assert.deepEqual(clock.delays(), [DEFAULT_INTERVAL_MS])
    scheduler.stop()
})

test('pauseWhenHidden stops polling until the window returns', async () => {
    const { clock, visibility, scheduler, backend } = setup({ hidden: true, pauseWhenHidden: true })
    await scheduler.start()
    assert.equal(backend.fetches.length, 0)
    assert.equal(clock.timerCount(), 0)

    visibility.set(false)
    await flush()
    assert.equal(backend.fetches.length, 1)
    visibility.set(true)
    assert.equal(clock.timerCount(), 0)
    await clock.advance(DEFAULT_HIDDEN_INTERVAL_MS * 2)
    assert.equal(backend.fetches.length, 1)
    scheduler.stop()
})

test('stop clears timers, listeners and drops in-flight results', async () => {
    let release
    const backend = fakeBackend()
    const slowFetch = async (...args) => {
        await new Promise((resolve) => { release = resolve })
        return backend.fetchDue(...args)
    }
    const { clock, visibility, fired, scheduler } = setup({ backend, fetchDue: slowFetch })
    backend.reminders = [{ key: 'task:8@1', fireAtMs: clock.now() }]
    const started = scheduler.start()
    assert.equal(scheduler.pollNow(), started, 'concurrent polls share one request')
    scheduler.stop()
    release()
    await started
    await flush()
    assert.deepEqual(fired, [])
    assert.equal(clock.timerCount(), 0)
    assert.equal(visibility.listenerCount(), 0)
    assert.equal(scheduler.isRunning(), false)
    await scheduler.pollNow()
    assert.deepEqual(fired, [])
})

test('trims the in-memory seen set', async () => {
    const { clock, scheduler, backend } = setup({ maxSeenKeys: 2 })
    backend.reminders = ['task:1@1', 'task:2@1', 'task:3@1'].map((key, i) => ({ key, fireAtMs: clock.now() - 10 + i }))
    await scheduler.start()
    assert.equal(scheduler.hasFired('task:1@1'), false)
    assert.ok(scheduler.hasFired('task:3@1'))
    scheduler.stop()
})
