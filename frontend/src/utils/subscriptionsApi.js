// Client for the newsletter & subscription hub
// (see rust-backend/src/subscriptions_routes.rs).

import { apiFetch } from './api.js'

export const BULK_ACTIONS = Object.freeze(['archive', 'trash'])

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
    return response.json()
}

const base = (accountId) => `/api/subscriptions/${encodeURIComponent(accountId)}`

export async function listSubscriptions(accountId, { signal } = {}) {
    const result = await request(base(accountId), { signal })
    return Array.isArray(result?.subscriptions) ? result.subscriptions : []
}

// Resolves to { status: 'unsubscribed', method, unsubscribed_at } after a
// one-click unsubscribe, or { status: 'confirm', method, url } when the user
// has to open a link or mailto first. Pass `confirmed` once they have.
export function unsubscribeSender(accountId, senderAddress, { confirmed = false, signal } = {}) {
    return request(`${base(accountId)}/unsubscribe`, {
        method: 'POST',
        body: { sender_address: senderAddress, ...(confirmed && { confirmed: true }) },
        signal,
    })
}

// Resolves to { status: 'queued', action, destination, queued }.
export function bulkSenderAction(accountId, senderAddress, action, { signal } = {}) {
    if (!BULK_ACTIONS.includes(action)) return Promise.reject(new Error(`Unknown action: ${action}`))
    return request(`${base(accountId)}/bulk-action`, {
        method: 'POST',
        body: { sender_address: senderAddress, action },
        signal,
    })
}

// How a recorded unsubscribe was made: 'one_click' when the sender's server
// accepted it, 'manual' when it was handed to a web page or a mail draft (only
// the sender can finish those). The list reports it as `unsubscribed_method`
// (`method` is accepted too); older backends leave it out, which reads as
// one-click.
const MANUAL_METHODS = new Set(['manual', 'link', 'mailto'])
export function unsubscribeMethod(item) {
    const method = item?.unsubscribed_method ?? item?.method
    return MANUAL_METHODS.has(method) ? 'manual' : 'one_click'
}

const fold = (value) => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase()

// Case- and accent-insensitive match on name, address, domain and list id.
export function filterSubscriptions(items, query) {
    const list = Array.isArray(items) ? items : []
    const needle = fold(query).trim()
    if (!needle) return list
    return list.filter((item) => [item.sender_name, item.sender_address, item.domain, item.list_id]
        .some((value) => fold(value).includes(needle)))
}

// Only https: and mailto: targets without credentials may be opened.
export function safeUnsubscribeUrl(value) {
    if (typeof value !== 'string' || /[\t\r\n\u200B-\u200D\uFEFF]/u.test(value)) return null
    try {
        const url = new URL(value)
        if (url.username || url.password) return null
        if (url.protocol === 'https:') return /^https:\/\//i.test(value.trim()) ? url : null
        if (url.protocol !== 'mailto:') return null
        const recipient = decodeURIComponent(url.pathname)
        if (!/^[^@]+@[^@]+$/.test(recipient) || /[\s\p{C}/?#<>\\]/u.test(recipient) || url.host || url.hash) return null
        for (const [name, content] of url.searchParams) {
            if (!/^(subject|body)$/i.test(name) || (/^subject$/i.test(name) && /[\r\n]/u.test(content))) return null
        }
        return url
    } catch {
        return null
    }
}
