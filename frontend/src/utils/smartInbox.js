export const SMART_INBOX_CATEGORIES = Object.freeze([
    'primary',
    'newsletters',
    'notifications',
    'receipts',
])

function foldTurkishLower(value) {
    if (typeof value !== 'string') return ''
    return value.toLocaleLowerCase('tr').replace(/\u0307/g, '')
}

function getHeader(headers, name) {
    if (!headers || typeof headers !== 'object') return ''
    const target = name.toLowerCase()
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target) {
            return Array.isArray(v) ? v.join(' ') : String(v || '')
        }
    }
    return ''
}

const RECEIPT_SUBJECT_RE = /(?<!\p{L})(?:receipt|invoice|order\s+confirmation|order\s*#|payment\s+(?:received|confirmation|receipt)|billing\s+statement|subscription\s+renewal|fatura|e-fatura|e-arşiv|sipariş|siparişiniz|ödeme\s+(?:alındı|onayı|dekontu)|dekont|makbuz|kargo\s+takip|teslimat\s+bildirimi)(?!\p{L})/iu
const RECEIPT_SENDER_RE = /(?:^|[._+-])(?:billing|invoices?|receipts?|orders?|payments?|fatura|siparis|muhasebe)@/i

const NEWSLETTER_SUBJECT_RE = /(?<!\p{L})(?:newsletter|weekly\s+digest|daily\s+digest|monthly\s+digest|roundup|bülten|haftalık\s+özet|günlük\s+özet|kampanya|indirim|fırsat)(?!\p{L})/iu
const NEWSLETTER_SENDER_RE = /(?:^|[._+-])(?:newsletter|digest|marketing|promo|promotions?|campaigns?|bulten|kampanya|news|editorial|updates)@/i

const NOTIFICATION_SENDER_RE = /(?:^|[._+-])(?:no-?reply|donotreply|do-not-reply|notifications?|notify|alerts?|automated|mailer-daemon|system|security|bildirim|bilgi)@/i
const NOTIFICATION_SUBJECT_RE = /(?<!\p{L})(?:verification\s+code|one-time\s+(?:code|password)|otp|security\s+alert|new\s+sign-?in|password\s+reset|doğrulama\s+kodu|güvenlik\s+uyarısı|şifre\s+sıfırlama|yeni\s+oturum|bildirim|mentioned\s+you|assigned\s+you|commented\s+on|pull\s+request)(?!\p{L})/iu

/**
 * Classifies an email message purely on-device into one of:
 * `'receipts' | 'newsletters' | 'notifications' | 'primary'`.
 *
 * Accepts a mail preview/content object with optional fields:
 * `{ address, from, name, subject, snippet, headers, list_unsubscribe, list_id }`.
 */
export function classifyMail(mail) {
    if (!mail || typeof mail !== 'object') return 'primary'

    const sender = String(mail.address || mail.from || '').trim().toLowerCase()
    const subject = foldTurkishLower(mail.subject || '')
    const snippet = foldTurkishLower(mail.snippet || '')
    const headers = mail.headers || {}

    const listUnsubscribe = String(mail.list_unsubscribe || getHeader(headers, 'list-unsubscribe') || '').trim()
    const listId = String(mail.list_id || getHeader(headers, 'list-id') || '').trim()
    const precedence = String(getHeader(headers, 'precedence') || '').trim().toLowerCase()
    const autoSubmitted = String(getHeader(headers, 'auto-submitted') || '').trim().toLowerCase()

    // 1. Receipts & transactional orders/invoices (highest specificity).
    if (RECEIPT_SUBJECT_RE.test(subject) || RECEIPT_SENDER_RE.test(sender)) {
        return 'receipts'
    }
    if (RECEIPT_SUBJECT_RE.test(snippet) && NOTIFICATION_SENDER_RE.test(sender)) {
        return 'receipts'
    }

    // 2. Newsletters & mailing lists.
    if (listUnsubscribe || listId || precedence === 'list' || precedence === 'bulk') {
        // Distinguish automated security/system alerts that happen to carry List-Id
        // (e.g. GitHub issue notifications) from newsletters.
        if (NOTIFICATION_SUBJECT_RE.test(subject) && !NEWSLETTER_SUBJECT_RE.test(subject) && !NEWSLETTER_SENDER_RE.test(sender)) {
            return 'notifications'
        }
        return 'newsletters'
    }
    if (NEWSLETTER_SUBJECT_RE.test(subject) || NEWSLETTER_SENDER_RE.test(sender)) {
        return 'newsletters'
    }

    // 3. Automated notifications & alerts.
    if (
        NOTIFICATION_SENDER_RE.test(sender)
        || NOTIFICATION_SUBJECT_RE.test(subject)
        || (autoSubmitted && autoSubmitted !== 'no')
    ) {
        return 'notifications'
    }

    return 'primary'
}

/**
 * Groups an array of mails into buckets keyed by Smart Inbox category.
 * `classify` may add the user's own choices on top of `classifyMail`.
 */
export function groupMailsByCategory(mails = [], classify = classifyMail) {
    const groups = {
        primary: [],
        newsletters: [],
        notifications: [],
        receipts: [],
    }
    for (const mail of Array.isArray(mails) ? mails : []) {
        const category = classify(mail)
        groups[category].push(mail)
    }
    return groups
}
