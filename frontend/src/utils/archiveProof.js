// guvercin-proof-v1 uses compact JSON.stringify in the field order below,
// UTF-8 and lowercase hex. No clock, locale, network, or mailbox state.
const VERSION = 'guvercin-proof-v1'
const ALGORITHM = 'SHA-256'
const encoder = new TextEncoder()

async function sha256(bytes) {
    const digest = await globalThis.crypto.subtle.digest(ALGORITHM, bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

function text(value) {
    if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) {
        throw new TypeError('Expected well-formed Unicode text')
    }
    return value.normalize('NFC').replace(/\r\n?/g, '\n')
}

function header(value = '') {
    return text(value).replace(/[ \t\n]+/g, ' ').trim()
}

function mailbox(value) {
    if (Array.isArray(value)) return value.map(mailbox).join(', ')
    if (typeof value === 'string') return header(value)
    if (!value || typeof value !== 'object') throw new TypeError('Invalid mailbox')
    const name = header(value.name)
    const address = header(value.address ?? value.email)
    return name && address ? `${name} <${address}>` : name || address
}

function canonicalHeaders(message) {
    // Read only these five fields. Never serialize a headers object, a raw
    // header block, or arbitrary properties of a recipient (including Bcc).
    const get = (...names) => {
        for (const source of [message.headers, message]) {
            if (source == null) continue
            if (typeof source !== 'object' || Array.isArray(source)) throw new TypeError('Expected a header map')
            const keys = Object.keys(source).filter(key => names.includes(key.toLowerCase()))
            if (keys.length > 1) throw new TypeError('Ambiguous message header')
            if (keys.length) return source[keys[0]]
        }
    }
    const from = get('from') ?? {
        name: message.from_name ?? message.name,
        address: message.from_address ?? message.address,
    }
    return JSON.stringify({
        from: mailbox(from),
        to: mailbox(get('to') ?? message.recipient_to ?? ''),
        date: header(get('date') ?? ''),
        subject: header(get('subject') ?? ''),
        messageId: header(get('message-id', 'message_id', 'messageid') ?? ''),
    })
}

async function rawBytes(value) {
    if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer())
    if (value instanceof ArrayBuffer) return new Uint8Array(value)
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    if (Array.isArray(value)) {
        for (const byte of value) {
            if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new TypeError('Invalid byte')
        }
        return Uint8Array.from(value)
    }
    throw new TypeError('Missing or invalid local bytes')
}

async function canonicalBody(message) {
    // Preserve whitespace, including the final newline. Bind both MIME
    // alternatives when HTML is present, without parsing or rendering it.
    const plain = message.plain_body ?? message.plainBody ?? message.text
    const html = message.html_body ?? message.htmlBody ?? message.html
    const body = message.body ?? message.bodyBytes ?? plain
    if (html != null && html !== '') {
        const parts = { plain: text(body ?? ''), html: text(html) }
        return { bodyFormat: 'plain+html', body: await sha256(encoder.encode(JSON.stringify(parts))) }
    }
    if (typeof body === 'string' || (body == null && html === '')) {
        return { bodyFormat: 'text', body: await sha256(encoder.encode(text(body ?? ''))) }
    }
    return { bodyFormat: 'bytes', body: await sha256(await rawBytes(body)) }
}

async function attachmentProof(file) {
    const filename = file.filename ?? file.name
    if (typeof filename !== 'string') throw new TypeError('Missing attachment filename')
    const base64 = file.data_base64 ?? file.base64
    const content = file instanceof Blob ? file : file.bytes ?? file.data ?? file.content
    // Never trust a supplied digest or substitute empty bytes for a preview.
    let bytes
    if (base64 != null) {
        if (typeof base64 !== 'string') throw new TypeError('Invalid base64')
        const decoded = atob(base64)
        bytes = new Uint8Array(decoded.length)
        for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    } else {
        bytes = typeof content === 'string' ? encoder.encode(content) : await rawBytes(content)
    }
    if (file.size != null && file.size !== bytes.byteLength) throw new TypeError('Incomplete attachment')
    return { filename, size: bytes.byteLength, sha256: await sha256(bytes) }
}

/**
 * Pass a complete message (e.g. merged MailPreview and MailContent) with
 * local attachment bytes. JSON.stringify the result for the canonical file.
 * The bundle hashes the manifest excluding the bundle field itself.
 */
export async function generateArchiveProof(message) {
    const files = message.attachments ?? []
    if (!Array.isArray(files)) throw new TypeError('Invalid attachment list')
    const headers = await sha256(encoder.encode(canonicalHeaders(message)))
    const { bodyFormat, body } = await canonicalBody(message)
    const attachments = []
    // Keep MIME order and duplicates. Decode one attachment at a time.
    for (const file of files) attachments.push(await attachmentProof(file))
    const manifest = { version: VERSION, algorithm: ALGORITHM, headers, bodyFormat, body, attachments }
    return { ...manifest, bundle: await sha256(encoder.encode(JSON.stringify(manifest))) }
}

function hasFields(value, fields) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

function parseProof(input) {
    const json = typeof input === 'string' ? input : JSON.stringify(input)
    const proof = JSON.parse(json)
    const fields = ['version', 'algorithm', 'headers', 'bodyFormat', 'body', 'attachments', 'bundle']
    const fileFields = ['filename', 'size', 'sha256']
    if (!hasFields(proof, fields) || proof.version !== VERSION || proof.algorithm !== ALGORITHM
        || !Array.isArray(proof.attachments) || !proof.attachments.every(file => hasFields(file, fileFields))) {
        return null
    }
    // JSON.parse silently keeps the last duplicate key. In this fixed schema
    // every member separator outside string literals must be accounted for.
    const separators = json.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1
    if (separators !== fields.length + fileFields.length * proof.attachments.length) return null
    return proof
}

function failure(reason) {
    const checks = { headers: false, body: false, attachments: false, bundle: false }
    return { valid: false, checks, mismatches: [reason] }
}

/** Compare with a separately retained proof. This is an unsigned digest. */
export async function verifyArchiveProof(message, proofJson) {
    let proof
    try {
        proof = parseProof(proofJson)
    } catch {
        return failure('invalid-proof')
    }
    if (!proof) return failure('invalid-proof')

    let current
    try {
        current = await generateArchiveProof(message)
    } catch {
        return failure('unavailable')
    }
    const headers = proof.headers === current.headers
    const body = proof.bodyFormat === current.bodyFormat && proof.body === current.body
    const attachments = proof.attachments.length === current.attachments.length
        && current.attachments.every(({ filename, size, sha256 }, index) => {
            const file = proof.attachments[index]
            return file.filename === filename && file.size === size && file.sha256 === sha256
        })
    // Also require the supplied manifest to match. An edited field with the
    // original bundle digest must never pass the overall check.
    const bundle = headers && body && attachments && proof.bundle === current.bundle
    const checks = { headers, body, attachments, bundle }
    const mismatches = Object.keys(checks).filter(key => !checks[key])
    return { valid: mismatches.length === 0, checks, mismatches }
}
