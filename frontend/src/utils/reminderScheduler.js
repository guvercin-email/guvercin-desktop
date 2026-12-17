// Visibility-aware reminder scheduler for calendar events and tasks
// (see rust-backend/src/reminders.rs).
//
// Each poll asks the backend for reminders that fire before the next poll,
// fires the ones already due, and sets a timer for the rest so they fire on
// time. A delivered reminder is remembered in memory, so it never fires twice
// in this session, and acknowledged to the backend, so it never fires again
// after a restart. Failed acknowledgements are retried on later polls.
//
// When the window is hidden the scheduler polls less often (or not at all with
// `pauseWhenHidden`) and polls at once when the window is shown or focused.

import { apiFetch } from './api.js'

const MINUTE_MS = 60_000
export const DEFAULT_INTERVAL_MS = MINUTE_MS
export const DEFAULT_HIDDEN_INTERVAL_MS = 5 * MINUTE_MS
const MAX_SEEN_KEYS = 5000

async function request(path, { method = 'GET', body } = {}) {
    const response = await apiFetch(path, {
        method,
        cache: 'no-store',
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || `Request failed (${response.status})`)
    }
    return response.json()
}

// The local wall clock as "naive" epoch millis: local time read as if it were
// UTC, the convention the calendar stores times in.
export function naiveNowMs(date = new Date()) {
    return date.getTime() - date.getTimezoneOffset() * MINUTE_MS
}

const calendarPath = (accountId) => `/api/calendar/${encodeURIComponent(accountId)}`

export async function fetchDueReminders(accountId, { windowMinutes = 15, nowMs = naiveNowMs() } = {}) {
    const query = new URLSearchParams({
        window_minutes: String(Math.max(0, Math.round(windowMinutes))),
        now_ms: String(Math.round(nowMs)),
    })
    const data = await request(`${calendarPath(accountId)}/reminders/due?${query}`)
    return Array.isArray(data?.reminders) ? data.reminders : []
}

export async function ackReminders(accountId, reminderKeys) {
    if (!reminderKeys.length) return { acknowledged: 0, received: 0 }
    return request(`${calendarPath(accountId)}/reminders/ack`, {
        method: 'POST',
        body: { reminder_keys: reminderKeys },
    })
}

export function fetchSyncHealth(accountId) {
    return request(`${calendarPath(accountId)}/sync-health`)
}

function documentVisibility() {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return { isHidden: () => false, subscribe: () => () => {} }
    }
    return {
        isHidden: () => document.visibilityState === 'hidden',
        subscribe(onChange) {
            document.addEventListener('visibilitychange', onChange)
            window.addEventListener('focus', onChange)
            return () => {
                document.removeEventListener('visibilitychange', onChange)
                window.removeEventListener('focus', onChange)
            }
        },
    }
}

/**
 * @param {object} options
 * @param {() => Array<string|number>} options.getAccountIds accounts to poll
 * @param {(reminder: object, accountId: string|number) => void} options.onReminder
 * @param {(error: Error, accountId: string|number) => void} [options.onError]
 */
export function createReminderScheduler({
    getAccountIds,
    onReminder,
    onError = () => {},
    intervalMs = DEFAULT_INTERVAL_MS,
    hiddenIntervalMs = DEFAULT_HIDDEN_INTERVAL_MS,
    pauseWhenHidden = false,
    fetchDue = fetchDueReminders,
    ack = ackReminders,
    now = naiveNowMs,
    visibility = documentVisibility(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    maxSeenKeys = MAX_SEEN_KEYS,
} = {}) {
    if (typeof getAccountIds !== 'function') throw new TypeError('getAccountIds is required')
    if (typeof onReminder !== 'function') throw new TypeError('onReminder is required')

    // key -> true once delivered in this session (insertion-ordered for trimming)
    const seen = new Map()
    // accountId -> Set of delivered keys the backend has not confirmed yet
    const unacked = new Map()
    // key -> { timer, accountId } for a reminder that fires before the next poll
    const pending = new Map()
    let running = false
    let pollTimer = null
    let polling = null
    let unsubscribe = null
    // Bumped on stop so results of an in-flight poll are dropped.
    let generation = 0

    const hidden = () => Boolean(visibility.isHidden())
    const currentInterval = () => (hidden() ? hiddenIntervalMs : intervalMs)

    function remember(key) {
        seen.set(key, true)
        while (seen.size > maxSeenKeys) seen.delete(seen.keys().next().value)
    }

    function queueAck(accountId, key) {
        const id = String(accountId)
        if (!unacked.has(id)) unacked.set(id, { accountId, keys: new Set() })
        unacked.get(id).keys.add(key)
    }

    async function flushAcks() {
        const batches = [...unacked.values()].filter((batch) => batch.keys.size)
        await Promise.all(batches.map(async (batch) => {
            const keys = [...batch.keys]
            try {
                await ack(batch.accountId, keys)
                keys.forEach((key) => batch.keys.delete(key))
            } catch (error) {
                onError(error, batch.accountId)
            }
        }))
    }

    function deliver(reminder, accountId) {
        const key = reminder.key
        pending.delete(key)
        if (seen.has(key)) return
        remember(key)
        queueAck(accountId, key)
        try {
            onReminder(reminder, accountId)
        } catch (error) {
            onError(error, accountId)
        }
    }

    function handleReminders(reminders, accountId) {
        const nowMs = now()
        const due = []
        // A timer whose reminder is gone (event deleted, task done) is cancelled.
        const current = new Set(reminders.map((reminder) => reminder?.key))
        for (const [key, entry] of pending) {
            if (String(entry.accountId) === String(accountId) && !current.has(key)) {
                clearTimer(entry.timer)
                pending.delete(key)
            }
        }
        for (const reminder of reminders) {
            const key = reminder?.key
            if (!key || seen.has(key) || pending.has(key)) continue
            const delay = Number(reminder.fireAtMs) - nowMs
            if (!(delay > 0)) {
                due.push(reminder)
                continue
            }
            const timer = setTimer(() => {
                if (!running) return
                deliver(reminder, accountId)
                flushAcks()
            }, delay)
            pending.set(key, { timer, accountId })
        }
        due.sort((a, b) => a.fireAtMs - b.fireAtMs)
        due.forEach((reminder) => deliver(reminder, accountId))
    }

    function clearPending() {
        pending.forEach((entry) => clearTimer(entry.timer))
        pending.clear()
    }

    function schedule() {
        if (pollTimer !== null) clearTimer(pollTimer)
        pollTimer = null
        if (!running || (pauseWhenHidden && hidden())) return
        pollTimer = setTimer(() => {
            pollTimer = null
            pollNow()
        }, currentInterval())
    }

    async function runPoll(myGeneration) {
        // Ask for everything that fires before the next poll, plus a minute of slack.
        const windowMinutes = Math.ceil(currentInterval() / MINUTE_MS) + 1
        const accounts = [...new Set(getAccountIds() || [])]
        await Promise.all(accounts.map(async (accountId) => {
            try {
                const reminders = await fetchDue(accountId, { windowMinutes, nowMs: now() })
                if (myGeneration === generation && running) handleReminders(reminders, accountId)
            } catch (error) {
                if (myGeneration === generation) onError(error, accountId)
            }
        }))
        if (myGeneration === generation) await flushAcks()
    }

    // Polls once; concurrent calls share the poll already in flight.
    function pollNow() {
        if (!running) return Promise.resolve()
        if (polling) return polling
        const myGeneration = generation
        polling = runPoll(myGeneration).finally(() => {
            if (myGeneration !== generation) return
            polling = null
            schedule()
        })
        return polling
    }

    function onVisibilityChange() {
        if (!running) return
        if (hidden()) {
            // Re-arm at the slower hidden pace (or stop polling while paused).
            schedule()
        } else {
            pollNow()
        }
    }

    return {
        start() {
            if (running) return polling || Promise.resolve()
            running = true
            unsubscribe = visibility.subscribe(onVisibilityChange)
            if (pauseWhenHidden && hidden()) return Promise.resolve()
            return pollNow()
        },
        stop() {
            if (!running) return
            running = false
            generation += 1
            polling = null
            if (pollTimer !== null) clearTimer(pollTimer)
            pollTimer = null
            clearPending()
            unsubscribe?.()
            unsubscribe = null
        },
        pollNow,
        isRunning: () => running,
        hasFired: (key) => seen.has(key),
        pendingCount: () => pending.size,
        unackedCount: () => [...unacked.values()].reduce((sum, batch) => sum + batch.keys.size, 0),
    }
}
