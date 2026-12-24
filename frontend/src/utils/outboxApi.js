// Client and pure status helpers for the offline outbox queue
// (see rust-backend/src/offline_routes.rs: get_outbox, cancel_scheduled_send, retry_offline_actions).

import { apiFetch } from './api.js'

export const OUTBOX_STATES = Object.freeze({
    QUEUED: 'queued',
    SENDING: 'sending',
    SCHEDULED: 'scheduled',
    FAILED: 'failed',
    DEAD: 'dead',
    UNCERTAIN: 'uncertain',
    SENT_PENDING_COPY: 'sent_pending_copy',
    DONE: 'done',
})

function requireAccountId(accountId) {
    if (accountId === null || accountId === undefined || String(accountId).trim() === '') {
        throw new Error('Account ID is required.')
    }
    return encodeURIComponent(String(accountId))
}

function requireOutboxId(outboxId) {
    if (outboxId === null || outboxId === undefined || String(outboxId).trim() === '') {
        throw new Error('Outbox item ID is required.')
    }
    return encodeURIComponent(String(outboxId))
}

async function request(path, { method = 'GET', body, signal } = {}) {
    const response = await apiFetch(path, {
        method,
        cache: 'no-store',
        signal,
        ...(body !== undefined && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }),
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || error?.error || `Request failed (${response.status})`)
    }
    if (response.status === 204) return undefined
    const text = await response.text()
    if (!text) return undefined
    try {
        return JSON.parse(text)
    } catch {
        return text
    }
}

function parseTimestampMs(value) {
    if (value === null || value === undefined || value === '') return null
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const parsed = Date.parse(String(value))
    return Number.isFinite(parsed) ? parsed : null
}

function normalizeStatus(status) {
    return String(status ?? '').trim().toLowerCase()
}

/**
 * Classifies a backend OutboxEntry into UI badge metadata, category, and safe actions.
 *
 * Backend contract (rust-backend/src/offline_routes.rs):
 * - `status`: 'pending' | 'processing' | 'failed' | 'dead' | 'done'
 *   (also supports explicit semantic statuses: 'queued', 'sending', 'scheduled', 'uncertain', 'sent_pending_copy')
 * - `retryable`: true when `q.manual_retry = 1 AND q.status IN ('failed', 'dead')`
 * - When SMTP delivery outcome is uncertain (`remote_outcome_uncertain = true`),
 *   the backend marks `status = 'dead'` and `manual_retry = 0` (`retryable = false`).
 * - `scheduled_at`: RFC3339 timestamp string when scheduled
 * - `can_cancel`: true when `q.status IN ('pending', 'failed')` and `scheduled_send_at` is set
 */
export function classifyOutboxItem(item, nowMs = Date.now()) {
    const entry = item && typeof item === 'object' ? item : {}
    const rawStatus = normalizeStatus(entry.status)
    const scheduledAtMs = parseTimestampMs(entry.scheduled_at ?? entry.scheduled_send_at)
    const hasScheduledAt = scheduledAtMs !== null
    const msUntilSend = hasScheduledAt ? Math.max(0, scheduledAtMs - nowMs) : null

    if (rawStatus === 'done' || rawStatus === 'sent') {
        return {
            state: OUTBOX_STATES.DONE,
            category: 'done',
            badge: 'done',
            tone: 'success',
            label: 'Sent',
            isUncertain: false,
            requiresConfirmationForRetry: false,
            canAutoRetry: false,
            canRetry: false,
            canCancel: false,
            canDelete: false,
            scheduledAtMs,
            msUntilSend,
            safeActions: [],
        }
    }

    const explicitlyUncertain =
        rawStatus === 'uncertain' ||
        rawStatus === 'sent_pending_copy' ||
        Boolean(entry.delivery_uncertain) ||
        Boolean(entry.remote_outcome_uncertain) ||
        Boolean(entry.smtp_accepted)

    // Backend sets status='dead' with retryable=false (manual_retry=0) when SMTP outcome is uncertain.
    const backendUncertainDead = rawStatus === 'dead' && entry.retryable === false

    if (explicitlyUncertain || backendUncertainDead) {
        const isPendingCopy = rawStatus === 'sent_pending_copy'
        return {
            state: isPendingCopy ? OUTBOX_STATES.SENT_PENDING_COPY : OUTBOX_STATES.UNCERTAIN,
            category: 'uncertain',
            badge: isPendingCopy ? 'sent_pending_copy' : 'uncertain',
            tone: 'warning',
            label: isPendingCopy ? 'Sent (copy pending)' : 'Delivery uncertain',
            isUncertain: true,
            requiresConfirmationForRetry: true,
            canAutoRetry: false,
            canRetry: false,
            canCancel: false,
            canDelete: true,
            scheduledAtMs,
            msUntilSend,
            safeActions: ['discard'],
        }
    }

    if (rawStatus === 'failed' || rawStatus === 'dead') {
        const isDead = rawStatus === 'dead'
        const canRetry = entry.retryable !== false
        const canCancel = Boolean(entry.can_cancel)
        const safeActions = []
        if (canRetry) safeActions.push('retry')
        if (canCancel) safeActions.push('cancel')
        safeActions.push('discard')

        return {
            state: isDead ? OUTBOX_STATES.DEAD : OUTBOX_STATES.FAILED,
            category: 'failed',
            badge: isDead ? 'dead' : 'failed',
            tone: 'danger',
            label: isDead ? 'Stopped' : 'Failed',
            isUncertain: false,
            requiresConfirmationForRetry: false,
            canAutoRetry: !isDead,
            canRetry,
            canCancel,
            canDelete: true,
            scheduledAtMs,
            msUntilSend,
            safeActions,
        }
    }

    if (rawStatus === 'processing' || rawStatus === 'sending') {
        return {
            state: OUTBOX_STATES.SENDING,
            category: 'pending',
            badge: 'sending',
            tone: 'info',
            label: 'Sending',
            isUncertain: false,
            requiresConfirmationForRetry: false,
            canAutoRetry: false,
            canRetry: false,
            canCancel: false,
            canDelete: false,
            scheduledAtMs,
            msUntilSend,
            safeActions: [],
        }
    }

    if (rawStatus === 'scheduled' || hasScheduledAt) {
        const canCancel = entry.can_cancel !== false
        return {
            state: OUTBOX_STATES.SCHEDULED,
            category: 'scheduled',
            badge: 'scheduled',
            tone: 'accent',
            label: 'Scheduled',
            isUncertain: false,
            requiresConfirmationForRetry: false,
            canAutoRetry: false,
            canRetry: false,
            canCancel,
            canDelete: canCancel,
            scheduledAtMs,
            msUntilSend,
            safeActions: canCancel ? ['cancel'] : [],
        }
    }

    const canCancel = Boolean(entry.can_cancel)
    return {
        state: OUTBOX_STATES.QUEUED,
        category: 'pending',
        badge: 'queued',
        tone: 'neutral',
        label: 'Queued',
        isUncertain: false,
        requiresConfirmationForRetry: false,
        canAutoRetry: false,
        canRetry: false,
        canCancel,
        canDelete: true,
        scheduledAtMs,
        msUntilSend,
        safeActions: canCancel ? ['cancel', 'discard'] : ['discard'],
    }
}

/**
 * Aggregates active outbox items into summary bucket counts.
 * Returns { total, pending, scheduled, failed, uncertain }.
 */
export function summarizeOutboxCounts(items, nowMs = Date.now()) {
    const counts = {
        total: 0,
        pending: 0,
        scheduled: 0,
        failed: 0,
        uncertain: 0,
    }
    if (!Array.isArray(items)) return counts

    for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const { category } = classifyOutboxItem(item, nowMs)
        if (category === 'done') continue
        if (category === 'pending') counts.pending += 1
        else if (category === 'scheduled') counts.scheduled += 1
        else if (category === 'failed') counts.failed += 1
        else if (category === 'uncertain') counts.uncertain += 1
        counts.total += 1
    }

    return counts
}

/**
 * Formats a human-readable relative countdown for a scheduled send timestamp.
 */
export function formatScheduledCountdown(scheduledAt, nowMs = Date.now()) {
    const targetMs = parseTimestampMs(scheduledAt)
    if (targetMs === null) return ''
    const diffMs = targetMs - nowMs
    if (diffMs <= 0) return 'Due now'

    const totalMinutes = Math.ceil(diffMs / 60_000)
    if (totalMinutes < 60) {
        return `in ${totalMinutes}m`
    }
    const totalHours = Math.floor(totalMinutes / 60)
    const remainingMinutes = totalMinutes % 60
    if (totalHours < 24) {
        return remainingMinutes > 0 ? `in ${totalHours}h ${remainingMinutes}m` : `in ${totalHours}h`
    }
    const days = Math.floor(totalHours / 24)
    const remainingHours = totalHours % 24
    return remainingHours > 0 ? `in ${days}d ${remainingHours}h` : `in ${days}d`
}

function createGuardError(code, message) {
    const error = new Error(message)
    error.code = code
    return error
}

/**
 * Lists all active outbox entries for an account.
 */
export async function listOutboxItems(accountId, { signal } = {}) {
    const encodedAccount = requireAccountId(accountId)
    const data = await request(`/api/offline/${encodedAccount}/outbox`, { signal })
    if (!Array.isArray(data)) throw new Error('Invalid outbox response.')
    return data
}

/**
 * Retries a failed outbox item.
 *
 * Safety guard: NEVER retries an uncertain or already-accepted SMTP item unless
 * `options.confirmDuplicateSend === true` is explicitly passed after user confirmation.
 * Rejects with code `NOT_RETRIED` when the server reset no queue row.
 */
export async function retryOutboxItem(accountId, itemOrId, options = {}) {
    const encodedAccount = requireAccountId(accountId)
    const item = itemOrId && typeof itemOrId === 'object' ? itemOrId : options.item ?? null
    const outboxId = item ? item.id : itemOrId

    if (item) {
        const meta = classifyOutboxItem(item)
        if (meta.isUncertain && options.confirmDuplicateSend !== true) {
            throw createGuardError(
                'UNCERTAIN_DELIVERY',
                'This message may already have been accepted by the mail server. Check your Sent folder before confirming a resend to avoid duplicates.',
            )
        }
        if (meta.state === OUTBOX_STATES.SENDING) {
            throw createGuardError('ALREADY_SENDING', 'This message is already being sent.')
        }
    }

    requireOutboxId(outboxId)
    const payload = { outbox_id: outboxId }
    if (options.confirmDuplicateSend === true) {
        payload.confirm_duplicate_send = true
    }

    const result = await request(`/api/offline/${encodedAccount}/retry-actions`, {
        method: 'POST',
        body: payload,
    })
    // The server answers 200 with `retried: 0` when no queue row matched (for example
    // an uncertain send the backend refused to reset). That is not a success.
    if (!result || !(Number(result.retried) > 0)) {
        throw createGuardError('NOT_RETRIED', 'This message could not be queued again. Refresh the Outbox and try again.')
    }
    return result
}

/**
 * Retries all safely retryable failed items for an account.
 * Skips uncertain items to prevent accidental duplicate sends.
 */
export async function retryFailedOutboxItems(accountId, items = null) {
    const encodedAccount = requireAccountId(accountId)
    if (Array.isArray(items)) {
        const safeRetryable = items.filter((item) => {
            const meta = classifyOutboxItem(item)
            return meta.canRetry && !meta.isUncertain
        })
        if (safeRetryable.length === 0) {
            return { retried: 0, skippedUncertain: items.some((item) => classifyOutboxItem(item).isUncertain) }
        }
    }
    return request(`/api/offline/${encodedAccount}/retry-actions`, {
        method: 'POST',
    })
}

/**
 * Cancels a scheduled outbox send.
 */
export async function cancelScheduledSend(accountId, outboxId) {
    const encodedAccount = requireAccountId(accountId)
    const encodedOutbox = requireOutboxId(outboxId)
    return request(`/api/offline/${encodedAccount}/outbox/${encodedOutbox}/cancel`, {
        method: 'POST',
    })
}

/**
 * Deletes/discards a queued, failed, or uncertain outbox item.
 */
export async function deleteOutboxItem(accountId, outboxId, item = null) {
    const encodedAccount = requireAccountId(accountId)
    const resolvedId = outboxId && typeof outboxId === 'object' ? outboxId.id : outboxId
    const resolvedItem = outboxId && typeof outboxId === 'object' ? outboxId : item
    const encodedOutbox = requireOutboxId(resolvedId)

    if (resolvedItem) {
        const meta = classifyOutboxItem(resolvedItem)
        if (meta.state === OUTBOX_STATES.SENDING) {
            throw createGuardError('ALREADY_SENDING', 'Cannot discard a message while it is actively sending.')
        }
    }

    return request(`/api/offline/${encodedAccount}/outbox/${encodedOutbox}`, {
        method: 'DELETE',
    })
}

export const discardOutboxItem = deleteOutboxItem
