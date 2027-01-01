import punycode from 'punycode/punycode.js'
import { getDomain } from 'tldts'

// Keep mailbox data in this call. URL only performs local IDNA conversion.
// The bundled suffix list includes private tenants (e.g. separate github.io sites).
const ACE_LABEL = /(?:^|\.)xn--/i
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

function domainInfo(value) {
    if (typeof value !== 'string' || value.length > 512 || HIDDEN.test(value)) return null
    const raw = value.trim().replace(/[。．｡]/g, '.').replace(/\.$/, '')
    if (!raw.includes('.') || !/^[\p{L}\p{M}\p{N}.-]+$/u.test(raw)) return null

    try {
        const ascii = new URL(`https://${raw}`).hostname
        if (ascii.length > 253 || !ascii.split('.').every(label => LABEL.test(label))) return null
        const registered = getDomain(ascii, { allowPrivateDomains: true })
        if (!registered) return null
        return {
            ascii,
            unicode: punycode.toUnicode(ascii),
            organization: punycode.toUnicode(registered),
            encoded: ACE_LABEL.test(raw),
        }
    } catch {
        return null
    }
}

// Accept one parsed mailbox or one "name <mailbox>" header. Never pick the
// first address from a list, even if the remaining entries are malformed.
function mailbox(value) {
    if (typeof value !== 'string' || value.length > 4096 || HIDDEN.test(value)) return null
    const text = value.trim()
    const angle = text.match(/^("[^"]*"\s*|[^<>,;]*)<([^<>]+)>$/)
    const address = (angle ? angle[2] : text).trim()
    const parts = address.match(/^([^\s@<>,;"]{1,64})@([^\s@<>,;"]+)$/u)
    if (!parts) return null
    const domain = domainInfo(parts[2])
    if (!domain) return null
    const local = parts[1].normalize('NFC')
    return { domain, address: `${local}@${domain.unicode}`, name: angle?.[1] || '' }
}

function claimedAddress(name, sender) {
    if (typeof name !== 'string') return null
    const text = name.slice(0, 4096).replace(/[\p{Cc}\p{Cf}]/gu, '')
    const addresses = text.matchAll(/[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]{1,64}@[\p{L}\p{M}\p{N}.。．｡-]{1,253}/gu)
    for (const [address] of addresses) {
        const claim = mailbox(address)
        if (claim && claim.address.toLowerCase() !== sender.address.toLowerCase()) return claim.address
    }
    return null
}

// Check individual labels, so a Cyrillic name under an ASCII suffix is fine.
// Han + kana and Han + Hangul are also ordinary combinations.
const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u,
    /\p{Script=Arabic}/u, /\p{Script=Hebrew}/u, /\p{Script=Devanagari}/u]

function mixedScript(label) {
    const letters = label.match(/\p{L}/gu) || []
    return SCRIPTS.some(script => script.test(label) && letters.some(letter => !script.test(letter)))
}

// A deliberately small visual skeleton for common mailbox impersonations.
// Compare the whole registered domain, never a prefix or substring.
const CONFUSABLES = new Map([
    ['0', 'o'], ['1', 'l'], ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'],
    ['с', 'c'], ['у', 'y'], ['х', 'x'], ['і', 'i'], ['ј', 'j'], ['ѕ', 's'],
    ['ӏ', 'l'], ['к', 'k'], ['м', 'm'], ['т', 't'], ['в', 'b'], ['ԁ', 'd'],
    ['α', 'a'], ['ο', 'o'], ['ρ', 'p'], ['ι', 'i'], ['ν', 'v'], ['χ', 'x'],
])

function skeleton(domain) {
    return Array.from(domain, char => CONFUSABLES.get(char) ?? char).join('').replaceAll('rn', 'm')
}

// One insertion, deletion or substitution, in linear time and by code point.
function oneEdit(first, second) {
    const a = Array.from(first)
    const b = Array.from(second)
    if (Math.abs(a.length - b.length) > 1) return false
    let start = 0
    while (start < a.length && a[start] === b[start]) start++
    // At the first difference, skip one character in the longer name or
    // one in both names for a substitution. The remaining suffixes must match.
    const tailA = a.length < b.length ? start : start + 1
    const tailB = b.length < a.length ? start : start + 1
    return a.slice(tailA).join('') === b.slice(tailB).join('')
}

function contactDomains(values) {
    const domains = new Set()
    if (Array.isArray(values) || values instanceof Set) {
        for (const value of values) {
            const domain = typeof value === 'string' && value.includes('@')
                ? mailbox(value)?.domain : domainInfo(value)
            if (domain) domains.add(domain.organization)
        }
    }
    return domains
}

function lookalike(domain, contacts) {
    if (!contacts.size || contacts.has(domain)) return null
    const shape = skeleton(domain)
    let visual
    let edit
    // Prefer a visual match. Break ties consistently regardless of contact order.
    for (const known of contacts) {
        if (shape === skeleton(known)) {
            if (!visual || known < visual) visual = known
        } else if (!visual && (!edit || known < edit) && oneEdit(domain, known)) {
            edit = known
        }
    }
    return visual || edit
}

/**
 * Analyze { fromName, fromEmail, replyTo, returnPath, knownDomains } locally.
 * Also accepts the reader's parsed mail fields. knownDomains is an array or
 * Set of domains or contact addresses. Detail values are plain evidence for
 * the UI, never translation keys or markup. No signal authenticates a sender.
 */
export function analyzeSenderTrust(input) {
    const data = input ?? {}
    const from = mailbox(data.fromEmail ?? data.from_address ?? data.from)
    const replyTo = mailbox(data.replyTo ?? data.replyToEmail ?? data.reply_to)
    const returnPath = mailbox(data.returnPath ?? data.return_path)
    const contacts = contactDomains(data.knownDomains ?? data.knownContactDomains)
    const signals = []
    function add(code, severity, detail) {
        signals.push({ code, severity, detail })
    }

    if (from) {
        const name = data.fromName ?? data.fromDisplayName ?? data.from_name
        const claim = claimedAddress(name, from) || claimedAddress(from.name, from)
        if (claim) add('display_name_spoof', 'high', { displayName: claim, from: from.address })
        if (replyTo && from.domain.organization !== replyTo.domain.organization) {
            add('reply_to_mismatch', 'caution', { from: from.address, replyTo: replyTo.address })
        }
    }

    // A separate bounce processor is common. Check Return-Path for lookalikes
    // just like From and Reply-To, without treating routing alone as a warning.
    const seen = new Set()
    const seenEncoded = new Set()
    for (const [field, entry] of Object.entries({ from, replyTo, returnPath })) {
        if (!entry) continue
        const { ascii, unicode, organization, encoded } = entry.domain
        const detail = { [field]: unicode }
        if (ascii !== unicode) detail.punycode = ascii
        if (encoded && !seenEncoded.has(ascii)) {
            seenEncoded.add(ascii)
            add('punycode_domain', 'caution', detail)
        }
        if (seen.has(ascii)) continue
        seen.add(ascii)
        if (unicode.split('.').some(mixedScript)) add('mixed_script', 'high', detail)
        const contact = lookalike(organization, contacts)
        if (contact) add('lookalike_domain', 'high', { ...detail, contact })
    }

    const riskLevel = signals.some(signal => signal.severity === 'high') ? 'high'
        : signals.length ? 'caution' : 'none'
    return { riskLevel, signals }
}
