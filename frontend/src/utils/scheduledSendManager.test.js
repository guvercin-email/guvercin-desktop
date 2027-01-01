import test from 'node:test'
import assert from 'node:assert/strict'
import {
    DAY_MS,
    HOUR_MS,
    MINUTE_MS,
    QUEUE_ACTIONS,
    VALIDATION_REASONS,
    applyQueueAction,
    buildSendPresets,
    detectOfflineQueueRisk,
    formatTzOffset,
    formatWallDateTime,
    fromDateTimeLocalValue,
    sortAndGroupScheduledQueue,
    toDateTimeLocalValue,
    validateScheduledTime,
} from './scheduledSendManager.js'

// Fixed deterministic reference timestamp: Wednesday, 2027-01-06 10:00:00 UTC
const WED_10_00_UTC = Date.UTC(2027, 0, 6, 10, 0, 0)

test('buildSendPresets generates standard presets in UTC before 17:00', () => {
    const presets = buildSendPresets(WED_10_00_UTC, 0, null)
    assert.deepEqual(
        presets.map((p) => p.label),
        [
            'In 1 hour',
            'Later today 17:00',
            'Tomorrow morning 09:00',
            'Monday morning 09:00',
        ],
    )

    assert.equal(presets[0].targetMs, WED_10_00_UTC + HOUR_MS)
    assert.equal(presets[1].targetMs, Date.UTC(2027, 0, 6, 17, 0, 0))
    assert.equal(presets[2].targetMs, Date.UTC(2027, 0, 7, 9, 0, 0))
    // Next Monday from Wed Jan 6 is Mon Jan 11, 2027
    assert.equal(presets[3].targetMs, Date.UTC(2027, 0, 11, 9, 0, 0))
    assert.equal(presets.every((p) => p.isRecipientTz === false), true)
})

test('buildSendPresets omits Later today 17:00 when 17:00 has passed or is within 1 minute', () => {
    const afterFive = Date.UTC(2027, 0, 6, 17, 5, 0)
    const presetsAfter = buildSendPresets(afterFive, 0, null)
    assert.equal(presetsAfter.some((p) => p.id === 'later_today'), false)
    assert.deepEqual(
        presetsAfter.map((p) => p.label),
        ['In 1 hour', 'Tomorrow morning 09:00', 'Monday morning 09:00'],
    )

    const thirtySecondsBeforeFive = Date.UTC(2027, 0, 6, 16, 59, 30)
    const presetsTooClose = buildSendPresets(thirtySecondsBeforeFive, 0, null)
    assert.equal(presetsTooClose.some((p) => p.id === 'later_today'), false)
})

test('buildSendPresets handles Monday and Sunday rollover correctly', () => {
    // Monday 2027-01-04 08:00 UTC -> next Monday is Jan 11
    const monMorning = Date.UTC(2027, 0, 4, 8, 0, 0)
    const monPresets = buildSendPresets(monMorning, 0, null)
    const nextMon = monPresets.find((p) => p.id === 'monday_morning')
    assert.equal(nextMon.targetMs, Date.UTC(2027, 0, 11, 9, 0, 0))

    // Sunday 2027-01-03 12:00 UTC -> Monday is Jan 4
    const sunNoon = Date.UTC(2027, 0, 3, 12, 0, 0)
    const sunPresets = buildSendPresets(sunNoon, 0, null)
    const sunToMon = sunPresets.find((p) => p.id === 'monday_morning')
    assert.equal(sunToMon.targetMs, Date.UTC(2027, 0, 4, 9, 0, 0))
})

test('buildSendPresets computes user and recipient timezone offsets accurately', () => {
    // 2027-01-06 10:00 UTC = 13:00 in UTC+03:00 (Istanbul) and 05:00 in UTC-05:00 (New York)
    const presets = buildSendPresets(WED_10_00_UTC, 180, -300)
    assert.equal(presets.length, 5)

    const laterToday = presets.find((p) => p.id === 'later_today')
    // 17:00 UTC+03:00 = 14:00 UTC
    assert.equal(laterToday.targetMs, Date.UTC(2027, 0, 6, 14, 0, 0))

    const tomorrow = presets.find((p) => p.id === 'tomorrow_morning')
    // 09:00 UTC+03:00 on Jan 7 = 06:00 UTC on Jan 7
    assert.equal(tomorrow.targetMs, Date.UTC(2027, 0, 7, 6, 0, 0))

    const recipient = presets.find((p) => p.id === 'recipient_morning')
    assert.ok(recipient)
    assert.equal(recipient.label, 'Recipient morning 09:00')
    assert.equal(recipient.isRecipientTz, true)
    assert.equal(recipient.tzOffsetMin, -300)
    // Recipient is at 05:00 on Jan 6, so 09:00 same day in UTC-05:00 = 14:00 UTC
    assert.equal(recipient.targetMs, Date.UTC(2027, 0, 6, 14, 0, 0))

    // When recipient is at 19:00 (UTC+09:00, Tokyo), recipient morning rolls over to Jan 7 09:00 UTC+09:00 = Jan 7 00:00 UTC
    const tokyoPresets = buildSendPresets(WED_10_00_UTC, 180, 540)
    const tokyoMorning = tokyoPresets.find((p) => p.id === 'recipient_morning')
    assert.equal(tokyoMorning.targetMs, Date.UTC(2027, 0, 7, 0, 0, 0))

    // Same timezone omits recipient preset
    const sameTz = buildSendPresets(WED_10_00_UTC, 180, 180)
    assert.equal(sameTz.some((p) => p.id === 'recipient_morning'), false)

    // Invalid nowMs returns empty list
    assert.deepEqual(buildSendPresets(Number.NaN, 0, 180), [])
})

test('validateScheduledTime rejects invalid, past, too-soon, and too-far timestamps', () => {
    const now = WED_10_00_UTC

    assert.equal(validateScheduledTime(null, now).reason, VALIDATION_REASONS.INVALID_TIMESTAMP)
    assert.equal(validateScheduledTime(Number.NaN, now).reason, VALIDATION_REASONS.INVALID_TIMESTAMP)
    assert.equal(validateScheduledTime('not-a-date', now).reason, VALIDATION_REASONS.INVALID_TIMESTAMP)
    assert.equal(validateScheduledTime(now + HOUR_MS, Number.NaN).reason, VALIDATION_REASONS.INVALID_NOW)

    const past = validateScheduledTime(now - 5_000, now)
    assert.equal(past.valid, false)
    assert.equal(past.reason, VALIDATION_REASONS.IN_PAST)

    const equalNow = validateScheduledTime(now, now)
    assert.equal(equalNow.valid, false)
    assert.equal(equalNow.reason, VALIDATION_REASONS.IN_PAST)

    const tooSoon = validateScheduledTime(now + 59_999, now)
    assert.equal(tooSoon.valid, false)
    assert.equal(tooSoon.reason, VALIDATION_REASONS.TOO_SOON)

    const exactMinLead = validateScheduledTime(now + MINUTE_MS, now)
    assert.equal(exactMinLead.valid, true)
    assert.equal(exactMinLead.reason, null)

    const exactHorizon = validateScheduledTime(now + 365 * DAY_MS, now)
    assert.equal(exactHorizon.valid, true)

    const tooFar = validateScheduledTime(now + 365 * DAY_MS + 1, now)
    assert.equal(tooFar.valid, false)
    assert.equal(tooFar.reason, VALIDATION_REASONS.TOO_FAR)

    // Custom options
    const customTooSoon = validateScheduledTime(now + 2 * MINUTE_MS, now, { minLeadMs: 5 * MINUTE_MS })
    assert.equal(customTooSoon.valid, false)
    assert.equal(customTooSoon.reason, VALIDATION_REASONS.TOO_SOON)

    const customTooFar = validateScheduledTime(now + 31 * DAY_MS, now, { maxHorizonDays: 30 })
    assert.equal(customTooFar.valid, false)
    assert.equal(customTooFar.reason, VALIDATION_REASONS.TOO_FAR)

    // ISO timestamp support
    const isoValid = validateScheduledTime(new Date(now + HOUR_MS).toISOString(), now)
    assert.equal(isoValid.valid, true)
})

test('sortAndGroupScheduledQueue partitions chronologically without mutating input', () => {
    const now = WED_10_00_UTC
    const items = [
        { id: 'later-2', scheduledAt: now + 20 * DAY_MS, status: 'scheduled' },
        { id: 'week-2', scheduledAt: now + 5 * DAY_MS, status: 'scheduled' },
        { id: 'today-2', scheduledAt: now + 4 * HOUR_MS, status: 'scheduled' },
        { id: 'due-2', scheduledAt: now - MINUTE_MS, status: 'scheduled' },
        { id: 'due-1', scheduledAt: now - 10 * MINUTE_MS, status: 'offline_pending' },
        { id: 'retry-future', scheduledAt: now + 2 * HOUR_MS, status: 'pending_retry' },
        { id: 'today-1', scheduledAt: now + HOUR_MS, status: 'scheduled' },
        { id: 'week-1', scheduledAt: now + DAY_MS, status: 'scheduled' },
        { id: 'later-1', scheduledAt: now + 10 * DAY_MS, status: 'scheduled' },
        { id: 'sent-skip', scheduledAt: now - HOUR_MS, status: 'sent' },
        { id: 'cancelled-skip', scheduledAt: now + HOUR_MS, status: 'cancelled' },
    ]
    const snapshot = items.map((item) => item.id)

    const grouped = sortAndGroupScheduledQueue(items, now, 0)

    assert.deepEqual(items.map((item) => item.id), snapshot, 'input array order must not be mutated')
    assert.deepEqual(
        grouped.due_now.map((i) => i.id),
        ['due-1', 'due-2', 'retry-future'],
    )
    assert.deepEqual(
        grouped.upcoming_today.map((i) => i.id),
        ['today-1', 'today-2'],
    )
    assert.deepEqual(
        grouped.upcoming_week.map((i) => i.id),
        ['week-1', 'week-2'],
    )
    assert.deepEqual(
        grouped.later.map((i) => i.id),
        ['later-1', 'later-2'],
    )
})

test('sortAndGroupScheduledQueue respects userTzOffsetMin for today boundary', () => {
    // 2027-01-06 22:00 UTC = 2027-01-07 01:00 in UTC+03:00
    const now = Date.UTC(2027, 0, 6, 22, 0, 0)
    // 2027-01-07 03:00 UTC = 2027-01-07 06:00 in UTC+03:00 (still today in +03:00, tomorrow in UTC)
    const msg = { id: 'tz-msg', scheduledAt: Date.UTC(2027, 0, 7, 3, 0, 0), status: 'scheduled' }

    const utcGrouped = sortAndGroupScheduledQueue([msg], now, 0)
    assert.deepEqual(utcGrouped.upcoming_today, [])
    assert.deepEqual(utcGrouped.upcoming_week.map((i) => i.id), ['tz-msg'])

    const istanbulGrouped = sortAndGroupScheduledQueue([msg], now, 180)
    assert.deepEqual(istanbulGrouped.upcoming_today.map((i) => i.id), ['tz-msg'])
    assert.deepEqual(istanbulGrouped.upcoming_week, [])
})

test('detectOfflineQueueRisk flags offline and overdue messages and ignores paused items', () => {
    const now = WED_10_00_UTC
    const future = { id: 'f1', scheduledAt: now + HOUR_MS, status: 'scheduled' }
    const overdue = { id: 'o1', scheduledAt: now - 5 * MINUTE_MS, status: 'scheduled' }
    const pausedOverdue = { id: 'p1', scheduledAt: now - 5 * MINUTE_MS, status: 'paused', paused: true }
    const scheduledOffline = { id: 'off1', scheduledAt: now + 2 * HOUR_MS, status: 'scheduled', scheduledWhileOffline: true }

    // Empty queue
    const emptyOffline = detectOfflineQueueRisk([], false, now)
    assert.equal(emptyOffline.hasRisk, false)
    assert.equal(emptyOffline.requiresAppOpenNotice, false)

    // Online with only healthy future item
    const healthyOnline = detectOfflineQueueRisk([future, pausedOverdue], true, now)
    assert.equal(healthyOnline.hasRisk, false)
    assert.equal(healthyOnline.reason, null)
    assert.equal(healthyOnline.totalActiveCount, 1)
    assert.equal(healthyOnline.requiresAppOpenNotice, true)

    // Offline with future item
    const offlineFuture = detectOfflineQueueRisk([future], false, now)
    assert.equal(offlineFuture.hasRisk, true)
    assert.equal(offlineFuture.reason, 'offline_with_queue')
    assert.deepEqual(offlineFuture.offlineAtRiskIds, ['f1'])

    // Online with overdue item
    const onlineOverdue = detectOfflineQueueRisk([overdue, future], true, now)
    assert.equal(onlineOverdue.hasRisk, true)
    assert.equal(onlineOverdue.reason, 'overdue_pending')
    assert.deepEqual(onlineOverdue.overdueIds, ['o1'])
    assert.deepEqual(onlineOverdue.affectedIds, ['o1'])

    // Offline with overdue + future items
    const offlineOverdue = detectOfflineQueueRisk([overdue, future], false, now)
    assert.equal(offlineOverdue.hasRisk, true)
    assert.equal(offlineOverdue.reason, 'offline_with_overdue')
    assert.deepEqual(offlineOverdue.overdueIds, ['o1'])
    assert.deepEqual(offlineOverdue.offlineAtRiskIds, ['o1', 'f1'])
    assert.deepEqual(offlineOverdue.affectedIds, ['o1', 'f1'])

    // Online with message originally scheduled while offline
    const flaggedOffline = detectOfflineQueueRisk([scheduledOffline], true, now)
    assert.equal(flaggedOffline.hasRisk, true)
    assert.equal(flaggedOffline.reason, 'scheduled_while_offline')
    assert.deepEqual(flaggedOffline.offlineAtRiskIds, ['off1'])
})

test('applyQueueAction performs immutable reschedule, cancel_to_draft, send_now, pause, and resume', () => {
    const now = WED_10_00_UTC
    const itemA = Object.freeze({
        id: 'a',
        subject: 'Alpha',
        scheduledAt: now + HOUR_MS,
        scheduled_at: new Date(now + HOUR_MS).toISOString(),
        status: 'scheduled',
        paused: false,
        lastError: 'Temporary failure',
    })
    const itemB = Object.freeze({
        id: 'b',
        subject: 'Beta',
        scheduledAt: now + 2 * HOUR_MS,
        status: 'scheduled',
        paused: false,
    })
    const initial = Object.freeze([itemA, itemB])

    // 1. Reschedule
    const nextTime = now + 5 * HOUR_MS
    const rescheduled = applyQueueAction(initial, 'a', QUEUE_ACTIONS.RESCHEDULE, {
        scheduledAt: nextTime,
        tzOffsetMin: 180,
        nowMs: now,
    })
    assert.notEqual(rescheduled, initial)
    assert.equal(rescheduled[0].scheduledAt, nextTime)
    assert.equal(rescheduled[0].scheduled_at, new Date(nextTime).toISOString())
    assert.equal(rescheduled[0].tzOffsetMin, 180)
    assert.equal(rescheduled[0].lastError, null)
    assert.equal(rescheduled[1], itemB, 'untouched items preserve reference')
    assert.equal(itemA.scheduledAt, now + HOUR_MS, 'original item is not mutated')

    // Reschedule rejects invalid past timestamp when nowMs is supplied
    const rejectedReschedule = applyQueueAction(initial, 'a', QUEUE_ACTIONS.RESCHEDULE, {
        scheduledAt: now - 10_000,
        nowMs: now,
    })
    assert.equal(rejectedReschedule[0].scheduledAt, itemA.scheduledAt)

    // 2. Pause & Resume
    const paused = applyQueueAction(initial, 'a', QUEUE_ACTIONS.PAUSE, { nowMs: now })
    assert.equal(paused[0].status, 'paused')
    assert.equal(paused[0].paused, true)
    assert.equal(paused[0].pausedAt, now)

    const resumed = applyQueueAction(paused, 'a', QUEUE_ACTIONS.RESUME, { nowMs: now + 1000 })
    assert.equal(resumed[0].status, 'scheduled')
    assert.equal(resumed[0].paused, false)
    assert.equal(resumed[0].pausedAt, null)

    // 3. Send now
    const sending = applyQueueAction(paused, 'a', QUEUE_ACTIONS.SEND_NOW, { nowMs: now })
    assert.equal(sending[0].status, 'sending')
    assert.equal(sending[0].paused, false)
    assert.equal(sending[0].sendImmediately, true)
    assert.equal(sending[0].scheduledAt, now)

    // 4. Cancel to draft
    const cancelled = applyQueueAction(initial, 'a', QUEUE_ACTIONS.CANCEL_TO_DRAFT)
    assert.deepEqual(cancelled.map((i) => i.id), ['b'])
    assert.equal(initial.length, 2)

    // 5. Unknown ID or unknown action returns copy without mutation
    const unknownId = applyQueueAction(initial, 'missing', QUEUE_ACTIONS.PAUSE)
    assert.deepEqual(unknownId, initial)
    const unknownAction = applyQueueAction(initial, 'a', 'noop')
    assert.deepEqual(unknownAction, initial)
})

test('timezone formatting and datetime-local roundtrip helpers are deterministic', () => {
    assert.equal(formatTzOffset(0), 'UTC+00:00')
    assert.equal(formatTzOffset(180), 'UTC+03:00')
    assert.equal(formatTzOffset(-300), 'UTC-05:00')
    assert.equal(formatTzOffset(330), 'UTC+05:30')

    assert.equal(formatWallDateTime(WED_10_00_UTC, 180), '2027-01-06 13:00')
    const inputVal = toDateTimeLocalValue(WED_10_00_UTC, 180)
    assert.equal(inputVal, '2027-01-06T13:00')
    assert.equal(fromDateTimeLocalValue(inputVal, 180), WED_10_00_UTC)

    // Reject impossible calendar date
    assert.equal(fromDateTimeLocalValue('2027-02-30T10:00', 0), null)
    assert.equal(fromDateTimeLocalValue('invalid', 0), null)
})
