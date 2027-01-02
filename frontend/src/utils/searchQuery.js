import { foldSearchText } from './searchText.js'

const fields = ['from', 'to', 'subject', 'has', 'is', 'before', 'after', 'folder', 'larger', 'smaller', 'cc', 'text', 'in']
const units = { '': 1n, k: 1024n, m: 1024n ** 2n, g: 1024n ** 3n }
const maxBytes = 9223372036854775807n
const maxTokens = 64

function parseSize(value) {
    const match = /^([1-9]\d{0,18})([kmg]?)$/i.exec(value)
    if (!match) return null
    const bytes = BigInt(match[1]) * units[match[2].toLowerCase()]
    return bytes <= maxBytes ? bytes : null
}

function validate({ field, value }) {
    if (!foldSearchText(value).trim()) return 'missingValue'
    if (field === 'has' && value !== 'attachment') return 'invalidValue'
    if (field === 'is' && !['unread', 'read', 'starred'].includes(value)) return 'invalidValue'
    if (field === 'larger' || field === 'smaller') {
        if (parseSize(value) === null) return 'invalidSize'
    }
    if (field === 'before' || field === 'after') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))
            || new Date(value).toISOString().slice(0, 10) !== value) return 'invalidDate'
    }
}

// All ranges are half-open UTF-16 offsets, directly usable by selectionStart
// and setSelectionRange. A field prefix can only begin outside a quote.
function readToken(raw, start) {
    const negated = raw[start] === '-'
    const offset = start + Number(negated)
    const prefix = /^[a-z]+:/i.exec(raw.slice(offset))?.[0]
    const name = prefix?.slice(0, -1).toLowerCase()
    const field = fields.includes(name) ? name : null
    const valueStart = field ? offset + prefix.length : offset
    let end = valueStart
    let quoted = false
    let value = ''
    while (end < raw.length) {
        const char = raw[end]
        if (!quoted && /\s/.test(char)) break
        end++
        if (char === '"') quoted = !quoted
        else if (quoted && char === '\\' && ['"', '\\'].includes(raw[end])) value += raw[end++]
        else value += char
    }
    const source = raw.slice(start, end)
    if (['AND', 'OR', 'NOT'].includes(source)) return { kind: 'logic', value: source, start, end }
    if (field === 'is' || field === 'has') value = value.toLowerCase()
    const token = {
        kind: field ? 'operator' : 'text', field, value, negated,
        start, end, valueStart, valueEnd: end,
    }
    const error = quoted ? 'unclosedQuote' : validate(token)
    if (error) token.error = error
    return token
}

// NOT binds to one term, AND (including whitespace) binds more tightly than OR.
function groupTerms(tokens, diagnostics) {
    const groups = [[]]
    let pending = null
    let invert = false
    for (const token of tokens) {
        if (token.kind !== 'logic') {
            token.negated = token.negated !== invert
            groups.at(-1).push(token)
            invert = false
            pending = null
            continue
        }
        if (token.value === 'NOT') invert = !invert
        else {
            if (pending || !groups.at(-1).length) diagnostics.push({ code: 'missingTerm', start: token.start, end: token.end })
            if (token.value === 'OR') groups.push([])
        }
        pending = token
    }
    if (pending) diagnostics.push({ code: 'missingTerm', start: pending.start, end: pending.end })
    return groups
}

function matchTerm({ field, value, negated }) {
    const needle = foldSearchText(value)
    const contains = part => foldSearchText(part).includes(needle)
    const bytes = field === 'larger' || field === 'smaller' ? parseSize(value) : null
    const day = field === 'after' || field === 'before' ? Date.parse(value) : null
    return mail => {
        const row = mail.preview ?? mail
        const content = mail.content ?? row
        let match
        switch (field) {
            case 'from':
                match = [row.name, row.address, row.from, row.sender_name, row.sender_address].some(contains)
                break
            case 'to': match = contains(row.recipient_to ?? row.to); break
            case 'cc': match = contains(content.cc ?? row.cc_value); break
            case 'subject': match = contains(row.subject); break
            case 'folder':
            case 'in': match = foldSearchText(mail.mailbox ?? row.folder) === needle; break
            case 'has':
                match = Boolean(row.has_attachments || row.hasAttachments || content.attachments?.length
                    || /^multipart\/(mixed|related|report)/i.test(row.content_type))
                break
            case 'is':
                if (value === 'starred') match = Boolean(row.flagged ?? row.starred)
                else match = Boolean(row.is_unread ?? !row.seen) === (value === 'unread')
                break
            case 'larger':
            case 'smaller': {
                const size = row.size_bytes ?? row.size
                // Unknown size, including the cache's zero sentinel, fails even under NOT.
                if (!/^[1-9]\d{0,18}$/.test(size) || (typeof size === 'number' && !Number.isSafeInteger(size))) return false
                match = field === 'larger' ? BigInt(size) > bytes : BigInt(size) < bytes
                break
            }
            case 'before':
            case 'after': {
                const date = row.date_ms ?? Date.parse(row.date)
                if (!Number.isFinite(date)) return false
                match = field === 'before' ? date < day : date >= day
                break
            }
            default:
                match = [row.subject, row.name, row.address, row.from, row.recipient_to, row.to, content.cc,
                    row.sender_name, row.sender_address, row.cc_value, content.plain_body, content.body,
                    row.preview_snippet].some(contains)
        }
        return match !== negated
    }
}

function predicate(groups) {
    const checks = groups.map(group => group.map(matchTerm))
    return mail => checks.some(group => group.every(check => check(mail)))
}

function quote(value) {
    return '"' + value.replace(/["\\]/g, '\\$&') + '"'
}

function keyword({ field, value, negated }) {
    const name = field === 'folder' ? 'in' : field
    return (negated ? 'NOT ' : '') + (name ? name + ':' : '') + quote(value)
}

function localOnly({ field, value }) {
    return field === 'larger' || field === 'smaller' || (field === 'is' && value === 'starred')
}

// Extract only conjunctive criteria. Keep repeated fields and negation in
// v1 keywords, where the backend already understands AND, OR and NOT.
function setCriterion(payload, { field, value, negated }) {
    if (negated) return false
    if (['from', 'to', 'cc', 'subject'].includes(field) && !payload[field]) payload[field] = value
    else if (field === 'has') payload.hasAttachments = true
    else if (field === 'is' && payload.readStatus === 'all') payload.readStatus = value
    else if ((field === 'folder' || field === 'in') && !payload.mailboxes.length) {
        payload.scope = 'mailboxes'
        payload.mailboxes = [value]
    } else if (field === 'after' && !payload.dateStart) payload.dateStart = value
    else if (field === 'before' && !payload.dateEnd && value !== '0000-01-01') {
        // dateEnd is inclusive, before is exclusive.
        payload.dateEnd = new Date(Date.parse(value) - 86400000).toISOString().slice(0, 10)
    } else return false
    return true
}

function planRequest(groups, plain) {
    const payload = { scope: 'all', mailboxes: [], readStatus: 'all', hasAttachments: false }
    const local = groups.flat().filter(localOnly)
    // A local-only alternative cannot be dropped from an OR without losing hits.
    if (groups.length > 1 && local.length) return { payload, postFilter: predicate(groups) }
    const remaining = groups.map(group => group.filter(term =>
        !localOnly(term) && (groups.length > 1 || !setCriterion(payload, term))))
    // A '-' expands to an extra v1 token. Never trigger the backend's
    // over-limit fallback to literal text.
    const count = remaining.flat().reduce((n, term) => n + 1 + Number(term.negated), groups.length - 1)
    if (count > maxTokens) return { payload, postFilter: predicate(remaining.map(group => group.concat(local))) }
    const keywords = plain || remaining.map(group => group.map(keyword).join(' ')).join(' OR ')
    if (keywords) payload.keywords = keywords
    return { payload, postFilter: local.length ? predicate([local]) : null }
}

/**
 * matches tests a complete local message. Apply postFilter, when present,
 * to search-advanced results before counting/paging. A mixed local/remote OR
 * requires full local messages (previews alone may omit body text).
 * Invalid drafts have no executable payload and never match.
 */
export function parseSearchQuery(raw = '') {
    const tokens = []
    const diagnostics = []
    for (let i = 0; i < raw.length;) {
        if (/\s/.test(raw[i])) { i++; continue }
        if (tokens.length === maxTokens) {
            diagnostics.push({ code: 'tooManyTokens', start: i, end: raw.length })
            break
        }
        const token = readToken(raw, i)
        tokens.push(token)
        if (token.error) diagnostics.push({ code: token.error, start: i, end: token.end })
        i = token.end
    }
    // Legacy operator-free searches are one phrase, even with multiple words.
    const plain = !raw.includes('"') && tokens.every(t => t.kind === 'text' && !t.negated) ? raw.trim() : ''
    const groups = plain ? [[{ ...tokens[0], value: plain }]] : groupTerms(tokens, diagnostics)
    const draft = { raw, tokens, diagnostics }
    if (diagnostics.length) return { ...draft, payload: null, postFilter: null, positiveTerms: [], matches: () => false }
    const positiveTerms = groups.flat().filter(t => !t.negated && (!t.field || t.field === 'text')).map(t => t.value)
    return { ...draft, positiveTerms, matches: predicate(groups), ...planRequest(groups, plain) }
}

/** Local suggestions replace one token, even with a caret in its middle. */
export function getSearchSuggestions({ raw, tokens }, caret = raw.length, {
    contacts = [], folders = [], today = new Date().toISOString().slice(0, 10),
} = {}) {
    const token = tokens.find(t => t.start <= caret && caret <= t.end)
    const start = token?.start ?? caret
    const end = token?.end ?? caret
    const negative = raw[start] === '-' ? '-' : ''
    const prefix = raw.slice(start + negative.length, caret)
    const suggestions = []
    if (!prefix.includes(':')) {
        if (prefix.includes('"')) return []
        for (const field of fields) {
            if (!field.startsWith(prefix.toLowerCase())) continue
            const suffix = token?.field ? raw.slice(token.valueStart, end) : ''
            suggestions.push({ start, end, text: negative + field + ':' + suffix, complete: false })
        }
        return suggestions.slice(0, 8)
    }
    if (!token?.field) return []
    const { field, valueStart } = token
    const needle = foldSearchText(raw.slice(valueStart, caret).replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1'))
    let values
    switch (field) {
        case 'is': values = ['unread', 'starred', 'read']; break
        case 'has': values = ['attachment']; break
        case 'before':
        case 'after': values = [today]; break
        case 'larger':
        case 'smaller': values = ['1m', '5m', '10m', '100k', '1g']; break
        case 'folder':
        case 'in': values = folders; break
        case 'from':
        case 'to':
        case 'cc': values = contacts; break
        default: return []
    }
    const seen = new Set()
    for (const item of values) {
        const value = typeof item === 'string' ? item : item?.email ?? item?.address ?? item?.name
        if (!value || /[\r\n\0]/.test(value) || seen.has(value)) continue
        if (!foldSearchText(value).includes(needle) && !foldSearchText(item?.name).includes(needle)) continue
        seen.add(value)
        const text = raw.slice(start, valueStart) + (/[\s"\\]/.test(value) ? quote(value) : value)
        if (text !== raw.slice(start, end)) suggestions.push({ start, end, text, complete: true })
        if (suggestions.length === 8) break
    }
    return suggestions
}
