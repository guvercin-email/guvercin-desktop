import { mailboxIdentity } from './mailIdentity.js'
import { foldSearchText } from './searchText.js'

const FORMAT = 'guvercin-cold-vault-v1'
const MAX_BYTES = 64 * 1024 * 1024
const DAY = 86400000

// The cache uses 0 for unknown dates. Use UTC for both planning and browsing,
// including the ends of date ranges, regardless of the reader's time zone.
function dayStart(value) {
    if (!/^\d{4}-\d\d-\d\d$/.test(value)) return NaN
    const ms = Date.parse(value)
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value) ? ms : NaN
}

function messageTime(record) {
    const value = record.date_ms ?? record.dateMs ?? record.date
    if (typeof value !== 'string') return value && Number.isFinite(value) ? new Date(value).getTime() : NaN
    const date = value.trim()
    if (/^\d{4}-\d\d-\d\d(?:$|[T ])/i.test(date)) {
        const start = dayStart(date.slice(0, 10))
        if (!Number.isFinite(start) || date.length === 10) return start
        // A local ISO timestamp without an offset must travel with the vault.
        return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(date) ? date : date + 'Z')
    }
    // MailPreview uses RFC 2822. Avoid Date.parse's numeric shorthand
    // (for example, "0" is otherwise parsed as January 2000).
    return /\d:\d\d/.test(date) ? Date.parse(date) : NaN
}

function anniversary(now, years) {
    if (years !== 1 && years !== 2) return NaN
    const date = new Date(now)
    const month = date.getUTCMonth()
    date.setUTCFullYear(date.getUTCFullYear() - years)
    if (month !== date.getUTCMonth()) date.setUTCDate(0) // Feb 29 → Feb 28
    return date.setUTCHours(0, 0, 0, 0)
}

function sizeOf(record) {
    return record.size_bytes ?? record.sizeBytes ?? record.size
}

function accountOf(record) {
    return record.accountId ?? record.account_id
}

function unavailableReason(row) {
    const size = sizeOf(row)
    const length = row.rawLength
    if (row.rawAvailable === false || length === 0) return 'missing'
    if (size > MAX_BYTES || length > MAX_BYTES) return 'oversize'
    if (length != null && (!Number.isSafeInteger(length) || length < 0 || (size > 0 && length !== size))) {
        return 'incomplete'
    }
}

// Input is one account's visible MailPreview rows, optionally enriched with
// rawLength, role and pendingMutation. Never materialize RFC822 data here.
export function planColdVault(messages, {
    accountId, cutoff, years = 1, now = Date.now(), excludeStarred = true, excludeUnread = true,
} = {}) {
    const beforeMs = cutoff === undefined ? anniversary(now, years) : dayStart(cutoff)
    const candidates = []
    const skipped = { drafts: 0, outbox: 0, pending: 0, undated: 0, missing: 0, oversize: 0, incomplete: 0 }
    let estimatedBytes = 0
    let unknownSizes = 0
    for (const row of messages) {
        if (!Number.isFinite(beforeMs)) break
        if (accountId != null && accountOf(row) != null && accountOf(row) !== accountId) continue
        const role = String(row.role || row.mailbox || row.folder || '').toLowerCase()
        const time = messageTime(row)
        if (row.draft || role === 'drafts') skipped.drafts++
        else if (role === 'outbox') skipped.outbox++
        else if (row.pendingMutation) skipped.pending++
        else if (!Number.isFinite(time)) skipped.undated++
        else if (time < beforeMs) {
            if (excludeStarred && (row.flagged || row.starred)) continue
            if (excludeUnread && (row.unread ?? row.is_unread ?? !(row.seen ?? row.read ?? true))) continue
            const reason = unavailableReason(row)
            if (reason) {
                skipped[reason]++
                continue
            }
            candidates.push(row)
            const bytes = row.rawLength ?? sizeOf(row)
            if (Number.isSafeInteger(bytes) && bytes > 0) estimatedBytes += bytes
            else unknownSizes++
        }
    }

    // Payload estimate only. Label duplication, encryption and index overhead
    // affect actual file size. Both source copies stay in place.
    return {
        beforeMs, candidates, skipped, unknownSizes, estimatedBytes,
        potentialImapBytes: estimatedBytes, diskSavedBytes: 0, imapSavedBytes: 0,
        deleteFromServer: false,
    }
}

function summary(row) {
    const address = row.address ?? row.sender_address
    const name = row.name ?? row.sender_name
    return {
        folder: mailboxIdentity(row.mailbox ?? row.folder ?? 'INBOX'),
        uid: String(row.uid ?? row.id ?? ''),
        generation: row.uid_validity ?? row.generation ?? 0,
        dateMs: messageTime(row),
        sender: String(row.sender ?? [name, address].filter(Boolean).join(' ')),
        subject: String(row.subject ?? ''),
        hasAttachment: Boolean(row.hasAttachment ?? row.has_attachment ?? row.has_attachments ?? row.attachments?.length),
    }
}

function location(item) {
    return JSON.stringify([item.folder, item.uid, item.generation])
}

async function sha256(data) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', data)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

const hashJson = value => sha256(new TextEncoder().encode(JSON.stringify(value)))

/**
 * Deterministic frontend inventory, not the SQLCipher file format. The native
 * reader must bound reads before allocation, check the file independently
 * and reparse MIME to validate derived fields. Hash only original octets.
 * readRaw(record, {maxBytes, signal}) may supply one record at a time.
 */
export async function buildColdVaultManifest(records, { accountLabel, readRaw, signal } = {}) {
    if (typeof accountLabel !== 'string' || !accountLabel.trim()) throw new TypeError('Missing account label')
    const sources = new Set(records.map(accountOf).filter(id => id != null))
    if (sources.size > 1) throw new TypeError('Mixed accounts')
    const checksums = []
    const unique = new Set()
    const locations = new Set()
    let first = Infinity
    let last = -Infinity

    for (const row of records) {
        signal?.throwIfAborted()
        const item = summary(row)
        const key = location(item)
        if (!item.uid || typeof item.folder !== 'string' || !item.folder ||
            !Number.isSafeInteger(item.generation) || item.generation < 0 ||
            !Number.isFinite(item.dateMs) || locations.has(key)) {
            throw new TypeError('Invalid or duplicate vault location')
        }
        locations.add(key)
        const size = sizeOf(row)
        if (unavailableReason(row)) {
            throw new RangeError('Unavailable or oversized message')
        }
        const raw = readRaw ? await readRaw(row, { maxBytes: MAX_BYTES, signal }) : row.raw ?? row.raw_rfc822
        signal?.throwIfAborted()
        if (!(raw instanceof Uint8Array || raw instanceof ArrayBuffer) || !raw.byteLength ||
            raw.byteLength > MAX_BYTES || (size > 0 && size !== raw.byteLength) ||
            (row.rawLength != null && row.rawLength !== raw.byteLength)) {
            throw new RangeError('Missing or incomplete raw message')
        }
        const rawSha256 = await sha256(raw)
        checksums.push({ location: key, rawSha256, metadataSha256: await hashJson(item) })
        unique.add(rawSha256)
        first = Math.min(first, item.dateMs)
        last = Math.max(last, item.dateMs)
    }
    // Ordinal comparison is independent of the host locale and input order.
    checksums.sort((a, b) => a.location < b.location ? -1 : a.location > b.location ? 1 : 0)
    const inventory = {
        format: FORMAT, accountLabel, deleteFromServer: false,
        messageCount: unique.size, locationCount: checksums.length,
        dateRange: checksums.length ? { from: first, to: last } : null,
        checksums,
    }
    signal?.throwIfAborted()
    return { ...inventory, inventorySha256: await hashJson(inventory) }
}

// Compare against the complete rebuilt schema. Object key order can change
// across serialization, but extra fields and reordered locations are invalid.
function matches(expected, actual) {
    if (expected === actual) return true
    if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false
    const keys = Object.keys(expected)
    return Array.isArray(expected) === Array.isArray(actual) && keys.length === Object.keys(actual).length &&
        keys.every(key => Object.hasOwn(actual, key) && matches(expected[key], actual[key]))
}

export async function verifyColdVaultManifest(manifest, records, { accountLabel = manifest?.accountLabel, readRaw, signal } = {}) {
    if (manifest?.format !== FORMAT || manifest.deleteFromServer !== false ||
        manifest.accountLabel !== accountLabel || manifest.locationCount !== records.length) return false
    const rebuilt = await buildColdVaultManifest(records, { accountLabel, readRaw, signal })
    return matches(rebuilt, manifest)
}

/** Snapshot only searchable headers. Collapse copies only after verifying the inventory. */
export function buildColdVaultIndex(records, verifiedManifest) {
    const digests = new Map(verifiedManifest?.checksums.map(entry => [entry.location, entry.rawSha256]))
    const seen = new Set()
    const items = []
    for (const row of records) {
        const item = summary(row)
        if (verifiedManifest) {
            const digest = digests.get(location(item))
            if (digest && seen.has(digest)) continue
            if (digest) seen.add(digest)
        }
        items.push(item)
    }
    items.sort((a, b) => (b.dateMs || 0) - (a.dateMs || 0))
    // Keep folded fields in scan order. Queries never need to read the
    // original headers of non-matching messages.
    const entries = items.map(item => ({
        item, time: item.dateMs, hasAttachment: item.hasAttachment,
        sender: foldSearchText(item.sender), subject: foldSearchText(item.subject),
    }))

    return function search({ query = '', sender = '', subject = '', from, to, hasAttachment } = {}, limit = Infinity) {
        if (!(limit > 0)) return []
        const start = from ? dayStart(from) : -Infinity
        const end = to ? dayStart(to) + DAY : Infinity
        const text = foldSearchText(query).trim()
        const author = foldSearchText(sender).trim()
        const title = foldSearchText(subject).trim()
        const results = []
        for (const entry of entries) {
            if (entry.time < start) break
            if ((from || to) && !(entry.time < end && entry.time >= start)) continue
            if (hasAttachment != null && entry.hasAttachment !== hasAttachment) continue
            if (author && !entry.sender.includes(author)) continue
            if (title && !entry.subject.includes(title)) continue
            if (text && !entry.sender.includes(text) && !entry.subject.includes(text)) continue
            results.push(entry.item)
            if (results.length >= limit) break
        }
        return results
    }
}
