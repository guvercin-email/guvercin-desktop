import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { confirmDialog } from '../utils/dialog.js'
import {
    cancelScheduledSend,
    classifyOutboxItem,
    deleteOutboxItem,
    formatScheduledCountdown,
    listOutboxItems,
    retryFailedOutboxItems,
    retryOutboxItem,
    summarizeOutboxCounts,
} from '../utils/outboxApi.js'
import { uiLocale } from '../utils/uiLocale.js'
import './OutboxPanel.css'

const DEFAULT_API = {
    listOutboxItems,
    retryOutboxItem,
    retryFailedOutboxItems,
    cancelScheduledSend,
    deleteOutboxItem,
}

const FILTER_OPTIONS = [
    { key: 'all', label: 'All' },
    { key: 'pending', label: 'Queued' },
    { key: 'scheduled', label: 'Scheduled' },
    { key: 'failed', label: 'Failed' },
    { key: 'uncertain', label: 'Uncertain' },
]

function formatLocalTimestamp(value) {
    if (!value) return ''
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return String(value)
    return date.toLocaleString(uiLocale())
}

export default function OutboxPanel({
    accountId,
    items: controlledItems = null,
    api = DEFAULT_API,
    networkOnline = true,
    backendReachable = true,
    confirmAction = confirmDialog,
    onClose,
    onChanged,
}) {
    const { t } = useTranslation()
    const isControlled = Array.isArray(controlledItems)
    const [fetchedItems, setFetchedItems] = useState([])
    const [loading, setLoading] = useState(!isControlled && Boolean(accountId))
    const [busyId, setBusyId] = useState(null)
    const [batchBusy, setBatchBusy] = useState(false)
    const [filter, setFilter] = useState('all')
    const [error, setError] = useState('')
    const [statusMessage, setStatusMessage] = useState('')
    const [nowMs, setNowMs] = useState(() => Date.now())
    const accountIdRef = useRef(accountId)
    const loadReqIdRef = useRef(0)

    useEffect(() => {
        accountIdRef.current = accountId
        loadReqIdRef.current += 1
        setFetchedItems([])
        setFilter('all')
        setError('')
        setStatusMessage('')
        setBusyId(null)
        setBatchBusy(false)
    }, [accountId])

    const items = isControlled ? controlledItems : fetchedItems
    const canReachServer = networkOnline && backendReachable

    const load = useCallback(async () => {
        if (isControlled) return
        const reqId = ++loadReqIdRef.current
        if (!accountId) {
            setFetchedItems([])
            setLoading(false)
            return
        }
        setLoading(true)
        try {
            const list = await api.listOutboxItems(accountId)
            if (reqId !== loadReqIdRef.current || accountIdRef.current !== accountId) return
            setFetchedItems(Array.isArray(list) ? list : [])
            setNowMs(Date.now())
            setError('')
        } catch (err) {
            if (reqId !== loadReqIdRef.current || accountIdRef.current !== accountId) return
            console.warn('[OutboxPanel] Failed to load outbox:', err)
            setError(err?.message || t('Could not load the outbox.'))
        } finally {
            if (reqId === loadReqIdRef.current && accountIdRef.current === accountId) {
                setLoading(false)
            }
        }
    }, [accountId, api, isControlled, t])

    useEffect(() => {
        if (!isControlled) {
            void load()
        }
    }, [isControlled, load])

    const counts = useMemo(() => summarizeOutboxCounts(items, nowMs), [items, nowMs])

    useEffect(() => {
        if (counts.scheduled === 0) return undefined
        const timer = window.setInterval(() => {
            setNowMs(Date.now())
        }, 30_000)
        return () => window.clearInterval(timer)
    }, [counts.scheduled])

    const classifiedEntries = useMemo(
        () =>
            (Array.isArray(items) ? items : [])
                .filter((entry) => entry && typeof entry === 'object')
                .map((entry) => ({
                    entry,
                    meta: classifyOutboxItem(entry, nowMs),
                }))
                .filter(({ meta }) => meta.category !== 'done'),
        [items, nowMs],
    )

    const visibleEntries = useMemo(() => {
        if (filter === 'all') return classifiedEntries
        return classifiedEntries.filter(({ meta }) => meta.category === filter)
    }, [classifiedEntries, filter])

    const hasSafeRetryable = useMemo(
        () => classifiedEntries.some(({ meta }) => meta.canRetry && !meta.isUncertain),
        [classifiedEntries],
    )

    const handleRetryItem = async (entry, meta) => {
        if (!accountId || !entry || busyId !== null || batchBusy) return
        let confirmDuplicateSend = false

        if (meta.isUncertain) {
            const confirmed = await confirmAction(
                t(
                    'This message may have already been accepted by the mail server. Check your Sent folder first. Resending may deliver a duplicate message. Continue?',
                ),
                t('Confirm resend'),
            )
            if (!confirmed || accountIdRef.current !== accountId) return
            confirmDuplicateSend = true
        }

        setBusyId(entry.id)
        setError('')
        setStatusMessage('')
        try {
            await api.retryOutboxItem(accountId, entry, { confirmDuplicateSend })
            if (accountIdRef.current !== accountId) return
            setStatusMessage(t('Message queued for retry.'))
            await load()
            onChanged?.()
        } catch (err) {
            if (accountIdRef.current !== accountId) return
            console.warn('[OutboxPanel] Failed to retry outbox item:', err)
            setError(err?.message || t('Could not retry message.'))
        } finally {
            if (accountIdRef.current === accountId) setBusyId(null)
        }
    }

    const handleRetryAllFailed = async () => {
        if (!accountId || !hasSafeRetryable || batchBusy || busyId !== null) return
        setBatchBusy(true)
        setError('')
        setStatusMessage('')
        try {
            await api.retryFailedOutboxItems(accountId, items)
            if (accountIdRef.current !== accountId) return
            setStatusMessage(t('Failed messages queued for retry.'))
            await load()
            onChanged?.()
        } catch (err) {
            if (accountIdRef.current !== accountId) return
            console.warn('[OutboxPanel] Failed to retry failed messages:', err)
            setError(err?.message || t('Could not retry failed messages.'))
        } finally {
            if (accountIdRef.current === accountId) setBatchBusy(false)
        }
    }

    const handleCancelScheduled = async (entry) => {
        if (!accountId || !entry || busyId !== null || batchBusy) return
        setBusyId(entry.id)
        setError('')
        setStatusMessage('')
        try {
            await api.cancelScheduledSend(accountId, entry.id)
            if (accountIdRef.current !== accountId) return
            if (!isControlled) {
                setFetchedItems((prev) => prev.filter((item) => item.id !== entry.id))
            }
            setStatusMessage(t('Scheduled send cancelled.'))
            onChanged?.()
        } catch (err) {
            if (accountIdRef.current !== accountId) return
            console.warn('[OutboxPanel] Failed to cancel scheduled send:', err)
            setError(err?.message || t('Could not cancel scheduled send.'))
        } finally {
            if (accountIdRef.current === accountId) setBusyId(null)
        }
    }

    const handleDiscardItem = async (entry) => {
        if (!accountId || !entry || busyId !== null || batchBusy) return
        const confirmed = await confirmAction(
            t('Discard this message from the outbox? This cannot be undone.'),
            t('Discard message'),
        )
        if (!confirmed || accountIdRef.current !== accountId) return

        setBusyId(entry.id)
        setError('')
        setStatusMessage('')
        try {
            await api.deleteOutboxItem(accountId, entry.id, entry)
            if (accountIdRef.current !== accountId) return
            if (!isControlled) {
                setFetchedItems((prev) => prev.filter((item) => item.id !== entry.id))
            }
            setStatusMessage(t('Message discarded from outbox.'))
            onChanged?.()
        } catch (err) {
            if (accountIdRef.current !== accountId) return
            console.warn('[OutboxPanel] Failed to discard outbox item:', err)
            setError(err?.message || t('Could not discard message.'))
        } finally {
            if (accountIdRef.current === accountId) setBusyId(null)
        }
    }

    const filterCount = (key) => {
        if (key === 'all') return counts.total
        return counts[key] ?? 0
    }

    return (
        <section className="outbox-panel" aria-label={t('Outbox')}>
            <header className="outbox-panel__header">
                <div className="outbox-panel__title-group">
                    <h2 className="outbox-panel__title">{t('Outbox')}</h2>
                    <span className="outbox-panel__total-badge" aria-label={t('Total messages')}>
                        {counts.total}
                    </span>
                </div>
                <div className="outbox-panel__header-actions">
                    {!isControlled && (
                        <button
                            type="button"
                            className="outbox-panel__btn"
                            onClick={() => void load()}
                            disabled={loading || batchBusy || !accountId}
                        >
                            {t('Refresh')}
                        </button>
                    )}
                    {onClose && (
                        <button
                            type="button"
                            className="outbox-panel__btn"
                            onClick={onClose}
                        >
                            {t('Close')}
                        </button>
                    )}
                </div>
            </header>

            {counts.total > 0 && (
                <div className="outbox-panel__filters" role="group" aria-label={t('Filter outbox messages')}>
                    {FILTER_OPTIONS.map((option) => {
                        const count = filterCount(option.key)
                        const isActive = filter === option.key
                        if (option.key !== 'all' && count === 0 && !isActive) return null
                        return (
                            <button
                                key={option.key}
                                type="button"
                                className={`outbox-panel__filter-btn${isActive ? ' is-active' : ''}`}
                                aria-pressed={isActive}
                                onClick={() => setFilter(option.key)}
                            >
                                <span>{t(option.label)}</span>
                                <span className="outbox-panel__filter-count">{count}</span>
                            </button>
                        )
                    })}
                </div>
            )}

            {error && (
                <p className="outbox-panel__alert outbox-panel__alert--error" role="alert">
                    {error}
                </p>
            )}

            {statusMessage && (
                <p className="outbox-panel__alert outbox-panel__alert--status" role="status">
                    {statusMessage}
                </p>
            )}

            {!canReachServer && (
                <p className="outbox-panel__alert outbox-panel__alert--offline" role="status">
                    {t('Offline mode: queued messages will send automatically once reconnected.')}
                </p>
            )}

            {loading && !error && (
                <p className="outbox-panel__empty" role="status">
                    {t('Loading…')}
                </p>
            )}

            {!loading && !error && counts.total === 0 && (
                <p className="outbox-panel__empty">{t('The outbox is empty.')}</p>
            )}

            {!loading && !error && counts.total > 0 && visibleEntries.length === 0 && (
                <p className="outbox-panel__empty">{t('No messages match this filter.')}</p>
            )}

            {visibleEntries.length > 0 && (
                <ul className="outbox-panel__list">
                    {visibleEntries.map(({ entry, meta }) => {
                        const isBusy = busyId === entry.id || batchBusy
                        const countdown =
                            meta.state === 'scheduled'
                                ? formatScheduledCountdown(entry.scheduled_at, nowMs)
                                : ''

                        return (
                            <li
                                key={entry.id}
                                className={`outbox-panel__item outbox-panel__item--${meta.tone}`}
                            >
                                <div className="outbox-panel__item-head">
                                    <div className="outbox-panel__item-identity">
                                        <strong className="outbox-panel__subject">
                                            {entry.subject || t('(no subject)')}
                                        </strong>
                                        {entry.recipients && (
                                            <span className="outbox-panel__recipients">
                                                {entry.recipients}
                                            </span>
                                        )}
                                    </div>
                                    <span
                                        className={`outbox-panel__badge outbox-panel__badge--${meta.tone}`}
                                    >
                                        {t(meta.label)}
                                    </span>
                                </div>

                                <div className="outbox-panel__meta">
                                    {entry.attempt_count > 0 && (
                                        <span className="outbox-panel__meta-item">
                                            {t('Attempts')}: {entry.attempt_count}
                                        </span>
                                    )}
                                    {meta.state === 'scheduled' && entry.scheduled_at && (
                                        <span className="outbox-panel__meta-item">
                                            {t('Scheduled time')}: {formatLocalTimestamp(entry.scheduled_at)}
                                            {countdown ? ` (${countdown})` : ''}
                                        </span>
                                    )}
                                    {entry.next_retry_at && (!entry.scheduled_at || entry.last_error) && (
                                        <span className="outbox-panel__meta-item">
                                            {t('Next retry')}: {entry.next_retry_at} {t('UTC')}
                                        </span>
                                    )}
                                </div>

                                {entry.last_error && (
                                    <div className="outbox-panel__error-reason" role="note">
                                        {entry.last_error}
                                    </div>
                                )}

                                {meta.isUncertain && (
                                    <div className="outbox-panel__uncertain-warning" role="note">
                                        <strong>{t('Possible duplicate send warning')}:</strong>{' '}
                                        {t(
                                            'The mail server may have already accepted this message. Check your Sent folder before resending to avoid sending a duplicate.',
                                        )}
                                    </div>
                                )}

                                <div className="outbox-panel__actions">
                                    {meta.canRetry && !meta.isUncertain && (
                                        <button
                                            type="button"
                                            className="outbox-panel__btn outbox-panel__btn--primary"
                                            disabled={isBusy || !canReachServer}
                                            onClick={() => void handleRetryItem(entry, meta)}
                                        >
                                            {t('Retry')}
                                        </button>
                                    )}
                                    {meta.isUncertain && (
                                        <button
                                            type="button"
                                            className="outbox-panel__btn outbox-panel__btn--warning"
                                            disabled={isBusy || !canReachServer}
                                            onClick={() => void handleRetryItem(entry, meta)}
                                        >
                                            {t('Resend anyway…')}
                                        </button>
                                    )}
                                    {meta.canCancel && (
                                        <button
                                            type="button"
                                            className="outbox-panel__btn"
                                            disabled={isBusy}
                                            onClick={() => void handleCancelScheduled(entry)}
                                        >
                                            {t('Cancel scheduled send')}
                                        </button>
                                    )}
                                    {meta.canDelete && meta.state !== 'scheduled' && (
                                        <button
                                            type="button"
                                            className="outbox-panel__btn outbox-panel__btn--danger"
                                            disabled={isBusy}
                                            onClick={() => void handleDiscardItem(entry)}
                                        >
                                            {t('Discard')}
                                        </button>
                                    )}
                                </div>
                            </li>
                        )
                    })}
                </ul>
            )}

            {hasSafeRetryable && (
                <footer className="outbox-panel__footer">
                    <button
                        type="button"
                        className="outbox-panel__btn outbox-panel__btn--primary"
                        disabled={!canReachServer || batchBusy || busyId !== null}
                        onClick={() => void handleRetryAllFailed()}
                    >
                        {t('Retry failed messages')}
                    </button>
                </footer>
            )}
        </section>
    )
}
