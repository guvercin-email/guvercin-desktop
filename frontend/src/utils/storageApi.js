import { apiFetch } from './api.js'

async function storageRequest(accountId, action, options) {
  const response = await apiFetch(`/api/storage/${encodeURIComponent(accountId)}/${action}`, options)
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.message || `Storage request failed (${response.status}).`)
  }
  return response.json()
}

export function getStorageSummary(accountId, { signal } = {}) {
  return storageRequest(accountId, 'summary', { signal })
}

export function purgeStorageCache(accountId, options, { signal } = {}) {
  return storageRequest(accountId, 'purge-cache', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
    signal,
  })
}
