import { apiFetch } from './api.js'
import { getComposeSettings, saveComposeSettings } from './composeSettings.js'
import { getGeneralSettings, saveGeneralSettings } from './generalSettings.js'
import { getNotificationSettings, saveNotificationSettings } from './notificationSettings.js'
import { getUIPreferences, saveUIPreferences } from './uiPreferences.js'

const MAX_BACKUP_BYTES = 64 * 1024 * 1024
const preferences = {
    compose: [getComposeSettings, saveComposeSettings],
    general: [getGeneralSettings, saveGeneralSettings],
    notifications: [getNotificationSettings, saveNotificationSettings],
    ui: [getUIPreferences, saveUIPreferences],
}

async function request(operation, body) {
    const response = await apiFetch(`/api/backup/${operation}`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || `Backup request failed (${response.status})`)
    }
    return response.json()
}

async function encodeBackup(file) {
    if (typeof file === 'string') return file
    const size = file instanceof Blob ? file.size : file?.byteLength
    if (size > MAX_BACKUP_BYTES) throw new Error('The backup is too large.')
    const bytes = file instanceof Blob ? new Uint8Array(await file.arrayBuffer())
        : file instanceof ArrayBuffer ? new Uint8Array(file) : file
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a backup file, bytes, or base64.')
    const chunks = []
    for (let offset = 0; offset < bytes.length; offset += 0x6000) {
        chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 0x6000))))
    }
    return chunks.join('')
}

// Snapshot only the app's supported preference stores, using email rather
// than machine-specific account IDs. Pass the result to exportBackup.
export function snapshotBackupSettings(accounts) {
    return {
        account_preferences: accounts.filter(account => account.email_address).map(({ account_id, email_address }) => ({
            email: email_address,
            ...Object.fromEntries(Object.entries(preferences).map(([key, [get]]) => [key, get(account_id)])),
        })),
    }
}

export async function exportBackup(passphrase, clientSettings, mode = 'lightweight') {
    const { filename, backup_base64, summary } = await request('export', {
        passphrase, client_settings: clientSettings, mode,
    })
    const chunks = []
    for (let offset = 0; offset < backup_base64.length; offset += 0x10000) {
        const decoded = atob(backup_base64.slice(offset, offset + 0x10000))
        chunks.push(Uint8Array.from(decoded, char => char.charCodeAt(0)))
    }
    return { filename, blob: new Blob(chunks, { type: 'application/octet-stream' }), summary }
}

export async function inspectBackup(passphrase, file) {
    return request('inspect', { passphrase, backup_base64: await encodeBackup(file) })
}

export async function restoreBackup(passphrase, file) {
    const result = await request('restore', { passphrase, backup_base64: await encodeBackup(file) })
    const snapshots = result.client_settings?.account_preferences
    if (Array.isArray(snapshots)) {
        const byEmail = new Map(snapshots.map(snapshot => [snapshot?.email, snapshot]))
        for (const { email, account_id } of result.restored_accounts) {
            const snapshot = byEmail.get(email)
            for (const [key, [get, save]] of Object.entries(preferences)) {
                const value = snapshot?.[key]
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    save(account_id, { ...get(account_id), ...value })
                }
            }
        }
    }
    return result
}
