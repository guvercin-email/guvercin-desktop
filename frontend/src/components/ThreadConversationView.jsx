import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import ThreadTimelineBar from './ThreadTimelineBar.jsx'
import { useTranslation } from 'react-i18next'
import { buildThreadFile, prepareThreadExport } from '../utils/threadExport.js'
import { saveBlobWithPicker } from '../utils/mailExport.js'
import {
    fetchThreadByMessage,
    folderBadges,
    initialExpandedKeys,
    normalizeThread,
    participantLabel,
    threadMessageKey,
    threadStateKey,
    unreadMessageKeys,
} from '../utils/threadApi.js'
import './ThreadConversationView.css'

const DEFAULT_API = { fetchThreadByMessage }

function ThreadExportPanel({ id, accountId, mailbox, uid, uidValidity, thread, onClose }) {
    const { t } = useTranslation()
    const group = useId()
    const [model, setModel] = useState(null)
    const [failed, setFailed] = useState(false)
    const [format, setFormat] = useState('md')
    const [consent, setConsent] = useState(false)
    const [saving, setSaving] = useState(false)

    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        prepareThreadExport(accountId, thread, { mailbox, uid, uidValidity, signal })
            .then(result => { if (!signal.aborted) setModel(result) })
            .catch(() => { if (!signal.aborted) setFailed(true) })
        return () => controller.abort()
    }, [accountId, mailbox, uid, uidValidity, thread])

    const file = useMemo(() => model && buildThreadFile(model, format), [model, format])
    const included = file ? model.entries.slice(0, file.count) : []

    const save = async () => {
        if (!file || saving || (file.partial && !consent)) return
        setSaving(true)
        setFailed(false)
        try {
            const result = await saveBlobWithPicker(new Blob([file.text], { type: file.mime + ';charset=utf-8' }), {
                suggestedName: file.filename,
                types: [{ description: format === 'md' ? 'Markdown' : 'HTML', accept: { [file.mime]: ['.' + format] } }],
            })
            if (result !== 'cancelled') onClose()
        } catch {
            setFailed(true)
        } finally {
            setSaving(false)
        }
    }

    return (
        <section id={id} className="thread-view__export" aria-label={t('Export thread')}>
            {!model && !failed && <span role="status">{t('Loading…')}</span>}
            {failed && <span role="alert">{t('Could not export the conversation.')}</span>}
            {model && <>
                <div className="thread-view__actions">
                    {['md', 'html'].map(value => (
                        <label key={value}>
                            <input type="radio" name={group} checked={format === value} disabled={saving}
                                onChange={() => { setFormat(value); setConsent(false) }} />
                            {value === 'md' ? t('Markdown') : t('Printable HTML')}
                        </label>
                    ))}
                </div>
                {file ? <>
                    <details>
                        <summary>{t('{{ready}} of {{total}} message bodies ready', {
                            ready: included.filter(entry => entry.text).length,
                            total: model.entries.length,
                        })}</summary>
                        <ol>
                            {included.map((entry, index) => (
                                <li key={index} dir="auto">{entry.subject || t('(No subject)')}
                                    {!entry.text && <> · {t('Body unavailable')}</>}
                                </li>
                            ))}
                        </ol>
                    </details>
                    {file.partial && (
                        <label>
                            <input type="checkbox" checked={consent} disabled={saving}
                                onChange={event => setConsent(event.target.checked)} />
                            {t('Save a partial export with missing messages or bodies')}
                        </label>
                    )}
                    <button className="thread-view__tool" type="button" onClick={save}
                        disabled={saving || (file.partial && !consent)}>
                        {saving ? t('Saving…') : t('Save')}
                    </button>
                </> : <span role="alert">{t('The first message exceeds the 256 KiB export limit.')}</span>}
            </>}
        </section>
    )
}

// Dates follow the interface language rather than the system locale, like
// the message list and the calendar.
export function defaultFormatDate(message, locale) {
    if (message.dateMs > 0) {
        try {
            return new Date(message.dateMs).toLocaleString(locale || undefined, {
                dateStyle: 'medium',
                timeStyle: 'short',
            })
        } catch {
            return message.date
        }
    }
    return message.date
}

// Shows a whole conversation across folders (INBOX, Sent, Archive, ...).
// Pass `thread` to render data you already have, or `accountId`, `mailbox`
// and `uid` to load it from the backend.
export default function ThreadConversationView({
    accountId,
    mailbox,
    uid,
    uidValidity,
    thread: providedThread = null,
    mailboxRoles = {},
    api = DEFAULT_API,
    onOpenMessage,
    onReply,
    onReplyAll,
    formatDate = defaultFormatDate,
}) {
    const { t, i18n } = useTranslation()
    const locale = i18n.resolvedLanguage || i18n.language
    const baseId = useId()
    const [loaded, setLoaded] = useState(null)
    const [retry, setRetry] = useState(0)
    const [exportTarget, setExportTarget] = useState(null)
    const [expandedState, setExpandedState] = useState({ key: '', keys: new Set() })

    const request = useMemo(() => (
        !providedThread && accountId != null && accountId !== '' && Boolean(mailbox) && uid != null && uid !== ''
            ? { accountId, mailbox, uid, api, retry }
            : null
    ), [accountId, mailbox, uid, providedThread, api, retry])

    useEffect(() => {
        if (!request) return
        const controller = new AbortController()
        const { signal } = controller
        async function load() {
            try {
                const result = await request.api.fetchThreadByMessage(
                    request.accountId, { mailbox: request.mailbox, uid: request.uid }, { signal },
                )
                if (!signal.aborted) setLoaded({ request, thread: normalizeThread(result) })
            } catch (error) {
                if (signal.aborted) return
                console.warn('[ThreadConversationView] Failed to load thread:', error)
                setLoaded({ request, error: true })
            }
        }
        void load()
        return () => controller.abort()
    }, [request])

    const current = request && loaded?.request === request ? loaded : null
    const thread = useMemo(() => {
        if (providedThread) return normalizeThread(providedThread)
        return current?.thread
    }, [providedThread, current])
    const error = current?.error
    const loading = request && !current
    const messages = useMemo(() => thread?.messages ?? [], [thread])
    const exportRequest = useMemo(() => ({
        accountId, thread, mailbox: mailbox || thread?.anchor.mailbox,
        uid: uid ?? (thread?.anchor.uid || undefined), uidValidity,
    }), [accountId, thread, mailbox, uid, uidValidity])

    // Includes each message's UIDVALIDITY: a resynced mailbox reuses UIDs, and
    // the open/closed state must not carry over to the messages they now name.
    const threadKey = useMemo(() => threadStateKey(accountId, thread, messages), [accountId, thread, messages])
    const expanded = expandedState.key === threadKey ? expandedState.keys : initialExpandedKeys(messages)
    const setExpanded = useCallback((update) => {
        setExpandedState((previous) => {
            const current = previous.key === threadKey ? previous.keys : initialExpandedKeys(messages)
            return { key: threadKey, keys: update(current) }
        })
    }, [threadKey, messages])

    const toggle = useCallback((key) => {
        setExpanded((current) => {
            const next = new Set(current)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
        })
    }, [setExpanded])

    const [selection, setSelection] = useState(null)
    const timelineMessages = useMemo(() => messages.map(message => ({
        ...message,
        id: threadMessageKey(message),
    })), [messages])
    const activeId = selection?.threadKey === threadKey
        ? selection.id
        : timelineMessages.find(message => message.isAnchor)?.id

    function selectTimelineMessage(id) {
        const index = timelineMessages.findIndex(message => message.id === id)
        if (index < 0) return
        setSelection({ threadKey, id })
        setExpanded(current => new Set(current).add(id))
        requestAnimationFrame(() => {
            const button = document.getElementById(`${baseId}-toggle-${index}`)
            button?.focus({ preventScroll: true })
            button?.scrollIntoView?.({ block: 'center' })
        })
    }

    const allExpanded = messages.length > 0 && messages.every((m) => expanded.has(threadMessageKey(m)))
    const expandAll = () => setExpanded(() => new Set(messages.map(threadMessageKey)))
    const collapseAll = () => setExpanded(() => new Set())
    // A one-off choice: afterwards each message, Expand all and Collapse all
    // work as before. Opening only changes what is shown; nothing is marked
    // read and no content is requested.
    const unreadKeys = useMemo(() => unreadMessageKeys(messages), [messages])
    const expandUnreadOnly = () => setExpanded(() => new Set(unreadKeys))

    if (loading) {
        return (
            <section className="thread-view" aria-busy="true">
                <p className="thread-view__status" role="status">{t('Loading conversation…')}</p>
            </section>
        )
    }
    if (error) {
        return (
            <section className="thread-view">
                <p className="thread-view__status thread-view__status--error" role="alert">
                    {t('Could not load the conversation.')}
                </p>
                <button type="button" className="thread-view__tool" onClick={() => setRetry((attempt) => attempt + 1)}>
                    {t('Try again')}
                </button>
            </section>
        )
    }
    if (!thread || messages.length === 0) {
        return (
            <section className="thread-view">
                <p className="thread-view__status" role="status">{t('No messages in this conversation.')}</p>
            </section>
        )
    }

    const headingId = `${baseId}-heading`
    const count = messages.length
    const exporting = exportTarget === exportRequest

    return (
        <section className="thread-view" aria-labelledby={headingId}>
            <header className="thread-view__header">
                <div className="thread-view__title">
                    <h2 id={headingId} className="thread-view__subject" dir="auto">
                        {thread.subject || t('(No subject)')}
                    </h2>
                    <p className="thread-view__count">
                        {t('{{count}} messages', { count, defaultValue: `${count} messages` })}
                    </p>
                </div>
                <div className="thread-view__toolbar">
                    <button
                        type="button"
                        className="thread-view__tool"
                        onClick={allExpanded ? collapseAll : expandAll}
                        aria-pressed={allExpanded}
                    >
                        {allExpanded ? t('Collapse all') : t('Expand all')}
                    </button>
                    <button
                        type="button"
                        className="thread-view__tool"
                        onClick={expandUnreadOnly}
                        disabled={unreadKeys.size === 0}
                    >
                        {t('Expand unread only')}
                    </button>
                    {Boolean(accountId) && (
                        <button className="thread-view__tool" type="button" aria-expanded={exporting}
                            aria-controls={exporting ? `${baseId}-export` : undefined}
                            onClick={() => setExportTarget(exporting ? null : exportRequest)}>
                            {t('Export thread')}
                        </button>
                    )}
                </div>
            </header>
            {exporting && (
                <ThreadExportPanel {...exportRequest} id={`${baseId}-export`}
                    onClose={() => setExportTarget(target => target === exportRequest ? null : target)} />
            )}
            {thread.truncated && (
                <p className="thread-view__status" role="note">
                    {t('Only part of this long conversation is shown.')}
                </p>
            )}
            {count >= 2 && (
                <ThreadTimelineBar
                    messages={timelineMessages}
                    activeMessageId={activeId}
                    onSelectMessage={selectTimelineMessage}
                    showQuotedRatio={false}
                />
            )}
            <ol className="thread-view__list">
                {messages.map((message, index) => {
                    const key = threadMessageKey(message)
                    const isOpen = expanded.has(key)
                    const panelId = `${baseId}-panel-${index}`
                    const toggleId = `${baseId}-toggle-${index}`
                    const sender = participantLabel(message.from) || t('Unknown sender')
                    const badges = folderBadges(message, mailboxRoles)
                    const classes = [
                        'thread-view__message',
                        isOpen ? 'is-open' : '',
                        message.isUnread ? 'is-unread' : '',
                        message.isSent ? 'is-sent' : '',
                        message.isAnchor ? 'is-anchor' : '',
                    ].filter(Boolean).join(' ')
                    return (
                        <li key={key} className={classes} aria-current={message.isAnchor ? 'true' : undefined}>
                            <h3 className="thread-view__message-heading">
                                <button
                                    type="button"
                                    id={toggleId}
                                    className="thread-view__toggle"
                                    aria-expanded={isOpen}
                                    aria-controls={panelId}
                                    onClick={() => toggle(key)}
                                >
                                    <span className="thread-view__chevron" aria-hidden="true" />
                                    <span className="thread-view__sender" dir="auto">{sender}</span>
                                    {message.isUnread && (
                                        <span className="thread-view__unread-dot" role="img" aria-label={t('Unread')} />
                                    )}
                                    {message.hasAttachments && (
                                        <span className="thread-view__attachment" role="img" aria-label={t('Has attachments')}>
                                            📎
                                        </span>
                                    )}
                                    <span className="thread-view__badges">
                                        {badges.map((badge) => (
                                            <span
                                                key={`${badge.kind}:${badge.label}`}
                                                className={`thread-view__badge thread-view__badge--${badge.kind}`}
                                                title={badge.mailbox || undefined}
                                                dir="auto"
                                            >
                                                {badge.kind === 'folder' ? badge.label : t(badge.label)}
                                            </span>
                                        ))}
                                    </span>
                                    <time
                                        className="thread-view__date"
                                        dateTime={message.dateMs > 0 ? new Date(message.dateMs).toISOString() : undefined}
                                    >
                                        {formatDate(message, locale)}
                                    </time>
                                    {!isOpen && message.snippet && (
                                        <span className="thread-view__preview" dir="auto">{message.snippet}</span>
                                    )}
                                </button>
                            </h3>
                            <div
                                id={panelId}
                                role="region"
                                aria-labelledby={toggleId}
                                className="thread-view__panel"
                                hidden={!isOpen}
                            >
                                {message.from.address && (
                                    <p className="thread-view__meta" dir="auto">
                                        <span className="thread-view__meta-label">{t('From')}:</span>{' '}
                                        {message.from.name ? `${message.from.name} <${message.from.address}>` : message.from.address}
                                    </p>
                                )}
                                {message.to && (
                                    <p className="thread-view__meta" dir="auto">
                                        <span className="thread-view__meta-label">{t('To')}:</span> {message.to}
                                    </p>
                                )}
                                {message.snippet && (
                                    <p className="thread-view__snippet" dir="auto">{message.snippet}</p>
                                )}
                                <div className="thread-view__actions">
                                    {onOpenMessage && (
                                        <button type="button" className="thread-view__action" onClick={() => onOpenMessage(message)}>
                                            {t('Open')}
                                        </button>
                                    )}
                                    {onReply && (
                                        <button type="button" className="thread-view__action" onClick={() => onReply(message)}>
                                            {t('Reply')}
                                        </button>
                                    )}
                                    {onReplyAll && (
                                        <button type="button" className="thread-view__action" onClick={() => onReplyAll(message)}>
                                            {t('Reply all')}
                                        </button>
                                    )}
                                </div>
                            </div>
                        </li>
                    )
                })}
            </ol>
        </section>
    )
}
