import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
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
                </div>
            </header>
            {thread.truncated && (
                <p className="thread-view__status" role="note">
                    {t('Only part of this long conversation is shown.')}
                </p>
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
