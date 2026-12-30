import { mailboxIdentity } from './mailIdentity.js'

// This account-scoped preference is also cleared by clearAccountData.
export const mailboxDisplayKey = (accountId) => `mailbox_display_${accountId}`

export function readMailboxDisplay(accountId) {
    if (!accountId) return {}
    try {
        const value = JSON.parse(localStorage.getItem(mailboxDisplayKey(accountId)))
        if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch { /* Storage can be disabled. */ }
    return {}
}

// Always merge against the last persisted version, including other windows'
// changes to visibility, label colors and the device-local reading list.
export function updateMailboxDisplay(accountId, change) {
    if (!accountId) throw new Error('An account is required')
    const key = mailboxDisplayKey(accountId)
    const current = JSON.parse(localStorage.getItem(key) || '{}')
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('Invalid mailbox preferences')
    const value = { ...current, ...change(current) }
    localStorage.setItem(key, JSON.stringify(value))
    return value
}

export function validFolderPath(path) {
    return typeof path === 'string' && !!path.trim() && !/[\x00-\x1f\x7f]/.test(path)
        && path.split('/').every((part) => part && part !== '.' && part !== '..')
}

export const folderIsInside = (path, parent) => path === parent || path.startsWith(`${parent}/`)

export function favoriteFolders(paths) {
    if (!Array.isArray(paths)) return []
    return [...new Set(paths.filter(validFolderPath).map(mailboxIdentity))]
}

export function setFavorite(paths, folder, pinned) {
    const current = favoriteFolders(paths)
    const path = mailboxIdentity(folder)
    return pinned ? favoriteFolders([...current, path]) : current.filter((item) => item !== path)
}

export function moveFavorite(paths, folder, neighbour) {
    const current = favoriteFolders(paths)
    const from = current.indexOf(mailboxIdentity(folder))
    const to = current.indexOf(mailboxIdentity(neighbour))
    if (from >= 0 && to >= 0) [current[from], current[to]] = [current[to], current[from]]
    return current
}

export function changeFavoriteFolder(paths, folder, next) {
    return favoriteFolders(favoriteFolders(paths).map((path) => {
        if (!folderIsInside(path, folder)) return path
        return next ? next + path.slice(folder.length) : null
    }))
}

// Dashboard's rename action returns a boolean after refreshing the folders.
// Only accept a complete, unambiguous substitution of the original subtree.
export function renamedFolder(before, after, folder) {
    if (!before.includes(folder) || after.includes(folder) || before.length !== after.length) return null
    const old = new Set(before)
    const refreshed = new Set(after)
    const parent = folder.slice(0, folder.lastIndexOf('/') + 1)
    const added = after.filter((path) => !old.has(path) && path.startsWith(parent))
    const next = added.find((path) => !path.slice(parent.length).includes('/'))
    if (!validFolderPath(next)) return null
    return before.every((path) => refreshed.has(folderIsInside(path, folder)
        ? next + path.slice(folder.length) : path)) ? next : null
}
