/**
 * Pure, deterministic, 100% local RFC 5322 / RFC 8601 email header and delivery
 * forensics analyzer for guvercin. Zero network requests; operates solely on raw
 * header text already present on the device.
 */

export const DELAYED_HOP_THRESHOLD_MS = 60_000

const FIELD_NAME_RE = /^[!-9;-~]+$/
const HIDDEN_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu
const BIDI_OVERRIDE_RE = /[\u202a-\u202e\u2066-\u2069]/
const PRIVATE_HEADER_NAMES = new Set(['bcc', 'resent-bcc'])
const RECEIVED_STOP_WORDS = [' by ', ' with ', ' via ', ' id ', ' for ']

const TLS_PROTOCOLS = new Set([
    'ESMTPS',
    'ESMTPSA',
    'SMTPS',
    'SMTPSA',
    'LMTPS',
    'LMTPSA',
    'UTF8SMTPS',
    'UTF8SMTPSA',
    'HTTPS',
    'IMAPS',
    'IMAP4S',
])

const SMTP_LIKE_PROTOCOLS = new Set([
    'SMTP',
    'ESMTP',
    'ESMTPA',
    'SMTPA',
    'UTF8SMTP',
    'UTF8SMTPA',
    'LMTP',
    'LMTPA',
])

const TLS_NEGATION_RE = /\b(?:no|without|non[- ]?)\s*tls\b/i
const TLS_COMMENT_RE = /\b(?:using\s+tls|version\s*=\s*tls|tlsv1(?:\.[0-3])?|tls1_[0-3]|tls\s+1\.[0-3]|starttls)\b/i
const TLS_VERSION_RE = /\b(TLSv1(?:\.[0-3])?|TLS1_[0-3]|TLS\s*1\.[0-3])\b/i

const OBSOLETE_TZ_OFFSETS = {
    UT: '+0000',
    GMT: '+0000',
    UTC: '+0000',
    EST: '-0500',
    EDT: '-0400',
    CST: '-0600',
    CDT: '-0500',
    MST: '-0700',
    MDT: '-0600',
    PST: '-0800',
    PDT: '-0700',
}

// Common multi-label public suffixes for relaxed organizational-domain alignment
// without requiring external network lookups.
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
    'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'nhs.uk', 'org.uk', 'plc.uk', 'sch.uk',
    'com.tr', 'edu.tr', 'gen.tr', 'gov.tr', 'k12.tr', 'net.tr', 'org.tr', 'web.tr',
    'asn.au', 'com.au', 'edu.au', 'gov.au', 'id.au', 'net.au', 'org.au',
    'ac.jp', 'co.jp', 'ed.jp', 'go.jp', 'ne.jp', 'or.jp',
    'com.br', 'edu.br', 'gov.br', 'net.br', 'org.br',
    'com.cn', 'edu.cn', 'gov.cn', 'net.cn', 'org.cn',
    'co.nz', 'govt.nz', 'net.nz', 'org.nz',
    'co.in', 'firm.in', 'gen.in', 'ind.in', 'net.in', 'org.in',
    'co.za', 'gov.za', 'net.za', 'org.za',
    'co.kr', 'ne.kr', 'or.kr',
    'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg',
    'com.mx', 'edu.mx', 'gob.mx', 'net.mx', 'org.mx',
    'com.ar', 'edu.ar', 'gob.ar', 'net.ar', 'org.ar',
    'com.tw', 'edu.tw', 'gov.tw', 'net.tw', 'org.tw',
    'com.hk', 'edu.hk', 'gov.hk', 'net.hk', 'org.hk',
    'co.il', 'gov.il', 'muni.il', 'net.il', 'org.il',
    'com.ua', 'net.ua', 'org.ua',
    'com.pl', 'net.pl', 'org.pl',
    'com.es', 'nom.es', 'org.es',
    'com.my', 'edu.my', 'gov.my', 'net.my', 'org.my',
    'com.ph', 'net.ph', 'org.ph',
    'com.vn', 'net.vn', 'org.vn',
    'com.ng', 'net.ng', 'org.ng',
    'com.pk', 'net.pk', 'org.pk',
    'com.sa', 'net.sa', 'org.sa',
    'com.eg', 'net.eg', 'org.eg',
    'github.io', 'gitlab.io', 'pages.dev', 'vercel.app', 'netlify.app', 'appspot.com',
])

function sanitizeText(value) {
    if (typeof value !== 'string') return ''
    return value.replace(HIDDEN_CHARS_RE, '').trim()
}

/**
 * Strip RFC 5322 parenthesized comments (supporting nested parentheses and
 * escaped characters) while keeping quoted strings intact.
 */
function stripRfcComments(input) {
    let out = ''
    let depth = 0
    let inQuotes = false
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i]
        if (ch === '\\' && (inQuotes || depth > 0) && i + 1 < input.length) {
            if (depth === 0) out += ch + input[i + 1]
            i += 1
            continue
        }
        if (depth === 0 && ch === '"') {
            inQuotes = !inQuotes
            out += ch
            continue
        }
        if (!inQuotes) {
            if (ch === '(') {
                if (depth === 0) out += ' '
                depth += 1
                continue
            }
            if (ch === ')' && depth > 0) {
                depth -= 1
                continue
            }
        }
        if (depth === 0) out += ch
    }
    return out
}

/**
 * Split a string by `delimiter` while ignoring delimiters inside RFC 5322
 * comments `(...)` and double-quoted strings `"..."`.
 */
function splitOutsideCommentsAndQuotes(input, delimiter = ';') {
    const parts = []
    let current = ''
    let depth = 0
    let inQuotes = false
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i]
        if (ch === '\\' && (inQuotes || depth > 0) && i + 1 < input.length) {
            current += ch + input[i + 1]
            i += 1
            continue
        }
        if (depth === 0 && ch === '"') {
            inQuotes = !inQuotes
            current += ch
            continue
        }
        if (!inQuotes) {
            if (ch === '(') {
                depth += 1
                current += ch
                continue
            }
            if (ch === ')' && depth > 0) {
                depth -= 1
                current += ch
                continue
            }
            if (depth === 0 && ch === delimiter) {
                parts.push(current)
                current = ''
                continue
            }
        }
        current += ch
    }
    parts.push(current)
    return parts
}

/**
 * Unfolds multiline RFC 5322 headers into an ordered list of `{ name, value }`
 * pairs, preserving duplicate headers (such as multiple `Received` lines).
 * Stops at the first blank line separating headers from body content.
 *
 * @param {string} rawHeadersText
 * @returns {Array<{ name: string, value: string }>}
 */
export function parseRawHeaders(rawHeadersText) {
    if (typeof rawHeadersText !== 'string' || !rawHeadersText.trim()) return []

    const normalized = rawHeadersText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const lines = normalized.split('\n')
    const entries = []

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]

        if (line.trim() === '') {
            if (entries.length === 0) continue
            break
        }

        // Skip leading mbox "From " envelope separator if present before headers.
        if (entries.length === 0 && /^From\s+\S+/.test(line) && !line.slice(0, line.indexOf(' ')).includes(':')) {
            continue
        }

        // RFC 5322 §2.2.3 header unfolding: leading space or horizontal tab continues previous header.
        if (line[0] === ' ' || line[0] === '\t') {
            if (entries.length > 0) {
                const continuation = line.trim()
                if (continuation) {
                    entries[entries.length - 1].parts.push(continuation)
                }
            }
            continue
        }

        const colonIndex = line.indexOf(':')
        if (colonIndex <= 0) continue

        const name = line.slice(0, colonIndex).trim()
        if (!FIELD_NAME_RE.test(name)) continue

        const value = line.slice(colonIndex + 1).trim()
        entries.push({ name, parts: value ? [value] : [] })
    }

    const headers = []
    for (const entry of entries) {
        if (PRIVATE_HEADER_NAMES.has(entry.name.toLowerCase())) continue
        headers.push({ name: entry.name, value: entry.parts.join(' ') })
    }
    return headers
}

function resolveHeaders(input) {
    if (Array.isArray(input)) {
        return input.filter(
            (item) => item && typeof item.name === 'string' && typeof item.value === 'string',
        )
    }
    return parseRawHeaders(input)
}

/**
 * Parse an RFC 5322 date-time string into `{ iso, ms }`.
 */
function parseRfcDate(rawDate) {
    if (typeof rawDate !== 'string') return null
    let cleaned = stripRfcComments(rawDate).replace(/\s+/g, ' ').trim()
    if (!cleaned) return null

    // Replace obsolete RFC 5322 timezone names when no numeric offset is present.
    if (!/[+-]\d{4}\b/.test(cleaned)) {
        cleaned = cleaned.replace(
            /\b(UT|GMT|UTC|EST|EDT|CST|CDT|MST|MDT|PST|PDT)\b$/i,
            (_, tz) => OBSOLETE_TZ_OFFSETS[tz.toUpperCase()] ?? tz,
        )
    }

    // Handle occasional timezone offset formatted with a colon (+03:00 -> +0300) or missing leading zero.
    cleaned = cleaned.replace(/([+-]\d{2}):(\d{2})\b/, '$1$2')

    const ms = Date.parse(cleaned)
    if (!Number.isFinite(ms)) return null
    return { iso: new Date(ms).toISOString(), ms }
}

function trimCharsEnd(str, chars) {
    let end = str.length
    while (end > 0 && chars.includes(str[end - 1])) end -= 1
    return str.slice(0, end)
}

function trimCharsBoth(str, chars) {
    let start = 0
    let end = str.length
    while (start < end && chars.includes(str[start])) start += 1
    while (end > start && chars.includes(str[end - 1])) end -= 1
    return str.slice(start, end)
}

function cleanHostToken(raw) {
    if (!raw) return null
    const cleaned = trimCharsEnd(sanitizeText(raw), ';,')
    if (!cleaned) return null
    return cleaned
}

function extractFromIp(receivedBody) {
    // Collapse whitespace so stop-word scanning is strictly linear O(n).
    const collapsed = receivedBody.replace(/\s+/g, ' ').trim()
    const lower = collapsed.toLowerCase()
    let fromStart = -1
    if (lower.startsWith('from ')) {
        fromStart = 5
    } else {
        const idx = lower.indexOf(' from ')
        if (idx !== -1) fromStart = idx + 6
    }
    if (fromStart === -1) return null

    let segmentEnd = collapsed.length
    for (const stop of RECEIVED_STOP_WORDS) {
        const pos = lower.indexOf(stop, fromStart)
        if (pos !== -1 && pos < segmentEnd) segmentEnd = pos
    }
    const segment = collapsed.slice(fromStart, segmentEnd)
    const bracketMatch = segment.match(/\[((?:IPv6:)?[0-9a-fA-F:.]+)\]/)
    if (!bracketMatch) return null
    return bracketMatch[1].replace(/^IPv6:/i, '')
}

function parseSingleReceived(rawValue) {
    const parts = splitOutsideCommentsAndQuotes(rawValue, ';')
    let body = rawValue
    let rawTimestamp = null
    let parsedDate = null

    if (parts.length > 1) {
        const candidateDate = parts[parts.length - 1].trim()
        const dateResult = parseRfcDate(candidateDate)
        if (dateResult) {
            parsedDate = dateResult
            rawTimestamp = candidateDate
            body = parts.slice(0, -1).join(';').trim()
        }
    }

    const strippedBody = stripRfcComments(body).replace(/\s+/g, ' ').trim()

    const fromMatch = strippedBody.match(/(?:^|\s)from\s+([^\s;()]+)/i)
    const byMatch = strippedBody.match(/(?:^|\s)by\s+([^\s;()]+)/i)
    const msSmtpMatch = strippedBody.match(/(?:^|\s)with\s+Microsoft\s+SMTP\s+Server\b/i)
    const withMatch = strippedBody.match(/(?:^|\s)with\s+([A-Za-z0-9._-]+)/i)

    const fromHost = cleanHostToken(fromMatch?.[1] ?? null)
    const byHost = cleanHostToken(byMatch?.[1] ?? null)
    const protocol = msSmtpMatch
        ? 'SMTP'
        : (withMatch ? sanitizeText(withMatch[1]).toUpperCase() : null)
    const fromIp = extractFromIp(body)

    const hasTlsProtocol = Boolean(protocol && TLS_PROTOCOLS.has(protocol))
    const hasTlsComment = !TLS_NEGATION_RE.test(body) && TLS_COMMENT_RE.test(body)
    const tlsEncrypted = hasTlsProtocol || hasTlsComment

    const tlsVersionMatch = body.match(TLS_VERSION_RE)
    const tlsVersion = tlsEncrypted && tlsVersionMatch
        ? tlsVersionMatch[1].replace('_', '.').replace(/\s+/g, '')
        : null

    return {
        fromHost,
        fromIp,
        byHost,
        protocol,
        tlsEncrypted,
        tlsVersion,
        timestamp: parsedDate?.iso ?? null,
        timestampMs: parsedDate?.ms ?? null,
        rawTimestamp: rawTimestamp ? sanitizeText(rawTimestamp) : null,
        raw: sanitizeText(rawValue),
    }
}

/**
 * Parses `Received` headers in chronological delivery order (oldest hop first ->
 * final recipient), extracting hosts, protocol, TLS state, timestamp, and
 * per-hop delay (clamped >= 0 with a `clockSkew` flag when negative).
 *
 * @param {string | Array<{ name: string, value: string }>} rawHeadersText
 * @returns {Array<{
 *   index: number,
 *   fromHost: string | null,
 *   fromIp: string | null,
 *   byHost: string | null,
 *   protocol: string | null,
 *   tlsEncrypted: boolean,
 *   tlsVersion: string | null,
 *   timestamp: string | null,
 *   timestampMs: number | null,
 *   rawTimestamp: string | null,
 *   hopDelayMs: number | null,
 *   rawDelayMs: number | null,
 *   clockSkew: boolean,
 *   raw: string,
 * }>}
 */
export function parseReceivedHops(rawHeadersText) {
    const headers = resolveHeaders(rawHeadersText)
    const receivedHeaders = headers
        .filter((header) => header.name.toLowerCase() === 'received')
        .reverse()

    let prevTimestampMs = null
    return receivedHeaders.map((header, idx) => {
        const parsed = parseSingleReceived(header.value)
        let hopDelayMs = null
        let rawDelayMs = null
        let clockSkew = false

        if (parsed.timestampMs !== null) {
            if (prevTimestampMs === null) {
                hopDelayMs = 0
                rawDelayMs = 0
            } else {
                const delta = parsed.timestampMs - prevTimestampMs
                rawDelayMs = delta
                if (delta < 0) {
                    hopDelayMs = 0
                    clockSkew = true
                } else {
                    hopDelayMs = delta
                }
            }
            prevTimestampMs = parsed.timestampMs
        }

        return {
            index: idx + 1,
            ...parsed,
            hopDelayMs,
            rawDelayMs,
            clockSkew,
        }
    })
}

function normalizeVerdict(raw) {
    if (typeof raw !== 'string') return 'none'
    const token = raw.trim().toLowerCase()
    switch (token) {
    case 'pass':
        return 'pass'
    case 'fail':
    case 'hardfail':
    case 'policy':
        return 'fail'
    case 'softfail':
        return 'softfail'
    case 'neutral':
    case 'temperror':
    case 'permerror':
        return 'neutral'
    case 'none':
    default:
        return 'none'
    }
}

const VERDICT_SEVERITY = {
    fail: 4,
    softfail: 3,
    neutral: 2,
    pass: 1,
    none: 0,
}

function extractDomainFromValue(raw) {
    if (typeof raw !== 'string') return null
    const cleaned = sanitizeText(stripRfcComments(raw))
    if (!cleaned || cleaned === '<>') return null

    // Prefer address inside angle brackets `<user@domain>` when present.
    let candidate = null
    const lt = cleaned.indexOf('<')
    if (lt !== -1) {
        const gt = cleaned.indexOf('>', lt + 1)
        if (gt > lt + 1) {
            const inner = cleaned.slice(lt + 1, gt)
            const at = inner.indexOf('@')
            if (at > 0 && !/[\s<>]/.test(inner)) {
                candidate = inner.slice(at + 1)
            }
        }
    }

    if (!candidate) {
        const at = cleaned.indexOf('@')
        if (at > 0) {
            // Linear scan backward/forward around '@' to avoid polynomial regex backtracking.
            const stopChars = ' \t\r\n@<>,;"\''
            if (!stopChars.includes(cleaned[at - 1])) {
                let domEnd = at + 1
                while (domEnd < cleaned.length && !stopChars.includes(cleaned[domEnd])) {
                    domEnd += 1
                }
                if (domEnd > at + 1) {
                    candidate = cleaned.slice(at + 1, domEnd)
                }
            }
        } else {
            const unquoted = trimCharsBoth(cleaned, '"\'')
            if (unquoted.includes('.') && !/\s/.test(unquoted)) {
                candidate = unquoted.replace(/^@+/, '')
            }
        }
    }

    if (!candidate) return null
    let domain = candidate.replace(/^["'@]+/, '')
    domain = trimCharsEnd(domain, '>;,"\'')
    if (domain.endsWith('.')) domain = domain.slice(0, -1)
    domain = domain.toLowerCase()
    if (!domain || !domain.includes('.') || /[^a-z0-9.-]/.test(domain)) return null
    return domain
}

function hasSenderHomographOrBidi(raw) {
    if (typeof raw !== 'string' || !raw) return false
    if (BIDI_OVERRIDE_RE.test(raw)) return true
    const stripped = stripRfcComments(raw)
    const at = stripped.indexOf('@')
    if (at === -1) return false
    let domEnd = at + 1
    while (domEnd < stripped.length && !' \t\r\n<>,;"\''.includes(stripped[domEnd])) {
        domEnd += 1
    }
    const domainPart = stripped.slice(at + 1, domEnd)
    return /[^\x00-\x7f]/.test(domainPart)
}

/**
 * Compute the organizational (registrable) domain for relaxed alignment checks.
 */
export function getOrganizationalDomain(domain) {
    const normalized = extractDomainFromValue(domain)
    if (!normalized) return null
    const labels = normalized.split('.').filter(Boolean)
    if (labels.length <= 2) return labels.join('.')
    const lastTwo = labels.slice(-2).join('.')
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
        return labels.slice(-3).join('.')
    }
    return lastTwo
}

function domainsAligned(domainA, domainB) {
    const orgA = getOrganizationalDomain(domainA)
    const orgB = getOrganizationalDomain(domainB)
    if (!orgA || !orgB) return true
    return orgA === orgB
}

function parseAuthResultsHeader(value, isArc = false) {
    const clauses = splitOutsideCommentsAndQuotes(value, ';')
        .map((clause) => stripRfcComments(clause).replace(/\s+/g, ' ').trim())
        .filter(Boolean)

    let instance = null
    let startIndex = 0

    if (isArc && clauses.length > 0) {
        const instanceMatch = clauses[0].match(/^i\s*=\s*(\d+)$/i)
        if (instanceMatch) {
            instance = Number.parseInt(instanceMatch[1], 10)
            startIndex = 1
        }
    }

    let authservId = null
    if (startIndex < clauses.length && !/=/.test(clauses[startIndex])) {
        authservId = sanitizeText(clauses[startIndex].split(/\s+/)[0]) || null
        startIndex += 1
    }

    const entries = []
    for (let i = startIndex; i < clauses.length; i += 1) {
        const clause = clauses[i]
        const methodMatch = clause.match(/^(spf|dkim|dmarc|arc)(?:\/\d+)?\s*=\s*([A-Za-z0-9_-]+)/i)
        if (!methodMatch) continue

        const method = methodMatch[1].toLowerCase()
        const rawVerdict = methodMatch[2].toLowerCase()
        const verdict = normalizeVerdict(rawVerdict)
        const rest = clause.slice(methodMatch[0].length)

        let signingDomain = null
        const headerDMatch = rest.match(/\b(?:header\.d|d)\s*=\s*([^\s;]+)/i)
        const headerIMatch = rest.match(/\bheader\.i\s*=\s*([^\s;]+)/i)
        const smtpMailFromMatch = rest.match(/\bsmtp\.mailfrom\s*=\s*([^\s;]+)/i)
        const headerFromMatch = rest.match(/\bheader\.from\s*=\s*([^\s;]+)/i)

        if (headerDMatch) {
            signingDomain = extractDomainFromValue(headerDMatch[1])
        } else if (headerIMatch) {
            signingDomain = extractDomainFromValue(headerIMatch[1])
        }

        entries.push({
            method,
            verdict,
            rawVerdict,
            signingDomain,
            mailFromDomain: smtpMailFromMatch ? extractDomainFromValue(smtpMailFromMatch[1]) : null,
            headerFromDomain: headerFromMatch ? extractDomainFromValue(headerFromMatch[1]) : null,
        })
    }

    return { instance, authservId, entries }
}

function selectMethodVerdict(entries, method) {
    const matches = entries.filter((entry) => entry.method === method)
    if (matches.length === 0) return 'none'
    // Multiple DKIM signatures: any passing signature satisfies DKIM verification.
    if (method === 'dkim' && matches.some((entry) => entry.verdict === 'pass')) {
        return 'pass'
    }
    let best = matches[0].verdict
    for (let i = 1; i < matches.length; i += 1) {
        if (VERDICT_SEVERITY[matches[i].verdict] > VERDICT_SEVERITY[best]) {
            best = matches[i].verdict
        }
    }
    return best
}

function parseDkimSignatureDomains(headers) {
    const domains = []
    for (const header of headers) {
        if (header.name.toLowerCase() !== 'dkim-signature') continue
        const match = header.value.match(/(?:^|[;\s])d\s*=\s*([^\s;]+)/i)
        const domain = match ? extractDomainFromValue(match[1]) : null
        if (domain && !domains.includes(domain)) domains.push(domain)
    }
    return domains
}

function parseArcSealVerdict(headers) {
    const seals = []
    for (const header of headers) {
        if (header.name.toLowerCase() !== 'arc-seal') continue
        const iMatch = header.value.match(/(?:^|[;\s])i\s*=\s*(\d+)/i)
        const cvMatch = header.value.match(/(?:^|[;\s])cv\s*=\s*([A-Za-z0-9_-]+)/i)
        if (cvMatch) {
            seals.push({
                instance: iMatch ? Number.parseInt(iMatch[1], 10) : 0,
                cv: normalizeVerdict(cvMatch[1]),
            })
        }
    }
    if (seals.length === 0) return null
    seals.sort((a, b) => b.instance - a.instance)
    return seals[0].cv
}

/**
 * Analyzes `Authentication-Results`, `ARC-Authentication-Results`, `DKIM-Signature`,
 * `ARC-Seal`, and sender identity headers (`From`, `Return-Path`, `Reply-To`)
 * for SPF, DKIM, DMARC, and ARC verdicts, signing domains (`d=`), and alignment
 * mismatch flags.
 *
 * @param {string | Array<{ name: string, value: string }>} rawHeadersText
 */
export function analyzeAuthChain(rawHeadersText) {
    const headers = resolveHeaders(rawHeadersText)

    const authResultHeaders = headers
        .filter((h) => h.name.toLowerCase() === 'authentication-results')
        .map((h) => parseAuthResultsHeader(h.value, false))

    const arcResultHeaders = headers
        .filter((h) => h.name.toLowerCase() === 'arc-authentication-results')
        .map((h) => parseAuthResultsHeader(h.value, true))
        .sort((a, b) => (b.instance ?? 0) - (a.instance ?? 0))

    // Primary Authentication-Results header is the topmost one written by the final MTA.
    const primaryEntries = authResultHeaders.flatMap((h) => h.entries)
    const primaryAuthservId = authResultHeaders[0]?.authservId ?? arcResultHeaders[0]?.authservId ?? null

    let spf = selectMethodVerdict(primaryEntries, 'spf')
    let dkim = selectMethodVerdict(primaryEntries, 'dkim')
    let dmarc = selectMethodVerdict(primaryEntries, 'dmarc')
    let arc = selectMethodVerdict(primaryEntries, 'arc')

    // Fallback to ARC-Authentication-Results if primary Authentication-Results lacks a verdict.
    const arcEntries = arcResultHeaders.flatMap((h) => h.entries)
    if (spf === 'none' && arcEntries.length > 0) spf = selectMethodVerdict(arcEntries, 'spf')
    if (dkim === 'none' && arcEntries.length > 0) dkim = selectMethodVerdict(arcEntries, 'dkim')
    if (dmarc === 'none' && arcEntries.length > 0) dmarc = selectMethodVerdict(arcEntries, 'dmarc')
    if (arc === 'none') {
        const arcFromArcHeader = selectMethodVerdict(arcEntries, 'arc')
        if (arcFromArcHeader !== 'none') {
            arc = arcFromArcHeader
        } else {
            const sealVerdict = parseArcSealVerdict(headers)
            if (sealVerdict) arc = sealVerdict
        }
    }

    // Collect signing domains (d=), prioritizing passing DKIM results in Authentication-Results.
    const signingDomains = []
    const addSigningDomain = (domain) => {
        if (domain && !signingDomains.includes(domain)) signingDomains.push(domain)
    }

    const dkimAuthEntries = [...primaryEntries, ...arcEntries].filter((e) => e.method === 'dkim')
    for (const entry of dkimAuthEntries) {
        if (entry.verdict === 'pass') addSigningDomain(entry.signingDomain)
    }
    for (const entry of dkimAuthEntries) {
        addSigningDomain(entry.signingDomain)
    }
    for (const domain of parseDkimSignatureDomains(headers)) {
        addSigningDomain(domain)
    }

    const signingDomain = signingDomains[0] ?? null

    const firstHeaderValue = (targetName) =>
        headers.find((h) => h.name.toLowerCase() === targetName)?.value ?? null

    const fromDomain = extractDomainFromValue(firstHeaderValue('from'))
    const returnPathDomain = extractDomainFromValue(firstHeaderValue('return-path'))
    const replyToDomain = extractDomainFromValue(firstHeaderValue('reply-to'))

    const returnPathMismatch = Boolean(
        fromDomain && returnPathDomain && !domainsAligned(fromDomain, returnPathDomain),
    )
    const replyToMismatch = Boolean(
        fromDomain && replyToDomain && !domainsAligned(fromDomain, replyToDomain),
    )
    const dkimFromMismatch = Boolean(
        fromDomain && signingDomain && !domainsAligned(fromDomain, signingDomain),
    )

    const arcResults = arcResultHeaders.map((arcHeader) => {
        const arcDkimDomain = arcHeader.entries.find((e) => e.method === 'dkim' && e.signingDomain)?.signingDomain ?? null
        return {
            instance: arcHeader.instance,
            authservId: arcHeader.authservId,
            spf: selectMethodVerdict(arcHeader.entries, 'spf'),
            dkim: selectMethodVerdict(arcHeader.entries, 'dkim'),
            dmarc: selectMethodVerdict(arcHeader.entries, 'dmarc'),
            arc: selectMethodVerdict(arcHeader.entries, 'arc'),
            signingDomain: arcDkimDomain,
        }
    })

    return {
        spf,
        dkim,
        dmarc,
        arc,
        signingDomain,
        signingDomains,
        authservId: primaryAuthservId,
        arcResults,
        domains: {
            from: fromDomain,
            returnPath: returnPathDomain,
            replyTo: replyToDomain,
            dkim: signingDomain,
        },
        alignment: {
            returnPathMismatch,
            replyToMismatch,
            dkimFromMismatch,
        },
    }
}

/**
 * Formats a duration in milliseconds as a concise, deterministic human-readable
 * label (e.g. `0 ms`, `420 ms`, `2.5 s`, `1m 15s`, `2h 4m`).
 *
 * @param {number | null | undefined} ms
 * @returns {string}
 */
export function formatDurationMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
    if (ms < 1000) return `${Math.round(ms)} ms`
    if (ms < 60_000) {
        const seconds = ms / 1000
        return Number.isInteger(seconds) ? `${seconds} s` : `${seconds.toFixed(1)} s`
    }
    const totalSeconds = Math.round(ms / 1000)
    if (totalSeconds < 3600) {
        const minutes = Math.floor(totalSeconds / 60)
        const seconds = totalSeconds % 60
        return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
    }
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
}

/**
 * Builds a complete local email header & delivery forensics report combining
 * parsed hops, delivery latency, TLS encryption coverage, authentication chain
 * verdicts, domain alignment checks, and human-readable anomaly warnings.
 *
 * @param {string} rawHeadersText
 */
export function buildForensicsReport(rawHeadersText) {
    const headers = parseRawHeaders(rawHeadersText)
    const hops = parseReceivedHops(headers)
    const authVerdicts = analyzeAuthChain(headers)

    const totalDeliveryMs = hops.reduce((sum, hop) => sum + (hop.hopDelayMs ?? 0), 0)
    const unencryptedHopCount = hops.filter((hop) => !hop.tlsEncrypted).length
    const delayedHops = hops.filter((hop) => (hop.hopDelayMs ?? 0) > DELAYED_HOP_THRESHOLD_MS)
    const clockSkewHops = hops.filter((hop) => hop.clockSkew)

    const anomalyDetails = []
    const addAnomaly = (code, severity, message, extra = {}) => {
        anomalyDetails.push({ code, severity, message, ...extra })
    }

    if (unencryptedHopCount > 0) {
        const hasSmtpUnencrypted = hops.some(
            (hop) => !hop.tlsEncrypted && (!hop.protocol || SMTP_LIKE_PROTOCOLS.has(hop.protocol)),
        )
        addAnomaly(
            'unencrypted_hop',
            'warning',
            hasSmtpUnencrypted ? 'Unencrypted SMTP hop detected' : 'Unencrypted delivery hop detected',
            { count: unencryptedHopCount },
        )
    }

    if (delayedHops.length > 0) {
        addAnomaly('delayed_hop', 'warning', 'Delayed hop (>60s)', {
            count: delayedHops.length,
            hopIndices: delayedHops.map((hop) => hop.index),
        })
    }

    if (clockSkewHops.length > 0) {
        addAnomaly('clock_skew', 'warning', 'Clock skew detected between mail servers', {
            count: clockSkewHops.length,
            hopIndices: clockSkewHops.map((hop) => hop.index),
        })
    }

    if (authVerdicts.alignment.replyToMismatch) {
        addAnomaly('reply_to_mismatch', 'warning', 'Reply-To domain differs from From domain', {
            from: authVerdicts.domains.from,
            replyTo: authVerdicts.domains.replyTo,
        })
    }

    if (authVerdicts.alignment.returnPathMismatch) {
        addAnomaly('return_path_mismatch', 'warning', 'Return-Path domain differs from From domain', {
            from: authVerdicts.domains.from,
            returnPath: authVerdicts.domains.returnPath,
        })
    }

    if (authVerdicts.alignment.dkimFromMismatch) {
        addAnomaly('dkim_domain_mismatch', 'warning', 'DKIM signing domain differs from From domain', {
            from: authVerdicts.domains.from,
            signingDomain: authVerdicts.signingDomain,
        })
    }

    if (authVerdicts.spf === 'fail') {
        addAnomaly('spf_fail', 'danger', 'SPF authentication failed')
    } else if (authVerdicts.spf === 'softfail') {
        addAnomaly('spf_softfail', 'warning', 'SPF authentication soft-failed')
    }

    if (authVerdicts.dkim === 'fail') {
        addAnomaly('dkim_fail', 'danger', 'DKIM signature verification failed')
    }

    if (authVerdicts.dmarc === 'fail') {
        addAnomaly('dmarc_fail', 'danger', 'DMARC policy check failed')
    }

    if (authVerdicts.arc === 'fail') {
        addAnomaly('arc_fail', 'danger', 'ARC forwarding chain validation failed')
    }

    const firstHeader = (target) =>
        headers.find((h) => h.name.toLowerCase() === target)?.value ?? null

    const rawFrom = firstHeader('from')
    const rawReplyTo = firstHeader('reply-to')
    const rawReturnPath = firstHeader('return-path')
    if (
        hasSenderHomographOrBidi(rawFrom)
        || hasSenderHomographOrBidi(rawReplyTo)
        || hasSenderHomographOrBidi(rawReturnPath)
    ) {
        addAnomaly(
            'sender_homograph_or_bidi',
            'warning',
            'Suspicious non-ASCII domain or bidirectional override character detected in sender headers',
        )
    }

    const safeHeader = (target) => {
        const val = firstHeader(target)
        return val === null ? null : sanitizeText(val)
    }

    const safeHeaders = headers.map((h) => ({ name: h.name, value: sanitizeText(h.value) }))

    return {
        headerCount: safeHeaders.length,
        headers: safeHeaders,
        hops,
        totalDeliveryMs,
        unencryptedHopCount,
        delayedHopCount: delayedHops.length,
        clockSkewHopCount: clockSkewHops.length,
        authVerdicts,
        anomalies: anomalyDetails.map((item) => item.message),
        anomalyDetails,
        metadata: {
            subject: safeHeader('subject'),
            from: safeHeader('from'),
            to: safeHeader('to'),
            date: safeHeader('date'),
            messageId: safeHeader('message-id'),
        },
    }
}
