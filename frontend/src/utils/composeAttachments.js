import { stripJpegMetadata } from './jpegStrip.js'

// Pure helpers for the composer's attachment tray: size accounting against
// the common SMTP limit, human-readable sizes, drag detection and the
// Cmd/Ctrl+Enter send shortcut. Kept free of React so node:test can cover them.

// Most SMTP servers (Gmail, Outlook, iCloud) cap a message around 20–25 MiB,
// and the send queue accepts 32 MiB JSON where base64 expands files by ~4/3.
export const ATTACHMENT_LIMIT = 20 * 1024 * 1024

// Draft normalization keeps the local attachment id across compose surfaces
// but drops extra fields. The id is omitted from SMTP and draft MIME payloads.
const CLEANED_PREFIX = 'attachment-jpeg-clean-'

export function wasJpegCleaned(attachment) {
    return Boolean(attachment.base64 && attachment.id?.startsWith(CLEANED_PREFIX))
}

function decodeBase64(base64) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64)
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
}

function encodeBase64(bytes) {
    if (bytes.toBase64) return bytes.toBase64()
    // A multiple of three avoids padding anywhere except the final chunk.
    const chunkSize = 3 * 8192
    const chunks = []
    for (let i = 0; i < bytes.length; i += chunkSize) {
        chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize))))
    }
    return chunks.join('')
}

// Only for newly added, normalized files. Never silently fall back to sending
// the original when the user requested removal and framing couldn't be verified.
export function prepareComposeAttachments(files, stripMetadata = true) {
    const attachments = []
    const skipped = []
    for (const file of files) {
        // The system file manager supplies no MIME type. Check SOI (FF D8)
        // in base64 too, so even an extensionless JPEG is covered.
        const jpeg = /^\/9[g-j]/.test(file.base64) || /\.(?:jpe?g|jpe|jfif)$/i.test(file.name)
            || /^image\/(?:p?jpeg|jpg)(?:;|$)/i.test(file.mimeType)
        if (!stripMetadata || !jpeg || file.disposition === 'inline') {
            attachments.push(file)
            continue
        }
        try {
            const { bytes, stripped } = stripJpegMetadata(decodeBase64(file.base64), { rejectMalformed: true })
            attachments.push({
                ...file,
                id: stripped ? CLEANED_PREFIX + file.id : file.id,
                mimeType: 'image/jpeg',
                base64: stripped ? encodeBase64(bytes) : file.base64,
                size: bytes.length,
            })
        } catch {
            skipped.push(file.name)
        }
    }
    return { attachments, skipped }
}

// Decoded byte count of a draft attachment. Prefers the larger of the stated
// size and what the base64 payload actually decodes to.
export function attachmentSize(attachment) {
    if (!attachment) return 0
    const base64 = typeof attachment.base64 === 'string' ? attachment.base64 : ''
    const padding = base64.endsWith('==') ? 2 : Number(base64.endsWith('='))
    const decoded = base64 ? Math.floor(base64.length * 3 / 4) - padding : 0
    const stated = Number(attachment.size) > 0 ? Number(attachment.size) : 0
    return Math.max(stated, decoded, 0)
}

export function attachmentBytes(attachments = []) {
    if (!Array.isArray(attachments)) return 0
    return attachments.reduce((total, attachment) => total + attachmentSize(attachment), 0)
}

// Outcome of adding `incoming` bytes to `currentBytes`: whether it overflows
// the limit and how full the tray would be (0–1+).
export function checkAttachmentTotal(currentBytes, incomingBytes = 0, limit = ATTACHMENT_LIMIT) {
    const total = Math.max(0, Number(currentBytes) || 0) + Math.max(0, Number(incomingBytes) || 0)
    const ratio = limit > 0 ? total / limit : 0
    return {
        total,
        limit,
        ratio,
        remainingBytes: limit - total,
        exceeds: total > limit,
        nearLimit: total <= limit && ratio >= 0.8,
    }
}

// Tracks bytes of files that are still being read into a draft. Size checks
// must count them too, or two quick picks or drops that each fit on their own
// can together pass the limit. reserve() returns a release function, or null
// when the files would not fit.
export function createAttachmentReservations() {
    let pending = 0
    return {
        get pendingBytes() {
            return pending
        },
        reserve(currentBytes, incomingBytes, limit = ATTACHMENT_LIMIT) {
            const incoming = Math.max(0, Number(incomingBytes) || 0)
            const current = Math.max(0, Number(currentBytes) || 0)
            if (checkAttachmentTotal(current + pending, incoming, limit).exceeds) return null
            pending += incoming
            let released = false
            return () => {
                if (released) return
                released = true
                pending -= incoming
            }
        },
    }
}

const UNITS = ['B', 'KB', 'MB', 'GB']

// Binary units (1 KB = 1024 B), matching how mail clients report sizes.
export function formatAttachmentSize(bytes, locale = 'en') {
    const value = Math.max(0, Number(bytes) || 0)
    let unit = 0
    let scaled = value
    while (scaled >= 1024 && unit < UNITS.length - 1) {
        scaled /= 1024
        unit += 1
    }
    const digits = unit === 0 || scaled >= 100 ? 0 : 1
    let formatted
    try {
        formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(scaled)
    } catch {
        formatted = scaled.toFixed(digits)
    }
    return `${formatted} ${UNITS[unit]}`
}

// True when a drag carries files from the OS (not text or an in-app item).
export function dragHasFiles(dataTransfer) {
    const types = dataTransfer?.types
    if (!types) return false
    if (typeof types.includes === 'function') return types.includes('Files')
    if (typeof types.contains === 'function') return types.contains('Files')
    return Array.from(types).includes('Files')
}

// Cmd+Enter on macOS, Ctrl+Enter elsewhere; either is accepted so external
// keyboards and remote sessions behave. Ignores IME composition and repeats.
export function isComposeSendShortcut(event) {
    if (!event || event.key !== 'Enter') return false
    if (event.isComposing || event.repeat) return false
    if (event.altKey || event.shiftKey) return false
    return Boolean(event.metaKey || event.ctrlKey)
}
