import { copyableSenderAddress } from './senderCopy.js'
import { classifyMail } from './smartInbox.js'

const RECENT_LIMIT = 5
// Exact matches only. A domain hosted by a provider can still be custom.
const FREE_WEBMAIL = new Set([
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
    'icloud.com', 'me.com', 'mac.com', 'yahoo.com', 'ymail.com', 'yahoo.co.uk',
    'yahoo.com.tr', 'proton.me', 'protonmail.com', 'pm.me', 'aol.com', 'mail.com',
    'gmx.com', 'gmx.net', 'gmx.de', 'web.de', 'yandex.com', 'yandex.ru', 'mail.ru',
])

function addressOf(value) {
    if (typeof value !== 'string') return ''
    const text = value.trim()
    const bracketed = text.match(/^[^<>]*<([^<>]+)>$/)
    return copyableSenderAddress(bracketed ? bracketed[1].trim() : text)?.toLowerCase() ?? ''
}

function messageTime(mail) {
    // Thread summaries use zero as the missing date sentinel.
    const ms = mail.date_ms ?? mail.dateMs
    if (Number.isSafeInteger(ms) && ms !== 0 && Math.abs(ms) <= 8.64e15) return ms
    const date = typeof mail.date === 'string' ? mail.date.trim() : ''
    // Date.parse accepts lone numbers as years/months and rolls Feb 30 into March.
    // Check the calendar day before applying any time zone offset.
    const iso = date.match(/^(\d{4}-\d{2}-(\d{2}))(?:[T ]|$)/i)
    const calendar = iso ?? date.match(/^(?:[a-z]{3},\s*)?((\d{1,2})\s+[a-z]{3}\s+\d{4})\b/i)
    if (!calendar) return null
    const day = new Date(iso ? calendar[1] : `${calendar[1]} GMT`)
    if (day.getUTCDate() !== Number(calendar[2])) return null
    const parsed = Date.parse(date)
    return Number.isFinite(parsed) ? parsed : null
}

function hasAttachments(mail) {
    const flag = mail.has_attachments ?? mail.hasAttachments
    if (typeof flag === 'boolean') return flag
    if (Array.isArray(mail.attachments)) return mail.attachments.length > 0
    // MailPreview only carries the MIME type. Use the same hint as the inbox.
    return /^\s*multipart\/mixed\b/i.test(mail.content_type)
}

function addRecent(recent, mail, dateMs) {
    const id = mail.id ?? mail.uid
    if (typeof id === 'string' ? !id.trim() : !Number.isSafeInteger(id)) return

    // Keep only five entries even when the caller supplies an entire mailbox.
    // Equal timestamps retain cache order. Undated rows come last.
    const index = recent.findIndex(item => dateMs !== null && (item.dateMs === null || item.dateMs < dateMs))
    if (index === -1 && recent.length === RECENT_LIMIT) return
    recent.splice(index === -1 ? recent.length : index, 0, {
        id,
        mailbox: mail.mailbox,
        uid_validity: mail.uid_validity ?? mail.uidValidity,
        subject: typeof mail.subject === 'string' ? mail.subject.trim() : '',
        dateMs,
    })
    if (recent.length > RECENT_LIMIT) recent.pop()
}

/**
 * Summarize one account's cached previews. Dates are epoch milliseconds or
 * null. The open rate is the fraction marked read (0..1), with no tracking.
 * Only explicitly sent rows are excluded from matching sender addresses.
 */
export function analyzeSenderDossier(senderEmail, mails) {
    const address = addressOf(senderEmail)
    const domain = address.split('@')[1] ?? ''
    const dossier = {
        address,
        domain,
        isFreeWebmail: FREE_WEBMAIL.has(domain),
        isNewsletter: false,
        firstSeenMs: null,
        lastSeenMs: null,
        totalReceived: 0,
        unreadCount: 0,
        openRate: 0,
        attachmentCount: 0,
        recentMessages: [],
    }
    if (!address || !Array.isArray(mails)) return dossier

    for (const mail of mails) {
        if (!mail || mail.is_sent || mail.isSent) continue
        const from = mail.address ?? mail.from_address ?? mail.from?.address ?? mail.from
        if (addressOf(from) !== address) continue

        dossier.totalReceived++
        const unread = mail.is_unread ?? mail.isUnread ?? (mail.seen !== true)
        if (unread) dossier.unreadCount++
        if (hasAttachments(mail)) dossier.attachmentCount++
        dossier.isNewsletter ||= classifyMail({
            address,
            subject: mail.subject,
            headers: mail.headers,
            list_id: mail.list_id,
            list_unsubscribe: mail.list_unsubscribe,
        }) === 'newsletters'

        const dateMs = messageTime(mail)
        if (dateMs !== null) {
            dossier.firstSeenMs = Math.min(dossier.firstSeenMs ?? dateMs, dateMs)
            dossier.lastSeenMs = Math.max(dossier.lastSeenMs ?? dateMs, dateMs)
        }
        addRecent(dossier.recentMessages, mail, dateMs)
    }
    const { totalReceived, unreadCount } = dossier
    if (totalReceived) dossier.openRate = (totalReceived - unreadCount) / totalReceived
    return dossier
}
