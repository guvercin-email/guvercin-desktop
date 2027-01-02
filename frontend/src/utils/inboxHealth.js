import { copyableSenderAddress } from './senderCopy.js'
import { normalizeSenderAddress } from './senderScreener.js'

const QUIET_LENGTH = 8
const PREFERRED_START = 22

function positiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0 ? value : 0
}

// date_ms is zero when the cache could not parse the Date header. Date.parse
// alone also accepts bare numbers and dates without a time as midnight.
function arrivalTime(mail) {
    const ms = mail.date_ms || mail.date
    if (typeof ms === 'number' && ms !== 0 && Number.isFinite(new Date(ms).getTime())) return ms
    const raw = mail.date || mail.date_value
    if (typeof raw !== 'string' || !/\d{1,2}:\d{2}/.test(raw)) return NaN
    const iso = raw.match(/^(\d{4}-\d{2}-\d{2})[T ]/)
    if (iso) {
        const day = new Date(iso[1])
        if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(iso[1])) return NaN
    }
    return Date.parse(raw)
}

function hourReader(timeZone) {
    if (timeZone) {
        try {
            const clock = new Intl.DateTimeFormat('en', { timeZone, hour: '2-digit', hourCycle: 'h23' })
            return (ms) => Number(clock.format(ms))
        } catch {
            // A stale time zone preference falls back to the device clock.
        }
    }
    return (ms) => new Date(ms).getHours()
}

function quietestWindow(hours) {
    if (!hours.some(Boolean)) return null
    let best = null
    let bestDistance = Infinity
    for (let start = 0; start < 24; start++) {
        let arrivals = 0
        for (let offset = 0; offset < QUIET_LENGTH; offset++) {
            arrivals += hours[(start + offset) % 24]
        }
        // Prefer an overnight break when several windows are equally quiet.
        const distance = Math.abs(start - PREFERRED_START)
        const circularDistance = Math.min(distance, 24 - distance)
        if (!best || arrivals < best.arrivals || (arrivals === best.arrivals && circularDistance < bestDistance)) {
            best = { start, end: (start + QUIET_LENGTH) % 24, arrivals }
            bestDistance = circularDistance
        }
    }
    return best
}

export function formatQuietHours({ start, end }) {
    const clock = (hour) => String(hour).padStart(2, '0') + ':00'
    return `${clock(start)}–${clock(end)}`
}

function plainText(key, values) {
    return key.replace(/{{(\w+)}}/g, (_, name) => values[name])
}

function recommendations(noisy, largest, quiet, unread, t) {
    // Isolate addresses and ranges when embedded in right-to-left sentences.
    const isolate = (value) => `\u2068${value}\u2069`
    return [
        noisy
            ? t('Filter mail from {{sender}} and archive updates you no longer need.', { sender: isolate(noisy.sender) })
            : unread
                ? t('Filter for unread mail and flag messages that need a reply.')
                : t('Set a rule to move routine newsletters into a separate folder.'),
        largest
            ? t('Review large messages from {{sender}} and remove unneeded copies.', { sender: isolate(largest.sender) })
            : t('Check the Attachments view for duplicate files.'),
        quiet
            ? t('Try silencing notifications during {{hours}}.', { hours: isolate(formatQuietHours(quiet)) })
            : t('Choose a daily focus period in notification settings.'),
    ]
}

function bySender(a, b) {
    return a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : 0
}

/**
 * Analyze the supplied inbox snapshot only (MailPreview or cache columns).
 * Ratios are fractions. Hours use the device zone unless an IANA zone is given.
 * Unknown senders still count toward the inbox totals, never as filter targets.
 */
export function analyzeInboxHealth(mails, { timeZone, t = plainText } = {}) {
    const senders = new Map()
    const arrivalHours = Array(24).fill(0)
    const hour = hourReader(timeZone)
    let total = 0
    let unread = 0

    for (const mail of Array.isArray(mails) ? mails : []) {
        if (!mail || typeof mail !== 'object' || Array.isArray(mail)) continue
        const isUnread = mail.seen !== true && mail.seen !== 1
        total++
        if (isUnread) unread++
        const time = arrivalTime(mail)
        if (Number.isFinite(time)) arrivalHours[hour(time)]++

        const sender = copyableSenderAddress(normalizeSenderAddress(mail.address || mail.sender_address || mail.from))
        if (!sender) continue
        if (!senders.has(sender)) {
            senders.set(sender, { sender, total: 0, unread: 0, sizeBytes: 0, attachmentCount: 0 })
        }
        const row = senders.get(sender)
        row.total++
        if (isUnread) row.unread++

        // Message size includes its attachments. Only sum file sizes as a
        // fallback. Presence-only previews contribute one estimated file.
        const files = Array.isArray(mail.attachments) ? mail.attachments : []
        const size = positiveInteger(mail.size_bytes) || positiveInteger(mail.size)
        row.sizeBytes += size || files.reduce((sum, file) => sum + positiveInteger(file?.size), 0)
        const count = mail.attachment_count ?? mail.attachmentCount
        const mixed = typeof mail.content_type === 'string' && /^multipart\/mixed\b/i.test(mail.content_type)
        row.attachmentCount += Number.isSafeInteger(count) && count >= 0
            ? count
            : files.length || Number(Boolean(mail.has_attachments || mixed))
    }

    const rows = [...senders.values()]
    for (const row of rows) row.unreadRatio = row.unread / row.total
    const noisySenders = rows.filter((row) => row.unread >= 2)
        .sort((a, b) => b.unread - a.unread || b.unreadRatio - a.unreadRatio || bySender(a, b))
    const largestSenders = rows.filter((row) => row.sizeBytes || row.attachmentCount)
        .sort((a, b) => b.sizeBytes - a.sizeBytes || b.attachmentCount - a.attachmentCount || bySender(a, b))

    const unreadRatio = total ? unread / total : 0
    const repeatedUnread = noisySenders.reduce((sum, row) => sum + row.unread, 0)
    // 80 points for the read share, 20 for avoiding recurring unread mail.
    const score = total ? Math.round(100 - 80 * unreadRatio - 20 * repeatedUnread / total) : 0
    const quietHours = quietestWindow(arrivalHours)
    return {
        total, unread, unreadRatio, score, noisySenders, largestSenders, arrivalHours, quietHours,
        recommendations: recommendations(noisySenders[0], largestSenders[0], quietHours, unread, t),
    }
}
