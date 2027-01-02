import { SMART_INBOX_CATEGORIES } from './smartInbox.js'

const STORAGE_PREFIX = 'sender_screener_v1_'
export const SCREENING_DECISIONS = Object.freeze(['approved', 'blocked', 'pending'])
const VALID_DECISIONS = new Set(SCREENING_DECISIONS)

function storageKey(accountId) {
    return `${STORAGE_PREFIX}${accountId == null || accountId === '' ? 'default' : String(accountId)}`
}

function resolveStorage(storage) {
    if (storage) return storage
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
        return globalThis.localStorage
    }
    return null
}

/**
 * Normalizes a raw sender string (e.g. `"Alice <Alice@Example.COM>"` or
 * `"alice@example.com"`) into a lowercase email address, or `""` if invalid.
 */
export function normalizeSenderAddress(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed) return ''
    const angle = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/)
    const candidate = (angle ? angle[1] : trimmed).trim().toLowerCase()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : ''
}

/**
 * Extracts a normalized lowercase domain from an email address or raw domain string.
 */
export function normalizeSenderDomain(raw) {
    if (typeof raw !== 'string') return ''
    const addr = normalizeSenderAddress(raw)
    if (addr) {
        return addr.slice(addr.lastIndexOf('@') + 1)
    }
    const cleaned = raw.trim().toLowerCase().replace(/^@+/, '')
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(cleaned) ? cleaned : ''
}

function emptyState() {
    return { addresses: {}, domains: {} }
}

// Only an approved sender has an inbox category of its own.
function splitOf(decision, splitKey) {
    return decision === 'approved' && SMART_INBOX_CATEGORIES.includes(splitKey) ? { splitKey } : {}
}

/**
 * Reads the persisted per-account screening state.
 */
export function readScreenerState(accountId, storage) {
    const store = resolveStorage(storage)
    if (!store) return emptyState()
    try {
        const raw = store.getItem(storageKey(accountId))
        if (!raw) return emptyState()
        const parsed = JSON.parse(raw)
        const addresses = {}
        const domains = {}
        if (parsed && typeof parsed.addresses === 'object' && parsed.addresses) {
            for (const [key, entry] of Object.entries(parsed.addresses)) {
                const norm = normalizeSenderAddress(key)
                if (norm && entry && VALID_DECISIONS.has(entry.decision)) {
                    addresses[norm] = {
                        decision: entry.decision,
                        updatedAt: Number(entry.updatedAt) || 0,
                        ...splitOf(entry.decision, entry.splitKey),
                    }
                }
            }
        }
        if (parsed && typeof parsed.domains === 'object' && parsed.domains) {
            for (const [key, entry] of Object.entries(parsed.domains)) {
                const norm = normalizeSenderDomain(key)
                if (norm && entry && VALID_DECISIONS.has(entry.decision)) {
                    domains[norm] = {
                        decision: entry.decision,
                        updatedAt: Number(entry.updatedAt) || 0,
                    }
                }
            }
        }
        return { addresses, domains }
    } catch (error) {
        console.warn('[senderScreener] Failed to read screener state:', error)
        return emptyState()
    }
}

/**
 * Persists the per-account screening state.
 */
export function writeScreenerState(accountId, state, storage) {
    const store = resolveStorage(storage)
    if (!store) return false
    try {
        store.setItem(storageKey(accountId), JSON.stringify({
            addresses: state?.addresses || {},
            domains: state?.domains || {},
        }))
        return true
    } catch (error) {
        console.warn('[senderScreener] Failed to persist screener state:', error)
        return false
    }
}

/**
 * Sets a screening decision ('approved' | 'blocked' | 'pending') for a sender address.
 * An approval may name the smart inbox category that the sender's mail belongs in.
 */
export function setSenderDecision(accountId, rawAddress, decision, storage, splitKey = null) {
    if (!VALID_DECISIONS.has(decision)) {
        throw new Error(`Invalid screening decision: ${decision}`)
    }
    const address = normalizeSenderAddress(rawAddress)
    if (!address) return null
    const state = readScreenerState(accountId, storage)
    state.addresses[address] = { decision, updatedAt: Date.now(), ...splitOf(decision, splitKey) }
    writeScreenerState(accountId, state, storage)
    return state.addresses[address]
}

/**
 * Sets a screening decision ('approved' | 'blocked' | 'pending') for a sender domain.
 */
export function setDomainDecision(accountId, rawDomain, decision, storage) {
    if (!VALID_DECISIONS.has(decision)) {
        throw new Error(`Invalid screening decision: ${decision}`)
    }
    const domain = normalizeSenderDomain(rawDomain)
    if (!domain) return null
    const state = readScreenerState(accountId, storage)
    state.domains[domain] = { decision, updatedAt: Date.now() }
    writeScreenerState(accountId, state, storage)
    return state.domains[domain]
}

/**
 * Resolves the effective screening decision for a sender.
 * Precedence:
 *   1. Explicit address decision
 *   2. Explicit domain decision
 *   3. Known-contact auto-approval (if `knownContacts` contains the address)
 *   4. 'pending'
 */
export function getSenderDecision(accountId, rawAddress, options = {}) {
    const { knownContacts = [], storage } = options
    const address = normalizeSenderAddress(rawAddress)
    if (!address) return 'pending'

    const state = readScreenerState(accountId, storage)
    if (state.addresses[address]?.decision) {
        return state.addresses[address].decision
    }

    const domain = normalizeSenderDomain(address)
    if (domain && state.domains[domain]?.decision) {
        return state.domains[domain].decision
    }

    if (isKnownContact(address, knownContacts)) {
        return 'approved'
    }

    return 'pending'
}

/**
 * Returns true if `rawAddress` matches any email in `knownContacts`.
 */
export function isKnownContact(rawAddress, knownContacts = []) {
    const target = normalizeSenderAddress(rawAddress)
    if (!target || !knownContacts) return false
    for (const entry of knownContacts) {
        if (typeof entry === 'string') {
            if (normalizeSenderAddress(entry) === target) return true
        } else if (entry && typeof entry === 'object') {
            const candidates = [
                entry.email,
                entry.address,
                ...(Array.isArray(entry.emails) ? entry.emails : []),
            ]
            if (candidates.some((c) => normalizeSenderAddress(typeof c === 'string' ? c : c?.value) === target)) {
                return true
            }
        }
    }
    return false
}

/**
 * Auto-approves a list of known contact addresses for the given account without
 * overriding any explicitly blocked senders.
 */
export function autoApproveKnownContacts(accountId, knownContacts = [], storage) {
    const state = readScreenerState(accountId, storage)
    let added = 0
    const now = Date.now()

    for (const entry of knownContacts || []) {
        const candidates = typeof entry === 'string'
            ? [entry]
            : [entry?.email, entry?.address, ...(Array.isArray(entry?.emails) ? entry.emails : [])]
        for (const candidate of candidates) {
            const addr = normalizeSenderAddress(typeof candidate === 'string' ? candidate : candidate?.value)
            if (!addr) continue
            if (state.addresses[addr]?.decision === 'blocked') continue
            if (state.addresses[addr]?.decision === 'approved') continue
            state.addresses[addr] = { decision: 'approved', updatedAt: now }
            added += 1
        }
    }

    if (added > 0) {
        writeScreenerState(accountId, state, storage)
    }
    return added
}

/**
 * Clears all screening decisions for an account.
 */
export function clearScreenerState(accountId, storage) {
    const store = resolveStorage(storage)
    if (!store) return
    try {
        store.removeItem(storageKey(accountId))
    } catch (error) {
        console.warn('[senderScreener] Failed to clear screener state:', error)
    }
}
