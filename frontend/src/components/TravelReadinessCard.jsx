import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { fetchEvents, naiveMsLocal } from '../utils/calendarApi.js'
import { fetchMessagePage, MAX_PAGE_SIZE } from '../utils/listApi.js'
import { dedupeMailboxes, mailboxIdentity, mailQuery } from '../utils/mailIdentity.js'
import { folderKind } from '../utils/threadApi.js'
import './TravelReadinessCard.css'

const DAY = 86400000

// A preview is not evidence that the whole body can be opened. Probe the
// same local resource as the reader, without its remote fallback or seen flag.
async function hasLocalBody(base, mailbox, row, signal) {
    const query = mailQuery(mailbox, row.uid_validity)
    const response = await apiFetch(`${base}/local-content/${row.id}?${query}`, { cache: 'no-store', signal })
    if (response.status === 404) return false
    if (!response.ok) throw new Error('Cannot read cached mail')
    const content = await response.json()
    if (String(content.id) !== String(row.id)) throw new Error('Message changed')
    return Boolean(content.plain_body?.trim() || content.html_body?.trim())
}

async function countMail(accountId, now, signal) {
    const base = `/api/offline/${encodeURIComponent(accountId)}`
    const response = await apiFetch(`${base}/local-mailboxes`, { cache: 'no-store', signal })
    if (!response.ok) throw new Error('Cannot read local folders')
    const { mailboxes, roles, noselect = [] } = await response.json()
    if (!Array.isArray(mailboxes)) throw new Error('Invalid local folders')
    const cutoff = now - 30 * DAY
    let total = 0
    let bodies = 0
    for (const mailbox of dedupeMailboxes(mailboxes)) {
        if (noselect.includes(mailbox) || folderKind(mailbox, roles) === 'drafts') continue
        let cursor = null
        do {
            signal.throwIfAborted()
            const { rows, nextCursor, hasMore } = await fetchMessagePage(accountId, {
                mailbox, cursor, limit: MAX_PAGE_SIZE, includeTotal: false, signal,
            })
            // Ignore virtual folders (e.g. the demo's Starred view), local
            // imports and future/undated rows. The list hides pending moves.
            const recent = rows.filter(row => (!row.mailbox || mailboxIdentity(row.mailbox) === mailboxIdentity(mailbox))
                && /^\d+$/.test(row.id) && row.date_ms >= cutoff && row.date_ms <= now)
            total += recent.length
            // Hold at most one page of headers and three responses at a time.
            for (let i = 0; i < recent.length; i += 3) {
                signal.throwIfAborted()
                const available = await Promise.all(recent.slice(i, i + 3).map(row => hasLocalBody(base, mailbox, row, signal)))
                bodies += available.filter(Boolean).length
            }
            if (!hasMore || rows.at(-1)?.date_ms < cutoff) break
            if (!nextCursor || (cursor && nextCursor.cursor_ts === cursor.cursor_ts && nextCursor.cursor_uid === cursor.cursor_uid)) {
                throw new Error('Invalid local mail cursor')
            }
            cursor = nextCursor
        } while (cursor)
    }
    return { total, bodies }
}

async function countEvents(accountId, now) {
    // Calendar instances use local wall-clock times encoded as UTC, including
    // across daylight-saving changes. Only count starts inside the window.
    const from = naiveMsLocal(new Date(now))
    const to = from + 14 * DAY
    const events = await fetchEvents(accountId, { from, to })
    return events.filter(event => event.startMs >= from && event.startMs < to && event.card?.status !== 'cancelled').length
}

function ReadinessSummary({ accountId }) {
    const { t, i18n } = useTranslation()
    const [attempt, setAttempt] = useState(0)
    const [result, setResult] = useState(null)

    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        const now = Date.now()
        Promise.allSettled([countMail(accountId, now, signal), countEvents(accountId, now)])
            .then(([mail, events]) => {
                if (!signal.aborted) setResult({ mail: mail.value, events: events.value })
            })
        return () => controller.abort()
    }, [accountId, attempt])

    const { mail, events } = result ?? {}
    const incomplete = !mail || events == null
    const number = new Intl.NumberFormat(i18n.language)
    const metrics = [
        [t('Cached messages in the last 30 days'), mail?.total],
        [t('Full message bodies'), mail?.bodies],
        [t('Headers only'), mail && mail.total - mail.bodies],
        [t('Cached calendar events in the next 14 days'), events],
    ]
    let status = t('Checking local data…')
    if (result) {
        if (incomplete) status = t('Could not check all local data.')
        else if (!mail.total) status = t('No recent messages cached')
        else if (mail.bodies < mail.total) status = t('Some messages still need bodies')
        else status = t('Ready for offline travel')
    }

    return (
        <>
            <div className="travel-readiness__bar">
                <span className="travel-readiness__badge" role="status">{status}</span>
                <button type="button" className="settings-secondary-button" disabled={!result}
                    onClick={() => { setResult(null); setAttempt(value => value + 1) }}>
                    {result && incomplete ? t('Try again') : t('Refresh')}
                </button>
            </div>
            {result && (
                <dl>
                    {metrics.map(([label, count]) => (
                        <div key={label}>
                            <dt>{label}</dt>
                            <dd>{count == null ? t('Unknown') : number.format(count)}</dd>
                        </div>
                    ))}
                </dl>
            )}
            <p>{t('This check covers local mail and calendar data only. Attachments and sync status are not verified.')}</p>
        </>
    )
}

export default function TravelReadinessCard({ accountId, highlight = text => text }) {
    const { t } = useTranslation()
    const title = useId()
    return (
        <section className="travel-readiness" aria-labelledby={title}>
            <h3 id={title}>{highlight(t('Offline travel readiness'))}</h3>
            {accountId
                ? <ReadinessSummary key={accountId} accountId={accountId} />
                : <p>{t('Select an account to continue')}</p>}
        </section>
    )
}
