import { apiFetch } from './api.js'

const legacyKey = (accountId) => `snoozed_mail_${accountId}`
const migrations = new Map()

const isEntry = (entry) => typeof entry?.key === 'string' && entry.key && Number.isFinite(entry.until)

function readLegacy(accountId) {
    try {
        const entries = JSON.parse(localStorage.getItem(legacyKey(accountId)) || '[]')
        return Array.isArray(entries) ? entries.filter(isEntry) : []
    } catch {
        return []
    }
}

async function request(accountId, query = '', options) {
    const response = await apiFetch(`/api/snooze/${accountId}${query}`, { cache: 'no-store', ...options })
    if (!response.ok) throw new Error(`Snooze request failed (${response.status})`)
    return response
}

function post(accountId, entries, ifAbsent) {
    return request(accountId, '', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            entries: entries.map(({ key, subject, until }) => ({ key, subject: subject || '', until })),
            if_absent: ifAbsent,
        }),
    })
}

// Moves snoozes kept by older versions into the database. The local copy is
// removed only after the backend has accepted it.
function migrate(accountId) {
    if (localStorage.getItem(legacyKey(accountId)) === null) return Promise.resolve()
    if (!migrations.has(accountId)) {
        const run = async () => {
            const pending = readLegacy(accountId).filter(({ until }) => until > Date.now())
            if (pending.length) await post(accountId, pending, true)
            localStorage.removeItem(legacyKey(accountId))
        }
        migrations.set(accountId, run().finally(() => migrations.delete(accountId)))
    }
    return migrations.get(accountId)
}

export async function loadSnoozedMail(accountId) {
    await migrate(accountId)
    const { snoozes } = await (await request(accountId)).json()
    return snoozes.filter(isEntry)
}

export async function saveSnoozedMail(accountId, entry) {
    await post(accountId, [entry], false)
}

export function readSnoozedMail(accountId) {
    return readLegacy(accountId)
}

export async function removeSnoozedMail(accountId, key) {
    await request(accountId, `?key=${encodeURIComponent(key)}`, { method: 'DELETE' })
}
