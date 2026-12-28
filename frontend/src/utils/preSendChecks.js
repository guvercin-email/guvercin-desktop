function extractEmailAddress(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    if (!trimmed) return ''
    const angleMatch = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/)
    const candidate = (angleMatch ? angleMatch[1] : trimmed).trim().toLowerCase()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : ''
}

function getEmailDomain(email) {
    const addr = extractEmailAddress(email)
    const at = addr.lastIndexOf('@')
    return at > 0 ? addr.slice(at + 1) : ''
}

function stripQuotedReplyText(text) {
    if (typeof text !== 'string' || !text) return ''
    return text
        .replace(/<blockquote\b[\s\S]*?<\/blockquote>/gi, ' ')
        .replace(/<div[^>]*class=["'][^"']*(?:gmail_quote|quote|quoted)[^"']*["'][^>]*>[\s\S]*$/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .split(/\r?\n/)
        .filter((line) => !/^\s*>/.test(line))
        .join('\n')
        .replace(/\n?\s*----\s*(?:Original|Forwarded)\s+message\s*----[\s\S]*$/i, '')
        .replace(/\n?\s*On\s+.+?\s+wrote:\s*[\s\S]*$/i, '')
}

const ATTACHMENT_MENTION_RE = /(?<!\p{L})(?:attach(?:ed|ing|ment|ments)?|enclos(?:ed|ing|ure|ures)?|ekledim|ekteki|ektekiler|ilişikte|ilişikteki|ekte|ekli\s+dosya|dosya(?:yı|lar|ları)?)(?!\p{L})/iu

/**
 * Detects whether the outgoing message body mentions an attachment when no files
 * are attached, ignoring quoted reply text. Supports English and Turkish patterns.
 */
export function checkForgottenAttachment(plainText, attachmentsCount = 0) {
    if (Number(attachmentsCount) > 0) return false
    const cleaned = stripQuotedReplyText(plainText || '')
        .toLocaleLowerCase('tr')
        .replace(/\u0307/g, '')
    if (!cleaned.trim()) return false
    return ATTACHMENT_MENTION_RE.test(cleaned)
}

/**
 * Returns true if the subject is missing or whitespace-only.
 */
export function checkEmptySubject(subject) {
    return typeof subject !== 'string' || subject.trim().length === 0
}

/**
 * Flags when a reply-all (multiple recipients across To + CC) includes one or
 * more recipients whose domain differs from the sender's domain.
 *
 * @returns {{ hasExternal: boolean, externalRecipients: string[], externalDomains: string[] }}
 */
export function checkExternalReplyAll(senderEmail, toList = [], ccList = []) {
    const senderDomain = getEmailDomain(senderEmail)
    const to = Array.isArray(toList) ? toList : []
    const cc = Array.isArray(ccList) ? ccList : []
    const allAddresses = [...to, ...cc]
        .map(extractEmailAddress)
        .filter(Boolean)

    const uniqueAddresses = [...new Set(allAddresses)]
    if (!senderDomain || uniqueAddresses.length < 2) {
        return { hasExternal: false, externalRecipients: [], externalDomains: [] }
    }

    const externalRecipients = uniqueAddresses.filter((addr) => getEmailDomain(addr) !== senderDomain)
    const externalDomains = [...new Set(externalRecipients.map(getEmailDomain).filter(Boolean))]

    return {
        hasExternal: externalRecipients.length > 0,
        externalRecipients,
        externalDomains,
    }
}

const DOMAIN_CORRECTIONS = new Map([
    ['gmial.com', 'gmail.com'],
    ['gamil.com', 'gmail.com'],
    ['hotmial.com', 'hotmail.com'],
])

export function suggestRecipientDomain(address) {
    const match = /^([^\s@<>;,]+)@([a-zA-Z.]+)$/.exec(address)
    const domain = match && DOMAIN_CORRECTIONS.get(match[2].toLowerCase())
    return domain ? `${match[1]}@${domain}` : null
}

function levenshteinDistance(a, b) {
    if (a === b) return 0
    if (!a.length) return b.length
    if (!b.length) return a.length

    let prev = Array.from({ length: b.length + 1 }, (_, index) => index)
    let curr = new Array(b.length + 1)

    for (let i = 1; i <= a.length; i += 1) {
        curr[0] = i
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1
            curr[j] = Math.min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost,
            )
        }
        ;[prev, curr] = [curr, prev]
    }
    return prev[b.length]
}

/**
 * Detects pairs of distinct recipients that look suspiciously similar
 * (e.g. a 1-2 character typo in local-part or domain, or same local-part on
 * different domains).
 *
 * @returns {Array<[string, string]>}
 */
export function checkSimilarRecipients(allRecipients = []) {
    const unique = [...new Set(
        (Array.isArray(allRecipients) ? allRecipients : [])
            .map(extractEmailAddress)
            .filter(Boolean),
    )]

    const pairs = []
    for (let i = 0; i < unique.length; i += 1) {
        const a = unique[i]
        const [localA, domainA] = a.split('@')
        for (let j = i + 1; j < unique.length; j += 1) {
            const b = unique[j]
            const [localB, domainB] = b.split('@')

            const sameLocalDifferentDomain = localA === localB && domainA !== domainB
            const sameDomainSimilarLocal = domainA === domainB
                && Math.min(localA.length, localB.length) >= 4
                && levenshteinDistance(localA, localB) <= 2
            const sameLocalSimilarDomain = localA === localB
                && levenshteinDistance(domainA, domainB) <= 2
            const overallClose = Math.min(a.length, b.length) >= 8
                && levenshteinDistance(a, b) === 1

            if (sameLocalDifferentDomain || sameDomainSimilarLocal || sameLocalSimilarDomain || overallClose) {
                pairs.push([a, b])
            }
        }
    }
    return pairs
}
