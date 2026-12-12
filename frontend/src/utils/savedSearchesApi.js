import { apiFetch } from './api.js'

async function request(path, method = 'GET', body) {
    const response = await apiFetch(path, {
        method,
        cache: 'no-store',
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) throw new Error(data?.message || `Saved search request failed (${response.status})`)
    return data
}

const base = (accountId) => {
    if (!accountId) throw new Error('An account is required')
    return `/api/saved-searches/${encodeURIComponent(accountId)}`
}

/** Resolves to `[{ id, name, query, created_at }]`, sorted by name. */
export async function listSavedSearches(accountId) {
    return request(base(accountId))
}

/** `query` is an advanced-search request body. Resolves to the stored record. */
export async function createSavedSearch(accountId, name, query) {
    return request(base(accountId), 'POST', { name, query })
}

export async function deleteSavedSearch(accountId, searchId) {
    await request(`${base(accountId)}/${encodeURIComponent(searchId)}`, 'DELETE')
}
