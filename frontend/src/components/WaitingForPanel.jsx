import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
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
// A host dialog that already shows the title passes `actionsTarget` (an element
// in its own header): the panel then drops its header row and renders Refresh
// there instead, so the dialog has no empty strip under its title.
export default function WaitingForPanel(props) {
    return <AccountWaitingPanel key={props.accountId} {...props} />
}

function AccountWaitingPanel({
    accountId,
    api = DEFAULT_API,
    onNudge,
    onOpen,
    onChanged,
    refreshKey = 0,
    actionsTarget,
}) {
    const { t } = useTranslation()
    const [items, setItems] = useState([])
    const [loading, setLoading] = useState(true)
    const [busyId, setBusyId] = useState(null)
    const [error, setError] = useState('')
    const [nowMs, setNowMs] = useState(() => Date.now())

    const loadRef = useRef(null)
    const actionRef = useRef(null)
    const refreshPendingRef = useRef(false)

    useLayoutEffect(() => () => {
        loadRef.current?.abort()
        actionRef.current?.abort()
    }, [])

    const load = useCallback(async () => {
        if (!accountId) {
            setLoading(false)
            return
        }
        if (actionRef.current) {
            refreshPendingRef.current = true
            return
        }
        loadRef.current?.abort()
        const controller = new AbortController()
        loadRef.current = controller
        setLoading(true)
        try {
            const nextItems = await api.listWaiting(accountId, undefined, { signal: controller.signal })
            if (controller.signal.aborted) return
            setItems(nextItems)
            setNowMs(Date.now())
            setError('')
        } catch (err) {
            if (controller.signal.aborted) return
            console.warn('[WaitingForPanel] Failed to load waiting items:', err)
            setError(err?.message || t('Could not load messages waiting for a reply.'))
        } finally {
            if (!controller.signal.aborted) setLoading(false)
        }
    }, [accountId, api, t])

    useEffect(() => {
        void load()
        return () => loadRef.current?.abort()
    }, [load, refreshKey])

    const runAction = async (item, action, failure) => {
        if (!accountId || actionRef.current) return
        const controller = new AbortController()
        actionRef.current = controller
        loadRef.current?.abort()
        setLoading(false)
        setBusyId(item.id)
        setError('')
        try {
            const updated = await action({ signal: controller.signal })
            if (controller.signal.aborted) return
            setItems((prev) =>
                updated && updated.status !== 'resolved'
                    ? prev.map((entry) => (entry.id === item.id ? updated : entry))
                    : prev.filter((entry) => entry.id !== item.id),
            )
            setNowMs(Date.now())
            onChanged?.()
        } catch (err) {
            if (controller.signal.aborted) return
            console.warn('[WaitingForPanel] Action failed:', err)
            setError(err?.message || failure)
        } finally {
            if (!controller.signal.aborted) {
                actionRef.current = null
                setBusyId(null)
                if (refreshPendingRef.current) {
                    refreshPendingRef.current = false
                    void load()
                }
            }
        }
    }

    const handleSnooze = (item) =>
        runAction(item, (options) => api.snoozeWaiting(accountId, item.id, SNOOZE_DAYS, options), t('Could not snooze this reminder.'))
    const handleResolve = (item) =>
        runAction(item, (options) => api.resolveWaiting(accountId, item.id, options), t('Could not mark this message resolved.'))
    const handleRemove = (item) =>
        runAction(item, (options) => api.deleteWaiting(accountId, item.id, options), t('Could not stop tracking this message.'))

    const { overdue, waiting } = groupWaiting(items, nowMs)

    const renderItem = (item, isOverdue) => {
        const days = daysWaiting(item, nowMs)
        const isBusy = busyId !== null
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

    const refreshButton = (
        <button
            type="button"
            className="waiting-panel__btn waiting-panel__btn--quiet"
            disabled={loading || busyId !== null}
            onClick={() => void load()}
        >
            {t('Refresh')}
        </button>
    )

    return (
        <div className="waiting-panel" role="region" aria-label={t('Waiting for reply')} aria-busy={loading}>
            {actionsTarget !== undefined
                ? actionsTarget && createPortal(refreshButton, actionsTarget)
                : (
                    <header className="waiting-panel__header">
                        <h2 className="waiting-panel__title">{t('Waiting for reply')}</h2>
                        {refreshButton}
                    </header>
                )}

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
