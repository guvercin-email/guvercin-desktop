// Pure, deterministic helpers for guvercin's local smart send-later queue
// and timezone-aware scheduler. Zero network calls or hidden global clock reads
// when `nowMs` is supplied.

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

export const DEFAULT_MIN_LEAD_MS = MINUTE_MS
export const DEFAULT_MAX_HORIZON_DAYS = 365

const MIN_TZ_OFFSET_MIN = -720 // UTC-12:00
const MAX_TZ_OFFSET_MIN = 840 // UTC+14:00

export const VALIDATION_REASONS = Object.freeze({
    INVALID_TIMESTAMP: 'INVALID_TIMESTAMP',
    INVALID_NOW: 'INVALID_NOW',
    IN_PAST: 'IN_PAST',
    TOO_SOON: 'TOO_SOON',
    TOO_FAR: 'TOO_FAR',
})

export const QUEUE_GROUPS = Object.freeze({
    DUE_NOW: 'due_now',
    UPCOMING_TODAY: 'upcoming_today',
    UPCOMING_WEEK: 'upcoming_week',
    LATER: 'later',
})

export const QUEUE_ACTIONS = Object.freeze({
    RESCHEDULE: 'reschedule',
    CANCEL_TO_DRAFT: 'cancel_to_draft',
    SEND_NOW: 'send_now',
    PAUSE: 'pause',
    RESUME: 'resume',
})

const TERMINAL_STATUSES = new Set(['sent', 'done', 'cancelled'])
const DUE_RETRY_STATUSES = new Set(['due_now', 'due', 'pending_retry', 'offline_pending', 'failed', 'sending'])

function pad2(value) {
    return String(Math.abs(Math.trunc(value))).padStart(2, '0')
}

/**
 * Normalizes a timezone offset in minutes east of UTC (e.g., +180 for UTC+03:00,
 * -300 for UTC-05:00). Returns `fallback` if invalid.
 */
export function normalizeTzOffsetMin(offsetMin, fallback = 0) {
    if (offsetMin === null || offsetMin === undefined || offsetMin === '') return fallback
    const numeric = Number(offsetMin)
    if (!Number.isFinite(numeric)) return fallback
    const rounded = Math.trunc(numeric)
    if (rounded < MIN_TZ_OFFSET_MIN || rounded > MAX_TZ_OFFSET_MIN) return fallback
    return rounded
}

/**
 * Parses a numeric epoch millisecond timestamp, Date, or ISO timestamp string.
 * Returns null if the input cannot be parsed to a finite millisecond epoch.
 */
export function parseScheduledMs(value) {
    if (value === null || value === undefined || value === '') return null
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (value instanceof Date) {
        const ms = value.getTime()
        return Number.isFinite(ms) ? ms : null
    }
    if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed) return null
        const asNumber = Number(trimmed)
        if (/^-?\d+(\.\d+)?$/.test(trimmed) && Number.isFinite(asNumber)) return asNumber
        const parsed = Date.parse(trimmed)
        return Number.isFinite(parsed) ? parsed : null
    }
    return null
}

/**
 * Extracts the scheduled epoch ms from a queue item, supporting both camelCase
 * local queue entries and snake_case backend outbox entries.
 */
export function getItemScheduledMs(item) {
    if (!item || typeof item !== 'object') return null
    return parseScheduledMs(item.scheduledAt ?? item.scheduledAtMs ?? item.scheduled_at ?? item.scheduled_send_at)
}

function normalizeStatus(status) {
    return String(status ?? '').trim().toLowerCase()
}

export function isItemPaused(item) {
    if (!item || typeof item !== 'object') return false
    return item.paused === true || normalizeStatus(item.status) === 'paused'
}

export function isItemTerminal(item) {
    if (!item || typeof item !== 'object') return false
    return TERMINAL_STATUSES.has(normalizeStatus(item.status))
}

/**
 * Converts a wall-clock date/time in `tzOffsetMin` (minutes east of UTC)
 * into a UTC epoch millisecond timestamp.
 */
function wallClockToUtcMs(year, month, day, hour, minute, tzOffsetMin) {
    return Date.UTC(year, month, day, hour, minute, 0, 0) - tzOffsetMin * MINUTE_MS
}

/**
 * Returns wall-clock calendar parts for a UTC instant shifted by `tzOffsetMin`.
 */
function utcMsToWallParts(utcMs, tzOffsetMin) {
    const wall = new Date(utcMs + tzOffsetMin * MINUTE_MS)
    return {
        year: wall.getUTCFullYear(),
        month: wall.getUTCMonth(),
        day: wall.getUTCDate(),
        dayOfWeek: wall.getUTCDay(), // 0 = Sunday .. 6 = Saturday
        hour: wall.getUTCHours(),
        minute: wall.getUTCMinutes(),
    }
}

/**
 * Formats a UTC offset in minutes as "UTC+03:00" or "UTC-05:00".
 */
export function formatTzOffset(offsetMin = 0) {
    const normalized = normalizeTzOffsetMin(offsetMin, 0)
    const sign = normalized >= 0 ? '+' : '-'
    const abs = Math.abs(normalized)
    const hours = Math.floor(abs / 60)
    const minutes = abs % 60
    return `UTC${sign}${pad2(hours)}:${pad2(minutes)}`
}

/**
 * Formats a UTC timestamp as YYYY-MM-DD HH:mm in the given timezone offset.
 */
export function formatWallDateTime(utcMs, tzOffsetMin = 0) {
    const parsed = parseScheduledMs(utcMs)
    if (parsed === null) return ''
    const offset = normalizeTzOffsetMin(tzOffsetMin, 0)
    const p = utcMsToWallParts(parsed, offset)
    return `${p.year}-${pad2(p.month + 1)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`
}

/**
 * Converts a UTC epoch timestamp to an HTML `<input type="datetime-local">`
 * string ("YYYY-MM-DDTHH:mm") in the given timezone offset.
 */
export function toDateTimeLocalValue(utcMs, tzOffsetMin = 0) {
    const parsed = parseScheduledMs(utcMs)
    if (parsed === null) return ''
    const offset = normalizeTzOffsetMin(tzOffsetMin, 0)
    const p = utcMsToWallParts(parsed, offset)
    return `${p.year}-${pad2(p.month + 1)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`
}

/**
 * Parses an HTML `<input type="datetime-local">` string ("YYYY-MM-DDTHH:mm")
 * interpreted in `tzOffsetMin` into a UTC epoch millisecond timestamp.
 */
export function fromDateTimeLocalValue(value, tzOffsetMin = 0) {
    if (typeof value !== 'string') return null
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim())
    if (!match) return null
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const hour = Number(match[4])
    const minute = Number(match[5])
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null
    // Verify calendar date did not overflow (e.g., Feb 30 -> Mar 2).
    const check = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0))
    if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() !== month - 1 ||
        check.getUTCDate() !== day
    ) {
        return null
    }
    const offset = normalizeTzOffsetMin(tzOffsetMin, 0)
    return wallClockToUtcMs(year, month - 1, day, hour, minute, offset)
}

/**
 * Generates deterministic smart send-later presets relative to `nowMs`.
 *
 * `userTzOffsetMin` and `recipientTzOffsetMin` are signed minutes east of UTC
 * (e.g. +180 for UTC+03:00, -300 for UTC-05:00).
 *
 * Returns preset objects:
 * - 'In 1 hour'
 * - 'Later today 17:00' (included when 17:00 today is at least 1 minute ahead)
 * - 'Tomorrow morning 09:00'
 * - 'Monday morning 09:00'
 * - 'Recipient morning 09:00' (included when recipientTzOffsetMin differs from userTzOffsetMin)
 */
export function buildSendPresets(nowMs, userTzOffsetMin = 0, recipientTzOffsetMin = null) {
    const baseNow = parseScheduledMs(nowMs)
    if (baseNow === null) return []

    const userOffset = normalizeTzOffsetMin(userTzOffsetMin, 0)
    const recipientOffset =
        recipientTzOffsetMin === null || recipientTzOffsetMin === undefined
            ? null
            : normalizeTzOffsetMin(recipientTzOffsetMin, null)

    const userWall = utcMsToWallParts(baseNow, userOffset)
    const presets = []

    const addPreset = (id, label, targetMs, tzOffsetMin, isRecipientTz = false) => {
        presets.push({
            id,
            label,
            targetMs,
            iso: new Date(targetMs).toISOString(),
            tzOffsetMin,
            isRecipientTz,
        })
    }

    // 1. In 1 hour
    addPreset('in_1_hour', 'In 1 hour', baseNow + HOUR_MS, userOffset, false)

    // 2. Later today 17:00 (only when strictly ahead by at least DEFAULT_MIN_LEAD_MS)
    const laterTodayMs = wallClockToUtcMs(userWall.year, userWall.month, userWall.day, 17, 0, userOffset)
    if (laterTodayMs >= baseNow + DEFAULT_MIN_LEAD_MS) {
        addPreset('later_today', 'Later today 17:00', laterTodayMs, userOffset, false)
    }

    // 3. Tomorrow morning 09:00
    const tomorrowMorningMs = wallClockToUtcMs(userWall.year, userWall.month, userWall.day + 1, 9, 0, userOffset)
    addPreset('tomorrow_morning', 'Tomorrow morning 09:00', tomorrowMorningMs, userOffset, false)

    // 4. Monday morning 09:00 (next Monday; if today is Monday, next week's Monday)
    const daysUntilMonday = ((8 - userWall.dayOfWeek) % 7) || 7
    const mondayMorningMs = wallClockToUtcMs(
        userWall.year,
        userWall.month,
        userWall.day + daysUntilMonday,
        9,
        0,
        userOffset,
    )
    addPreset('monday_morning', 'Monday morning 09:00', mondayMorningMs, userOffset, false)

    // 5. Recipient morning 09:00 (when recipient timezone differs from user's)
    if (recipientOffset !== null && recipientOffset !== userOffset) {
        const recipientWall = utcMsToWallParts(baseNow, recipientOffset)
        let recipientMorningMs = wallClockToUtcMs(
            recipientWall.year,
            recipientWall.month,
            recipientWall.day,
            9,
            0,
            recipientOffset,
        )
        if (recipientMorningMs < baseNow + DEFAULT_MIN_LEAD_MS) {
            recipientMorningMs = wallClockToUtcMs(
                recipientWall.year,
                recipientWall.month,
                recipientWall.day + 1,
                9,
                0,
                recipientOffset,
            )
        }
        addPreset('recipient_morning', 'Recipient morning 09:00', recipientMorningMs, recipientOffset, true)
    }

    return presets
}

/**
 * Validates a target scheduled send timestamp against `nowMs`.
 * Rejects invalid, past, too-soon, or too-far timestamps with structured reason codes.
 */
export function validateScheduledTime(
    targetMs,
    nowMs,
    { minLeadMs = DEFAULT_MIN_LEAD_MS, maxHorizonDays = DEFAULT_MAX_HORIZON_DAYS } = {},
) {
    const parsedNow = parseScheduledMs(nowMs)
    if (parsedNow === null) {
        return {
            valid: false,
            reason: VALIDATION_REASONS.INVALID_NOW,
            targetMs: null,
            leadMs: null,
        }
    }

    const parsedTarget = parseScheduledMs(targetMs)
    if (parsedTarget === null) {
        return {
            valid: false,
            reason: VALIDATION_REASONS.INVALID_TIMESTAMP,
            targetMs: null,
            leadMs: null,
        }
    }

    const leadMs = parsedTarget - parsedNow
    if (leadMs <= 0) {
        return {
            valid: false,
            reason: VALIDATION_REASONS.IN_PAST,
            targetMs: parsedTarget,
            leadMs,
        }
    }

    const safeMinLeadMs = Number.isFinite(minLeadMs) && minLeadMs >= 0 ? minLeadMs : DEFAULT_MIN_LEAD_MS
    if (leadMs < safeMinLeadMs) {
        return {
            valid: false,
            reason: VALIDATION_REASONS.TOO_SOON,
            targetMs: parsedTarget,
            leadMs,
            minLeadMs: safeMinLeadMs,
        }
    }

    const safeMaxHorizonDays =
        Number.isFinite(maxHorizonDays) && maxHorizonDays > 0 ? maxHorizonDays : DEFAULT_MAX_HORIZON_DAYS
    const maxHorizonMs = safeMaxHorizonDays * DAY_MS
    if (leadMs > maxHorizonMs) {
        return {
            valid: false,
            reason: VALIDATION_REASONS.TOO_FAR,
            targetMs: parsedTarget,
            leadMs,
            maxHorizonDays: safeMaxHorizonDays,
        }
    }

    return {
        valid: true,
        reason: null,
        targetMs: parsedTarget,
        leadMs,
    }
}

/**
 * Partitions scheduled queue items into chronological buckets:
 * - `due_now`: overdue, offline pending, retry pending, or actively sending
 * - `upcoming_today`: scheduled later today (before next local midnight)
 * - `upcoming_week`: scheduled after today and within 7 days of `nowMs`
 * - `later`: scheduled more than 7 days out (or missing timestamp)
 */
export function sortAndGroupScheduledQueue(items = [], nowMs = 0, userTzOffsetMin = 0) {
    const groups = {
        [QUEUE_GROUPS.DUE_NOW]: [],
        [QUEUE_GROUPS.UPCOMING_TODAY]: [],
        [QUEUE_GROUPS.UPCOMING_WEEK]: [],
        [QUEUE_GROUPS.LATER]: [],
    }

    if (!Array.isArray(items) || items.length === 0) return groups

    const baseNow = parseScheduledMs(nowMs) ?? 0
    const offset = normalizeTzOffsetMin(userTzOffsetMin, 0)
    const wall = utcMsToWallParts(baseNow, offset)
    const endOfTodayMs = wallClockToUtcMs(wall.year, wall.month, wall.day + 1, 0, 0, offset)
    const endOfWeekMs = baseNow + 7 * DAY_MS

    for (const item of items) {
        if (!item || typeof item !== 'object') continue
        if (isItemTerminal(item)) continue

        const status = normalizeStatus(item.status)
        const scheduledMs = getItemScheduledMs(item)

        const isDueStatus = DUE_RETRY_STATUSES.has(status)
        if (isDueStatus || (scheduledMs !== null && scheduledMs <= baseNow)) {
            groups[QUEUE_GROUPS.DUE_NOW].push(item)
        } else if (scheduledMs !== null && scheduledMs < endOfTodayMs) {
            groups[QUEUE_GROUPS.UPCOMING_TODAY].push(item)
        } else if (scheduledMs !== null && scheduledMs <= endOfWeekMs) {
            groups[QUEUE_GROUPS.UPCOMING_WEEK].push(item)
        } else {
            groups[QUEUE_GROUPS.LATER].push(item)
        }
    }

    const compareChronological = (a, b) => {
        const aMs = getItemScheduledMs(a)
        const bMs = getItemScheduledMs(b)
        const aVal = aMs === null ? Number.POSITIVE_INFINITY : aMs
        const bVal = bMs === null ? Number.POSITIVE_INFINITY : bMs
        if (aVal !== bVal) return aVal - bVal
        return String(a.id ?? '').localeCompare(String(b.id ?? ''))
    }

    groups[QUEUE_GROUPS.DUE_NOW].sort(compareChronological)
    groups[QUEUE_GROUPS.UPCOMING_TODAY].sort(compareChronological)
    groups[QUEUE_GROUPS.UPCOMING_WEEK].sort(compareChronological)
    groups[QUEUE_GROUPS.LATER].sort(compareChronological)

    return groups
}

/**
 * Flags scheduled messages at risk due to being offline, scheduled while offline,
 * or overdue so the user knows guvercin must be open and online to dispatch
 * local queued mail.
 */
export function detectOfflineQueueRisk(items = [], isOnline = true, nowMs = 0) {
    const online = Boolean(isOnline)
    const baseNow = parseScheduledMs(nowMs) ?? 0
    const list = Array.isArray(items) ? items : []

    const overdueIds = []
    const offlineAtRiskIds = []
    const affectedSet = new Set()
    let totalActiveCount = 0

    for (const item of list) {
        if (!item || typeof item !== 'object') continue
        if (isItemTerminal(item)) continue

        const paused = isItemPaused(item)
        if (paused) continue

        totalActiveCount += 1
        const id = item.id
        const status = normalizeStatus(item.status)
        const scheduledMs = getItemScheduledMs(item)

        const isOverdue =
            (scheduledMs !== null && scheduledMs <= baseNow) ||
            status === 'due_now' ||
            status === 'due' ||
            status === 'pending_retry' ||
            status === 'failed'

        const isOfflineFlagged =
            !online ||
            item.scheduledWhileOffline === true ||
            status === 'offline_pending'

        if (isOverdue) {
            overdueIds.push(id)
            affectedSet.add(id)
        }
        if (isOfflineFlagged) {
            offlineAtRiskIds.push(id)
            affectedSet.add(id)
        }
    }

    const overdueCount = overdueIds.length
    const offlineAtRiskCount = offlineAtRiskIds.length
    const hasRisk = overdueCount > 0 || offlineAtRiskCount > 0

    let reason = null
    if (!online && overdueCount > 0) {
        reason = 'offline_with_overdue'
    } else if (!online && offlineAtRiskCount > 0) {
        reason = 'offline_with_queue'
    } else if (overdueCount > 0) {
        reason = 'overdue_pending'
    } else if (offlineAtRiskCount > 0) {
        reason = 'scheduled_while_offline'
    }

    return {
        hasRisk,
        isOnline: online,
        reason,
        overdueIds,
        offlineAtRiskIds,
        affectedIds: [...affectedSet],
        overdueCount,
        offlineAtRiskCount,
        totalActiveCount,
        requiresAppOpenNotice: totalActiveCount > 0,
    }
}

/**
 * Immutable queue state transition helper supporting:
 * - 'reschedule': updates scheduledAt (and optional tzOffsetMin / scheduled_at)
 * - 'cancel_to_draft': removes item from scheduled queue so it returns to drafts
 * - 'send_now': marks item for immediate dispatch (`status: 'sending'`, `sendImmediately: true`)
 * - 'pause': pauses item (`status: 'paused'`, `paused: true`)
 * - 'resume': resumes paused item (`status: 'scheduled'`, `paused: false`)
 */
export function applyQueueAction(items, id, action, payload = {}) {
    if (!Array.isArray(items)) return []
    if (id === null || id === undefined) return [...items]

    const targetId = String(id)
    const index = items.findIndex((item) => item && typeof item === 'object' && String(item.id) === targetId)
    if (index === -1) return [...items]

    const normalizedAction = normalizeStatus(action)
    const nowMs = parseScheduledMs(payload?.nowMs)

    if (normalizedAction === QUEUE_ACTIONS.CANCEL_TO_DRAFT) {
        return items.filter((_, i) => i !== index)
    }

    const current = items[index]
    let updated = null

    if (normalizedAction === QUEUE_ACTIONS.RESCHEDULE) {
        const nextMs = parseScheduledMs(
            payload?.scheduledAt ?? payload?.targetMs ?? payload?.scheduled_at,
        )
        if (nextMs === null) return [...items]
        if (nowMs !== null) {
            const check = validateScheduledTime(nextMs, nowMs, payload?.validationOptions)
            if (!check.valid) return [...items]
        }
        const keepPaused = isItemPaused(current) && payload?.resume !== true
        updated = {
            ...current,
            scheduledAt: nextMs,
            ...(Object.hasOwn(current, 'scheduled_at') ? { scheduled_at: new Date(nextMs).toISOString() } : {}),
            ...(payload?.tzOffsetMin !== undefined
                ? { tzOffsetMin: normalizeTzOffsetMin(payload.tzOffsetMin, current.tzOffsetMin ?? 0) }
                : {}),
            status: keepPaused ? 'paused' : 'scheduled',
            paused: keepPaused,
            lastError: null,
            ...(nowMs !== null ? { updatedAt: nowMs } : {}),
        }
    } else if (normalizedAction === QUEUE_ACTIONS.SEND_NOW) {
        const dispatchMs = nowMs ?? getItemScheduledMs(current)
        updated = {
            ...current,
            status: 'sending',
            paused: false,
            pausedAt: null,
            sendImmediately: true,
            ...(dispatchMs !== null ? { scheduledAt: dispatchMs } : {}),
            ...(Object.hasOwn(current, 'scheduled_at') && dispatchMs !== null
                ? { scheduled_at: new Date(dispatchMs).toISOString() }
                : {}),
            ...(nowMs !== null ? { updatedAt: nowMs } : {}),
        }
    } else if (normalizedAction === QUEUE_ACTIONS.PAUSE) {
        updated = {
            ...current,
            status: 'paused',
            paused: true,
            pausedAt: nowMs ?? current.pausedAt ?? null,
            sendImmediately: false,
            ...(nowMs !== null ? { updatedAt: nowMs } : {}),
        }
    } else if (normalizedAction === QUEUE_ACTIONS.RESUME) {
        updated = {
            ...current,
            status: 'scheduled',
            paused: false,
            pausedAt: null,
            ...(nowMs !== null ? { updatedAt: nowMs } : {}),
        }
    } else {
        return [...items]
    }

    return items.map((item, i) => (i === index ? updated : item))
}
