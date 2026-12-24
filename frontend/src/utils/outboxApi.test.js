import assert from 'node:assert/strict'
import test from 'node:test'
import {
    OUTBOX_STATES,
    cancelScheduledSend,
    classifyOutboxItem,
    deleteOutboxItem,
    discardOutboxItem,
    formatScheduledCountdown,
    listOutboxItems,
    retryFailedOutboxItems,
    retryOutboxItem,
    summarizeOutboxCounts,
} from './outboxApi.js'

test('classifyOutboxItem classifies queued, sending, and scheduled items', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')

    const queued = classifyOutboxItem({ id: 1, status: 'pending', attempt_count: 0 }, now)
    assert.equal(queued.state, OUTBOX_STATES.QUEUED)
    assert.equal(queued.category, 'pending')
    assert.equal(queued.tone, 'neutral')
    assert.equal(queued.isUncertain, false)
    assert.equal(queued.canRetry, false)
    assert.equal(queued.canDelete, true)
    assert.deepEqual(queued.safeActions, ['discard'])

    const sending = classifyOutboxItem({ id: 2, status: 'processing', attempt_count: 1 }, now)
    assert.equal(sending.state, OUTBOX_STATES.SENDING)
    assert.equal(sending.category, 'pending')
    assert.equal(sending.tone, 'info')
    assert.equal(sending.canDelete, false)
    assert.deepEqual(sending.safeActions, [])

    const scheduled = classifyOutboxItem(
        {
            id: 3,
            status: 'pending',
            scheduled_at: '2026-12-17T13:30:00Z',
            can_cancel: true,
        },
        now,
    )
    assert.equal(scheduled.state, OUTBOX_STATES.SCHEDULED)
    assert.equal(scheduled.category, 'scheduled')
    assert.equal(scheduled.tone, 'accent')
    assert.equal(scheduled.canCancel, true)
    assert.equal(scheduled.msUntilSend, 90 * 60_000)
    assert.deepEqual(scheduled.safeActions, ['cancel'])
})

test('classifyOutboxItem classifies failed, retryable dead, and uncertain states', () => {
    const failed = classifyOutboxItem({
        id: 4,
        status: 'failed',
        retryable: true,
        can_cancel: false,
        last_error: 'Temporary SMTP error',
    })
    assert.equal(failed.state, OUTBOX_STATES.FAILED)
    assert.equal(failed.category, 'failed')
    assert.equal(failed.tone, 'danger')
    assert.equal(failed.isUncertain, false)
    assert.equal(failed.canRetry, true)
    assert.equal(failed.requiresConfirmationForRetry, false)
    assert.deepEqual(failed.safeActions, ['retry', 'discard'])

    const retryableDead = classifyOutboxItem({
        id: 5,
        status: 'dead',
        retryable: true,
        attempt_count: 8,
    })
    assert.equal(retryableDead.state, OUTBOX_STATES.DEAD)
    assert.equal(retryableDead.category, 'failed')
    assert.equal(retryableDead.isUncertain, false)
    assert.equal(retryableDead.canRetry, true)
    assert.deepEqual(retryableDead.safeActions, ['retry', 'discard'])

    // Backend contract: remote_outcome_uncertain sets status='dead' and manual_retry=0 (retryable=false)
    const uncertainDead = classifyOutboxItem({
        id: 6,
        status: 'dead',
        retryable: false,
        last_error: 'Connection dropped after DATA',
    })
    assert.equal(uncertainDead.state, OUTBOX_STATES.UNCERTAIN)
    assert.equal(uncertainDead.category, 'uncertain')
    assert.equal(uncertainDead.tone, 'warning')
    assert.equal(uncertainDead.isUncertain, true)
    assert.equal(uncertainDead.canRetry, false)
    assert.equal(uncertainDead.canAutoRetry, false)
    assert.equal(uncertainDead.requiresConfirmationForRetry, true)
    assert.deepEqual(uncertainDead.safeActions, ['discard'])

    const sentPendingCopy = classifyOutboxItem({
        id: 7,
        status: 'sent_pending_copy',
    })
    assert.equal(sentPendingCopy.state, OUTBOX_STATES.SENT_PENDING_COPY)
    assert.equal(sentPendingCopy.category, 'uncertain')
    assert.equal(sentPendingCopy.isUncertain, true)
    assert.equal(sentPendingCopy.requiresConfirmationForRetry, true)

    const done = classifyOutboxItem({ id: 8, status: 'done' })
    assert.equal(done.state, OUTBOX_STATES.DONE)
    assert.equal(done.category, 'done')
})

test('summarizeOutboxCounts aggregates active items by category and ignores done/null', () => {
    assert.deepEqual(summarizeOutboxCounts(null), {
        total: 0,
        pending: 0,
        scheduled: 0,
        failed: 0,
        uncertain: 0,
    })

    const items = [
        { id: 1, status: 'pending' },
        { id: 2, status: 'processing' },
        { id: 3, status: 'pending', scheduled_at: '2026-12-18T10:00:00Z', can_cancel: true },
        { id: 4, status: 'scheduled', scheduled_at: '2026-12-19T10:00:00Z', can_cancel: true },
        { id: 5, status: 'failed', retryable: true },
        { id: 6, status: 'dead', retryable: true },
        { id: 7, status: 'dead', retryable: false },
        { id: 8, status: 'sent_pending_copy' },
        { id: 9, status: 'uncertain' },
        { id: 10, status: 'done' },
        null,
    ]

    const counts = summarizeOutboxCounts(items)
    assert.deepEqual(counts, {
        total: 9,
        pending: 2,
        scheduled: 2,
        failed: 2,
        uncertain: 3,
    })
    assert.equal(
        counts.total,
        counts.pending + counts.scheduled + counts.failed + counts.uncertain,
    )
})

test('formatScheduledCountdown formats relative intervals cleanly', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')
    assert.equal(formatScheduledCountdown('2026-12-17T11:55:00Z', now), 'Due now')
    assert.equal(formatScheduledCountdown('2026-12-17T12:15:00Z', now), 'in 15m')
    assert.equal(formatScheduledCountdown('2026-12-17T14:30:00Z', now), 'in 2h 30m')
    assert.equal(formatScheduledCountdown('2026-12-19T15:00:00Z', now), 'in 2d 3h')
    assert.equal(formatScheduledCountdown(null, now), '')
})

test('list, retry, cancel, and delete hit the expected backend endpoints and payloads', async (t) => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
        const { pathname, search } = new URL(url)
        calls.push([
            options.method || 'GET',
            pathname + search,
            options.body ? JSON.parse(options.body) : undefined,
        ])
        if (options.method === 'DELETE') {
            return new Response(null, { status: 204 })
        }
        if (pathname.endsWith('/outbox')) {
            return new Response(JSON.stringify([{ id: 11, status: 'pending' }]), { status: 200 })
        }
        if (pathname.endsWith('/cancel')) {
            return new Response(JSON.stringify({ cancelled: true }), { status: 200 })
        }
        return new Response(JSON.stringify({ retried: 1 }), { status: 200 })
    })

    const listed = await listOutboxItems(7)
    assert.deepEqual(listed, [{ id: 11, status: 'pending' }])

    const retried = await retryOutboxItem(7, { id: 12, status: 'failed', retryable: true })
    assert.deepEqual(retried, { retried: 1 })

    const cancelled = await cancelScheduledSend(7, 13)
    assert.deepEqual(cancelled, { cancelled: true })

    await deleteOutboxItem(7, 14)
    await discardOutboxItem(7, { id: 15, status: 'failed' })

    assert.deepEqual(calls, [
        ['GET', '/api/offline/7/outbox', undefined],
        ['POST', '/api/offline/7/retry-actions', { outbox_id: 12 }],
        ['POST', '/api/offline/7/outbox/13/cancel', undefined],
        ['DELETE', '/api/offline/7/outbox/14', undefined],
        ['DELETE', '/api/offline/7/outbox/15', undefined],
    ])
})

test('duplicate-send guard blocks retrying uncertain or already-accepted SMTP items without explicit confirmation', async (t) => {
    let fetchCalls = 0
    const recordedBodies = []
    t.mock.method(globalThis, 'fetch', async (_url, options = {}) => {
        fetchCalls += 1
        recordedBodies.push(options.body ? JSON.parse(options.body) : undefined)
        return new Response(JSON.stringify({ retried: 1 }), { status: 200 })
    })

    const uncertainCases = [
        { id: 21, status: 'uncertain' },
        { id: 22, status: 'sent_pending_copy' },
        { id: 23, status: 'dead', retryable: false },
        { id: 24, status: 'failed', delivery_uncertain: true },
        { id: 25, status: 'failed', smtp_accepted: true },
    ]

    for (const item of uncertainCases) {
        await assert.rejects(
            () => retryOutboxItem(3, item),
            (err) => err?.code === 'UNCERTAIN_DELIVERY',
        )
    }

    // Batch retry must also skip uncertain-only lists without sending any network request
    const batchResult = await retryFailedOutboxItems(3, uncertainCases)
    assert.deepEqual(batchResult, { retried: 0, skippedUncertain: true })
    assert.equal(fetchCalls, 0)

    // Explicit user confirmation unlocks retry with confirm_duplicate_send flag
    const confirmed = await retryOutboxItem(3, uncertainCases[0], { confirmDuplicateSend: true })
    assert.deepEqual(confirmed, { retried: 1 })
    assert.equal(fetchCalls, 1)
    assert.deepEqual(recordedBodies, [{ outbox_id: 21, confirm_duplicate_send: true }])
})

test('a single retry that the server did not queue is reported as a failure, not a success', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ retried: 0 }), { status: 200 }))
    await assert.rejects(
        () => retryOutboxItem(3, { id: 21, status: 'failed', retryable: true }),
        (err) => err?.code === 'NOT_RETRIED',
    )
    await assert.rejects(
        () => retryOutboxItem(3, { id: 21, status: 'uncertain' }, { confirmDuplicateSend: true }),
        (err) => err?.code === 'NOT_RETRIED',
    )
})

test('guards prevent retrying or discarding an actively sending item', async (t) => {
    let fetchCalls = 0
    t.mock.method(globalThis, 'fetch', async () => {
        fetchCalls += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const sendingItem = { id: 30, status: 'processing' }

    await assert.rejects(
        () => retryOutboxItem(5, sendingItem),
        (err) => err?.code === 'ALREADY_SENDING',
    )
    await assert.rejects(
        () => deleteOutboxItem(5, sendingItem),
        (err) => err?.code === 'ALREADY_SENDING',
    )
    assert.equal(fetchCalls, 0)
})
