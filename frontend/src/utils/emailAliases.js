import { foldSearchText } from './searchText.js'

export const MAX_BACKUP_BYTES = 2 * 1024 * 1024
export const MAX_SERVICE_LENGTH = 160
export const MAX_NOTE_LENGTH = 1000
const RANDOM_TAG_LENGTH = 12

// Only unquoted ASCII dot-atoms. Never repair a mailbox or domain by silently
// changing its destination. Only the generated portion may be sanitized.
const atom = /^[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+$/
const domainLabel = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
const unsafeText = /[\p{Cc}\p{Bidi_Control}]/u

function requireValid(condition) {
    if (!condition) throw new TypeError('Invalid alias data')
}

function normalizeDomain(domain) {
    requireValid(typeof domain === 'string' && domain.length <= 253 && domain.includes('.')
        && domain.split('.').every(label => domainLabel.test(label)))
    return domain.toLowerCase()
}

function normalizeAddress(address) {
    requireValid(typeof address === 'string' && address.length <= 254)
    const parts = address.split('@')
    const [local, domain] = parts
    requireValid(parts.length === 2 && local.length <= 64 && local.split('.').every(part => atom.test(part)))
    return local + '@' + normalizeDomain(domain)
}

export function sanitizeLocalPart(value) {
    requireValid(typeof value === 'string')
    return foldSearchText(value)
        .replace(/[^a-z0-9._-]/g, '')
        .replace(/\.+/g, '.')
        .replace(/^\./, '')
        .slice(0, 64)
        .replace(/\.$/, '')
}

export function randomAliasTag() {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(RANDOM_TAG_LENGTH))
    return Array.from(bytes, byte => alphabet[byte & 31]).join('')
}

// Supplying a fixed tag makes previews reproducible. Never shorten a random
// tag to fit a long mailbox. Longer human-provided tags can use the full space.
function buildAlias(base, domain, tag, service) {
    const available = Math.min(64, 253 - domain.length) - base.length
    const safeTag = sanitizeLocalPart(tag)
    requireValid(safeTag && available >= Math.min(safeTag.length, RANDOM_TAG_LENGTH))
    const suffix = safeTag.slice(0, available).replace(/\.$/, '')
    const budget = available - suffix.length
    const prefix = sanitizeLocalPart(service).slice(0, Math.max(0, budget - 1)).replace(/\.$/, '')
    return base + (prefix ? prefix + '.' : '') + suffix + '@' + domain
}

export function generatePlusAlias(email, tag = randomAliasTag(), service = '') {
    const [local, domain] = normalizeAddress(email).split('@')
    return buildAlias(local + '+', domain, tag, service)
}

export function generateCatchAllAlias(domain, service = '', tag = randomAliasTag()) {
    return buildAlias('', normalizeDomain(domain), tag, service)
}

export function filterAliases(aliases, { query = '', status = 'all' } = {}) {
    const needle = foldSearchText(query.trim())
    return aliases.filter(item => (status === 'all' || item.status === status)
        && (!needle || foldSearchText(item.service).includes(needle)
            || foldSearchText(item.address).includes(needle)))
}

function validTimestamp(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString() === value
}

function cleanEntry({ address, service, note, createdAt, status, lastUsedAt }) {
    requireValid(typeof service === 'string' && service.trim() && service.length <= MAX_SERVICE_LENGTH
        && !unsafeText.test(service))
    requireValid(typeof note === 'string' && note.length <= MAX_NOTE_LENGTH && !unsafeText.test(note))
    requireValid(status === 'active' || status === 'disabled')
    requireValid(validTimestamp(createdAt) && (lastUsedAt === null || validTimestamp(lastUsedAt)))
    return { address: normalizeAddress(address), service: service.trim(), note: note.trim(), createdAt, status, lastUsedAt }
}

function checkSize(json) {
    requireValid(typeof json === 'string' && json.length <= MAX_BACKUP_BYTES
        && new TextEncoder().encode(json).length <= MAX_BACKUP_BYTES)
}

// One versioned document per account. Re-read on every mutation so an old
// dialog cannot overwrite a newer directory snapshot or revive a deleted row.
export function createAliasDirectory(accountId, storage = globalThis.localStorage) {
    requireValid((typeof accountId === 'string' && accountId.trim() === accountId && accountId)
        || Number.isSafeInteger(accountId))
    const account = String(accountId)
    const key = 'guvercin_email_aliases_v1_' + account

    function parse(json) {
        checkSize(json)
        const data = JSON.parse(json)
        requireValid(data?.version === 1 && data.account === account && Array.isArray(data.aliases))
        const aliases = data.aliases.map(cleanEntry)
        requireValid(new Set(aliases.map(item => item.address)).size === aliases.length)
        return aliases
    }

    function list() {
        const json = storage.getItem(key)
        return json === null ? [] : parse(json)
    }

    function serialize(aliases) {
        const json = JSON.stringify({ version: 1, account, aliases })
        checkSize(json)
        return json
    }

    function save(aliases) {
        storage.setItem(key, serialize(aliases))
        return aliases
    }

    function change(address, update) {
        const aliases = list()
        const index = aliases.findIndex(item => item.address === address)
        requireValid(index >= 0)
        if (update) aliases[index] = cleanEntry(update(aliases[index]))
        else aliases.splice(index, 1)
        return save(aliases)
    }

    return {
        list,
        add({ address, service, note = '' }) {
            const item = cleanEntry({
                address, service, note, createdAt: new Date().toISOString(), status: 'active', lastUsedAt: null,
            })
            const aliases = list()
            requireValid(!aliases.some(other => other.address === item.address))
            return save([item, ...aliases])
        },
        setStatus(address, status) {
            return change(address, item => ({ ...item, status }))
        },
        markUsed(address) {
            return change(address, item => {
                requireValid(item.status === 'active')
                return { ...item, lastUsedAt: new Date().toISOString() }
            })
        },
        remove(address) {
            return change(address)
        },
        exportJSON() {
            return serialize(list())
        },
        importJSON(json) {
            const incoming = parse(json)
            const aliases = list()
            const existing = new Set(aliases.map(item => item.address))
            // A backup must never re-enable locally disabled aliases.
            return save([...aliases, ...incoming.filter(item => !existing.has(item.address))])
        },
    }
}
