// Client for follow-up reminders and muted threads
// (see rust-backend/src/followup_routes.rs).

import { apiFetch } from './api.js'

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
    return response.status === 204 ? undefined : response.json()
}

const followUps = (accountId) => `/api/follow-ups/${accountId}`
const mutedThreads = (accountId) => `/api/muted-threads/${accountId}`

export async function listFollowUps(accountId) {
    return (await request(followUps(accountId))).follow_ups
}

// Creates a reminder, or reschedules the one already set on the message.
export function saveFollowUp(accountId, { messageId, subject = '', recipient = '', dueAtMs }) {
    return request(followUps(accountId), {
        method: 'POST',
        body: { message_id: messageId, subject, recipient, due_at_ms: dueAtMs },
    })
}

// status: 'pending' | 'completed'
export function setFollowUpStatus(accountId, id, status) {
    return request(followUps(accountId), { method: 'POST', body: { id, status } })
}

export function deleteFollowUp(accountId, id) {
    return request(`${followUps(accountId)}?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function listMutedThreads(accountId) {
    return (await request(mutedThreads(accountId))).muted_threads
}

export function muteThread(accountId, threadKey) {
    return request(mutedThreads(accountId), { method: 'POST', body: { thread_key: threadKey } })
}

export function unmuteThread(accountId, threadKey) {
    return request(`${mutedThreads(accountId)}?thread_key=${encodeURIComponent(threadKey)}`, { method: 'DELETE' })
}
