// Which sender address the reader may offer to copy.
//
// Only a single, plain mailbox qualifies. Anything carrying invisible
// direction or control characters is refused outright rather than cleaned
// up: the copy must be exactly what the user sees, and a bidi override can
// make "moc.knab@x" render as something else entirely.

// C0/C1 controls, soft hyphen, Arabic letter mark, Hangul fillers, Mongolian
// vowel separator, zero-width and direction marks, bidi embeddings, overrides
// and isolates, word joiners and invisible operators, the BOM and the
// interlinear annotation characters.
// eslint-disable-next-line no-misleading-character-class -- a set of separate invisible code points, not a sequence
const INVISIBLE_OR_CONTROL = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/u

const PLAIN_MAILBOX = /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/u

// RFC 5321 caps a forward path at 256 octets; nothing longer is a real address.
const MAX_ADDRESS_LENGTH = 254

export function hasInvisibleOrControl(value) {
    return INVISIBLE_OR_CONTROL.test(`${value ?? ''}`)
}

/**
 * The address to copy, unchanged (case and `+tag` kept), or `null` when the
 * value is missing, holds more than one address, or hides characters.
 */
export function copyableSenderAddress(value) {
    if (typeof value !== 'string') return null
    if (hasInvisibleOrControl(value)) return null
    const address = value.trim()
    if (!address || address.length > MAX_ADDRESS_LENGTH) return null
    return PLAIN_MAILBOX.test(address) ? address : null
}
