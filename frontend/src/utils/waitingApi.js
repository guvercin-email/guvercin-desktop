// Client for the "Waiting For" reply tracker
// (see rust-backend/src/waiting_routes.rs).

import { apiFetch } from './api.js'

const DAY_MS = 24 * 60 * 60 * 1000

export const WAITING_STATUSES = Object.freeze(['waiting', 'overdue', 'resolved'])

async function request(path, { method = 'GET', body, signal } = {}) {
    const response = await apiFetch(path, {
        method,
        cache: 'no-store',
        signal,
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || `Request failed (${response.status})`)
    }
    return response.status === 204 ? undefined : response.json()
}

const base = (accountId) => `/api/waiting/${encodeURIComponent(accountId)}`
const one = (accountId, id) => `${base(accountId)}/${encodeURIComponent(id)}`

// status: optional 'waiting' | 'overdue' | 'resolved'
export async function listWaiting(accountId, status, { signal } = {}) {
    const query = WAITING_STATUSES.includes(status) ? `?status=${status}` : ''
    const result = await request(`${base(accountId)}${query}`, { signal })
    return Array.isArray(result?.items) ? result.items : []
}

// Tracks a sent message. Omitted details are filled from the mail cache;
// remindAfter defaults to three days from now on the server.
export function trackWaiting(accountId, { mailbox, uid, messageId, subject, recipients, sentAt, remindAfter } = {}) {
    const body = { mailbox: String(mailbox ?? ''), uid: String(uid ?? '') }
    if (messageId) body.message_id = messageId
    if (subject) body.subject = subject
    if (recipients) body.recipients = recipients
    if (sentAt) body.sent_at = toIso(sentAt)
    if (remindAfter) body.remind_after = toIso(remindAfter)
    return request(base(accountId), { method: 'POST', body })
}

export function snoozeWaiting(accountId, id, days = 2, { signal } = {}) {
    return request(one(accountId, id), { method: 'PATCH', body: { snooze_days: days }, signal })
}

export function remindWaitingAt(accountId, id, remindAfter) {
    return request(one(accountId, id), { method: 'PATCH', body: { remind_after: toIso(remindAfter) } })
}

export function resolveWaiting(accountId, id, { signal } = {}) {
    return request(one(accountId, id), { method: 'PATCH', body: { status: 'resolved' }, signal })
}

export function reopenWaiting(accountId, id) {
    return request(one(accountId, id), { method: 'PATCH', body: { status: 'waiting' } })
}

export function deleteWaiting(accountId, id, { signal } = {}) {
    return request(one(accountId, id), { method: 'DELETE', signal })
}

function toIso(value) {
    if (value instanceof Date) return value.toISOString()
    if (typeof value === 'number') return new Date(value).toISOString()
    return String(value)
}

// Whole days since the message was sent; prefers the server's count.
export function daysWaiting(item, nowMs = Date.now()) {
    if (Number.isFinite(item?.days_waiting)) return Math.max(0, item.days_waiting)
    const sent = Date.parse(item?.sent_at || '')
    if (!Number.isFinite(sent)) return 0
    return Math.max(0, Math.floor((nowMs - sent) / DAY_MS))
}

// Effective status, recomputed locally so a long-open panel stays honest.
export function effectiveStatus(item, nowMs = Date.now()) {
    if (item?.status === 'resolved') return 'resolved'
    const remind = Date.parse(item?.remind_after || '')
    if (item?.status === 'overdue' || (Number.isFinite(remind) && remind <= nowMs)) return 'overdue'
    return 'waiting'
}

// Splits items into overdue (longest waiting first) and waiting (soonest
// reminder first); resolved items are left out.
export function groupWaiting(items, nowMs = Date.now()) {
    const overdue = []
    const waiting = []
    for (const item of Array.isArray(items) ? items : []) {
        const status = effectiveStatus(item, nowMs)
        if (status === 'overdue') overdue.push(item)
        else if (status === 'waiting') waiting.push(item)
    }
    const remindOf = (item) => Date.parse(item.remind_after || '') || Number.MAX_SAFE_INTEGER
    overdue.sort((a, b) => daysWaiting(b, nowMs) - daysWaiting(a, nowMs) || a.id - b.id)
    waiting.sort((a, b) => remindOf(a) - remindOf(b) || a.id - b.id)
    return { overdue, waiting }
}
