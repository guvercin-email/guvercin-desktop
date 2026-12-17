import { apiFetch } from './api.js'

async function request(accountId, action, body) {
    if (!accountId) throw new Error('An account is required')
    const response = await apiFetch(`/api/folders/${encodeURIComponent(accountId)}/${action}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || `Folder request failed (${response.status})`)
    }
}

export function createFolder(accountId, name) {
    return request(accountId, 'create', { name })
}

export function renameFolder(accountId, name, newName) {
    return request(accountId, 'rename', { name, new_name: newName })
}

export function deleteFolder(accountId, name) {
    return request(accountId, 'delete', { name })
}

export function emptyFolder(accountId, name, confirm = false) {
    return request(accountId, 'empty', { name, confirm })
}

export function setFolderSubscription(accountId, name, subscribed) {
    return request(accountId, 'subscribe', { name, subscribed })
}
