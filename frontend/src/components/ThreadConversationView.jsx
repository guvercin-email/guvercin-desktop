import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    fetchThreadByMessage,
    folderBadges,
    initialExpandedKeys,
    normalizeThread,
    participantLabel,
    threadMessageKey,
} from '../utils/threadApi.js'
import './ThreadConversationView.css'

const DEFAULT_API = { fetchThreadByMessage }

function defaultFormatDate(message) {
    if (message.dateMs > 0) {
        try {
            return new Date(message.dateMs).toLocaleString(undefined, {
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
    const { t } = useTranslation()
    const baseId = useId()
    const [loaded, setLoaded] = useState({ key: '', thread: null, error: '' })
    const [expandedState, setExpandedState] = useState({ key: '', keys: new Set() })

    const requestKey = providedThread ? '' : `${accountId ?? ''}\u0000${mailbox ?? ''}\u0000${uid ?? ''}`
    const canLoad = !providedThread && accountId != null && accountId !== '' && Boolean(mailbox)
        && uid != null && uid !== ''

    useEffect(() => {
        if (!canLoad) return undefined
        const controller = new AbortController()
        let active = true
        api.fetchThreadByMessage(accountId, { mailbox, uid }, { signal: controller.signal })
            .then((result) => {
                if (active) setLoaded({ key: requestKey, thread: normalizeThread(result), error: '' })
            })
            .catch((err) => {
                if (!active || err?.name === 'AbortError') return
                console.warn('[ThreadConversationView] Failed to load thread:', err)
                setLoaded({ key: requestKey, thread: null, error: err?.message || 'error' })
            })
        return () => {
            active = false
            controller.abort()
        }
    }, [api, accountId, mailbox, uid, canLoad, requestKey])

    const thread = useMemo(() => {
        if (providedThread) {
            return Array.isArray(providedThread.messages) && providedThread.messages.some((m) => 'date_ms' in m)
                ? normalizeThread(providedThread)
                : providedThread
        }
        return loaded.key === requestKey ? loaded.thread : null
    }, [providedThread, loaded, requestKey])
    const error = !providedThread && loaded.key === requestKey ? loaded.error : ''
    const loading = canLoad && loaded.key !== requestKey
    const messages = useMemo(() => thread?.messages ?? [], [thread])

    const threadKey = useMemo(() => messages.map(threadMessageKey).join('\u0001'), [messages])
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
                                        {formatDate(message)}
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
