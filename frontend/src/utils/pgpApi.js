import { apiFetch } from './api.js'

/** Largest key file the manager reads; the backend refuses more than 1 MiB. */
export const MAX_KEY_FILE_BYTES = 1024 * 1024
export const KEY_FILE_ACCEPT = '.asc,.pub,.txt,.key,application/pgp-keys,text/plain'

const PUBLIC_KEY_HEADER = '-----BEGIN PGP PUBLIC KEY BLOCK-----'
const PRIVATE_KEY_HEADER = /-----BEGIN PGP (PRIVATE|SECRET) KEY BLOCK-----/

function base(accountId) {
    if (accountId === null || accountId === undefined || accountId === '') {
        throw new TypeError('An account is required.')
    }
    return `/api/pgp/${encodeURIComponent(accountId)}`
}

async function request(path, { method = 'GET', body, signal } = {}) {
    const options = { method, cache: 'no-store', signal }
    if (body !== undefined) {
        options.headers = { 'Content-Type': 'application/json' }
        options.body = JSON.stringify(body)
    }
    const response = await apiFetch(path, options)
    const data = await response.json().catch(() => null)
    if (!response.ok) {
        const error = new Error(data?.message || `OpenPGP request failed (${response.status})`)
        // `gpg_unavailable` arrives as the status; other failures carry a code.
        error.code = data?.status === 'gpg_unavailable' ? 'gpg_unavailable' : data?.code || 'request_failed'
        error.httpStatus = response.status
        error.missing = Array.isArray(data?.missing) ? data.missing : []
        throw error
    }
    return data
}

export function getPgpStatus(accountId, options) {
    return request(`${base(accountId)}/status`, options)
}

export async function listPgpKeys(accountId, options) {
    const data = await request(`${base(accountId)}/keys`, options)
    return Array.isArray(data?.keys) ? data.keys : []
}

export function importPgpKey(accountId, armoredKey) {
    return request(`${base(accountId)}/keys/import`, {
        method: 'POST',
        body: { armored_key: String(armoredKey ?? '') },
    })
}

export function deletePgpKey(accountId, fingerprint) {
    const compact = normalizeFingerprint(fingerprint)
    if (!compact) throw new TypeError('A fingerprint has 40 hexadecimal digits.')
    return request(`${base(accountId)}/keys/${compact}`, { method: 'DELETE' })
}

export function encryptPgpMessage(accountId, recipientEmails, plaintext) {
    return request(`${base(accountId)}/encrypt`, {
        method: 'POST',
        body: { recipient_emails: [...recipientEmails], plaintext: String(plaintext ?? '') },
    })
}

export function verifyPgpMessage(accountId, signedMessage) {
    return request(`${base(accountId)}/verify`, {
        method: 'POST',
        body: { signed_message: String(signedMessage ?? '') },
    })
}

/** Uppercase 40-hex fingerprint without spaces, or '' when it is not one. */
export function normalizeFingerprint(value) {
    const compact = String(value ?? '').replace(/\s+/g, '').toUpperCase()
    return /^[0-9A-F]{40}$/.test(compact) ? compact : ''
}

/** `51E8 4FBF BCD4 …`: groups of four, as key servers and gpg show them. */
export function formatFingerprint(value) {
    const compact = String(value ?? '').replace(/\s+/g, '').toUpperCase()
    return compact.match(/.{1,4}/g)?.join(' ') ?? ''
}

/** What pasted text is, judged by its armor header, before it is sent. */
export function classifyArmoredKey(text) {
    const value = String(text ?? '')
    if (PRIVATE_KEY_HEADER.test(value)) return 'private'
    if (value.includes(PUBLIC_KEY_HEADER)) return 'public'
    return 'invalid'
}

/** Reads a dropped or chosen .asc/.pub file as text. */
export async function readKeyFile(file) {
    if (!file) throw new TypeError('No file was chosen.')
    if (file.size > MAX_KEY_FILE_BYTES) {
        const error = new Error('The key file is too large.')
        error.code = 'too_large'
        throw error
    }
    return file.text()
}
