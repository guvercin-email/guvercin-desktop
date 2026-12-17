import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import EmptyState from './common/EmptyState.jsx'
import {
    daysWaiting,
    deleteWaiting,
    groupWaiting,
    listWaiting,
    resolveWaiting,
    snoozeWaiting,
} from '../utils/waitingApi.js'
import './WaitingForPanel.css'

const SNOOZE_DAYS = 2

const DEFAULT_API = {
    listWaiting,
    snoozeWaiting,
    resolveWaiting,
    deleteWaiting,
}

// Sent messages still waiting for a reply, split into overdue and waiting.
// onNudge(item) lets the host open a follow-up compose for the message;
// onOpen(item) lets it show the original sent message.
export default function WaitingForPanel({
    accountId,
    api = DEFAULT_API,
    onNudge,
    onOpen,
    onChanged,
    refreshKey = 0,
}) {
    const { t } = useTranslation()
    const [items, setItems] = useState([])
    const [loading, setLoading] = useState(true)
    const [busyId, setBusyId] = useState(null)
    const [error, setError] = useState('')
    const [nowMs, setNowMs] = useState(() => Date.now())

    const load = useCallback(async () => {
        if (!accountId) {
            setItems([])
            setLoading(false)
            return
        }
        setLoading(true)
        try {
            setItems(await api.listWaiting(accountId))
            setNowMs(Date.now())
            setError('')
        } catch (err) {
            console.warn('[WaitingForPanel] Failed to load waiting items:', err)
            setError(err?.message || t('Could not load messages waiting for a reply.'))
        } finally {
            setLoading(false)
        }
    }, [accountId, api, t])

    useEffect(() => {
        void load()
    }, [load, refreshKey])

    const runAction = async (item, action, failure) => {
        if (!accountId || busyId) return
        setBusyId(item.id)
        setError('')
        try {
            const updated = await action()
            setItems((prev) =>
                updated && updated.status !== 'resolved'
                    ? prev.map((entry) => (entry.id === item.id ? updated : entry))
                    : prev.filter((entry) => entry.id !== item.id),
            )
            setNowMs(Date.now())
            onChanged?.()
        } catch (err) {
            console.warn('[WaitingForPanel] Action failed:', err)
            setError(err?.message || failure)
        } finally {
            setBusyId(null)
        }
    }

    const handleSnooze = (item) =>
        runAction(item, () => api.snoozeWaiting(accountId, item.id, SNOOZE_DAYS), t('Could not snooze this reminder.'))
    const handleResolve = (item) =>
        runAction(item, () => api.resolveWaiting(accountId, item.id), t('Could not mark this message resolved.'))
    const handleRemove = (item) =>
        runAction(item, () => api.deleteWaiting(accountId, item.id), t('Could not stop tracking this message.'))

    const { overdue, waiting } = groupWaiting(items, nowMs)

    const renderItem = (item, isOverdue) => {
        const days = daysWaiting(item, nowMs)
        const isBusy = busyId === item.id
        const subject = item.subject || t('(no subject)')
        return (
            <li key={item.id} className={`waiting-panel__item${isOverdue ? ' is-overdue' : ''}`}>
                <div className="waiting-panel__meta">
                    {typeof onOpen === 'function' ? (
                        <button
                            type="button"
                            className="waiting-panel__subject waiting-panel__subject--link"
                            onClick={() => onOpen(item)}
                            title={subject}
                        >
                            {subject}
                        </button>
                    ) : (
                        <strong className="waiting-panel__subject" title={subject}>
                            {subject}
                        </strong>
                    )}
                    {item.recipients && (
                        <span className="waiting-panel__recipients" title={item.recipients}>
                            {item.recipients}
                        </span>
                    )}
                </div>
                <span
                    className={`waiting-panel__badge${isOverdue ? ' waiting-panel__badge--overdue' : ''}`}
                    title={t('Days waiting')}
                >
                    {t('{{count}} days waiting', { count: days, defaultValue: `${days}d` })}
                </span>
                <div className="waiting-panel__actions">
                    {typeof onNudge === 'function' && (
                        <button
                            type="button"
                            className="waiting-panel__btn waiting-panel__btn--primary"
                            disabled={isBusy}
                            onClick={() => onNudge(item)}
                        >
                            {t('Nudge / Follow up')}
                        </button>
                    )}
                    <button
                        type="button"
                        className="waiting-panel__btn"
                        disabled={isBusy}
                        onClick={() => void handleSnooze(item)}
                    >
                        {t('Snooze +2d')}
                    </button>
                    <button
                        type="button"
                        className="waiting-panel__btn"
                        disabled={isBusy}
                        onClick={() => void handleResolve(item)}
                    >
                        {t('Mark Resolved')}
                    </button>
                    <button
                        type="button"
                        className="waiting-panel__btn waiting-panel__btn--quiet"
                        disabled={isBusy}
                        onClick={() => void handleRemove(item)}
                        aria-label={t('Stop tracking')}
                        title={t('Stop tracking')}
                    >
                        ×
                    </button>
                </div>
            </li>
        )
    }

    const renderGroup = (key, title, list, isOverdue) =>
        list.length > 0 && (
            <section className="waiting-panel__group" aria-labelledby={`waiting-panel-${key}`}>
                <h3 id={`waiting-panel-${key}`} className="waiting-panel__heading">
                    {title}
                    <span className="waiting-panel__count">{list.length}</span>
                </h3>
                <ul className="waiting-panel__list">{list.map((item) => renderItem(item, isOverdue))}</ul>
            </section>
        )

    const isEmpty = !overdue.length && !waiting.length

    return (
        <div className="waiting-panel" aria-label={t('Waiting for reply')} aria-busy={loading}>
            <header className="waiting-panel__header">
                <h2 className="waiting-panel__title">{t('Waiting for reply')}</h2>
                <button
                    type="button"
                    className="waiting-panel__btn waiting-panel__btn--quiet"
                    disabled={loading}
                    onClick={() => void load()}
                >
                    {t('Refresh')}
                </button>
            </header>

            {error && (
                <EmptyState
                    compact
                    variant="error"
                    title={t('Something went wrong')}
                    description={error}
                    actionLabel={t('Try again')}
                    onAction={() => void load()}
                />
            )}

            {!error && isEmpty && !loading && (
                <EmptyState
                    compact
                    title={t('No replies pending')}
                    description={t('Mark a sent message as waiting for a reply to track it here.')}
                />
            )}

            {renderGroup('overdue', t('Overdue'), overdue, true)}
            {renderGroup('waiting', t('Waiting'), waiting, false)}
        </div>
    )
}
