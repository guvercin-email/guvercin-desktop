import { apiFetch } from './api.js'

export const DEFAULT_PAGE_SIZE = 100
export const MAX_PAGE_SIZE = 500

/** The v2 keyset list path for one page; empty filters are left out. */
export function buildMessagesPath(accountId, {
    mailbox = 'INBOX', limit = DEFAULT_PAGE_SIZE, cursor = null,
    unreadOnly = false, starredOnly = false, search = '', includeTotal = true,
} = {}) {
    if (accountId == null || accountId === '') throw new TypeError('accountId is required')
    const params = new URLSearchParams()
    params.set('mailbox', mailbox || 'INBOX')
    params.set('limit', String(Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(Number(limit)) || DEFAULT_PAGE_SIZE))))
    if (cursor) {
        params.set('cursor_ts', String(cursor.cursor_ts))
        params.set('cursor_uid', String(cursor.cursor_uid))
    }
    if (unreadOnly) params.set('unread_only', 'true')
    if (starredOnly) params.set('starred_only', 'true')
    const query = String(search || '').trim()
    if (query) params.set('search', query)
    if (!includeTotal) params.set('include_total', 'false')
    return `/api/v2/offline/${encodeURIComponent(accountId)}/messages?${params}`
}

/**
 * Fetches one page. Resolves to `{ rows, nextCursor, hasMore, totalCount }`,
 * the shape `createKeysetPager` expects.
 */
export async function fetchMessagePage(accountId, options = {}) {
    const response = await apiFetch(buildMessagesPath(accountId, options), {
        cache: 'no-store',
        signal: options.signal,
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || error?.error || `Message list request failed (${response.status})`)
    }
    const body = await response.json()
    return {
        rows: Array.isArray(body?.rows) ? body.rows : [],
        nextCursor: body?.next_cursor ?? null,
        hasMore: Boolean(body?.has_more),
        totalCount: body?.total_count ?? null,
    }
}

/** A `fetchPage` for `createKeysetPager` bound to one account and filter set. */
export function messagePageFetcher(accountId, filters = {}) {
    return ({ cursor, limit, includeTotal, signal }) => fetchMessagePage(accountId, {
        ...filters, cursor, limit, includeTotal, signal,
    })
}
