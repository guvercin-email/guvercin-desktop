import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import EmptyState from './common/EmptyState.jsx'
import { openExternalUrl } from '../utils/externalLinks.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
    bulkSenderAction,
    filterSubscriptions,
    listSubscriptions,
    safeUnsubscribeUrl,
    unsubscribeMethod,
    unsubscribeSender,
} from '../utils/subscriptionsApi.js'
import './SubscriptionsModal.css'

const DEFAULT_API = { listSubscriptions, unsubscribeSender, bulkSenderAction, openExternalUrl }

// Where a recorded manual unsubscribe most likely went, for the "Waiting"
// badge's tooltip: the sender's web page, else its mail address.
function recordedHandoff(item) {
    const url = safeUnsubscribeUrl(item.unsubscribe_url) || safeUnsubscribeUrl(item.unsubscribe_mailto)
    if (!url) return { method: 'link', target: '' }
    return url.protocol === 'mailto:' ? { method: 'mailto', target: url.pathname } : { method: 'link', target: url.host }
}

// Newsletter & subscription hub: every mailing-list sender in the local cache,
// with one-click unsubscribe and bulk archive / trash for that sender.
// onOpenMessage({ mailbox, uid }) shows the sender's newest message;
// onChanged() runs after messages were queued to move.
export default function SubscriptionsModal({ open, accountId, ...props }) {
    const [pendingActions] = useState(() => new Map())
    return open && accountId != null && (
        <SubscriptionsDialog key={accountId} accountId={accountId} pendingActions={pendingActions} {...props} />
    )
}

function SubscriptionsDialog({ accountId, onClose, onOpenMessage, onChanged, returnFocusRef, pendingActions, api = DEFAULT_API }) {
    const { t, i18n } = useTranslation()
    const titleId = useId()
    const dialogRef = useRef(null)
    const searchRef = useRef(null)
    const confirmCancelRef = useRef(null)
    const confirmTriggerRef = useRef(null)
    const loadRef = useRef(null)
    const actionRef = useRef(null)
    const [items, setItems] = useState([])
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState('')
    const [allUnreadOnly, setAllUnreadOnly] = useState(false)
    const [query, setQuery] = useState('')
    const [busyAction, setBusyAction] = useState(null)
    // { sender, kind: 'trash' } or { sender, kind: 'link', url }
    const [confirming, setConfirming] = useState(null)
    const [notice, setNotice] = useState(null)
    // Senders whose unsubscribe was handed to a web page or a mail draft in
    // this session: sender address -> { method: 'link' | 'mailto', target }.
    // Only the sender's side can finish those, so they read as waiting rather
    // than as a confirmed one-click unsubscribe.
    const [handoffs, setHandoffs] = useState(() => new Map())

    const closeOnEscape = useEffectEvent(() => onClose?.())
    useLayoutEffect(() => {
        const dialog = dialogRef.current
        const previousFocus = returnFocusRef?.current || dialog.ownerDocument.activeElement
        if (!dialog.open) dialog.showModal?.()
        const releaseTrap = createFocusTrap(dialog, { onEscape: closeOnEscape })
        searchRef.current?.focus({ preventScroll: true })
        return () => {
            loadRef.current?.abort()
            actionRef.current?.abort()
            releaseTrap()
            if (dialog.open) dialog.close?.()
            if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
        }
    }, [returnFocusRef])

    useLayoutEffect(() => {
        if (confirming) confirmCancelRef.current?.focus()
    }, [confirming])

    const load = useCallback(async () => {
        loadRef.current?.abort()
        const controller = new AbortController()
        loadRef.current = controller
        setLoading(true)
        setError('')
        try {
            await pendingActions.get(accountId)
            if (controller.signal.aborted) return
            const next = await api.listSubscriptions(accountId, { signal: controller.signal })
            if (controller.signal.aborted) return
            setItems(next)
        } catch (err) {
            if (controller.signal.aborted) return
            console.warn('[Subscriptions] Failed to load subscriptions:', err)
            setError(err?.message || t('Something went wrong'))
        } finally {
            if (!controller.signal.aborted) {
                loadRef.current = null
                setLoading(false)
            }
        }
    }, [accountId, api, pendingActions, t])

    useEffect(() => {
        void load()
    }, [load])

    const markUnsubscribed = (sender, unsubscribedAt, method) => setItems((prev) => prev.map((item) => (
        item.sender_address === sender
            ? { ...item, unsubscribed_at: unsubscribedAt || new Date().toISOString(), unsubscribed_method: method }
            : item
    )))

    // Keep issued mutations locked until they settle, even if the dialog closes.
    const run = async (item, kind, action) => {
        if (loadRef.current || pendingActions.has(accountId)) return
        const controller = new AbortController()
        let finish
        const pending = new Promise((resolve) => { finish = resolve })
        pendingActions.set(accountId, pending)
        actionRef.current = controller
        const focused = dialogRef.current.ownerDocument.activeElement
        if (dialogRef.current.contains(focused) && focused.matches('button')) {
            searchRef.current?.focus({ preventScroll: true })
        }
        setBusyAction({ sender: item.sender_address, kind })
        setConfirming(null)
        setNotice(null)
        try {
            await action(controller.signal)
        } catch (err) {
            if (controller.signal.aborted) return
            console.warn('[Subscriptions] Action failed:', err)
            setNotice({ variant: 'error', text: err?.message || t('Something went wrong') })
        } finally {
            pendingActions.delete(accountId)
            finish()
            if (!controller.signal.aborted) {
                actionRef.current = null
                setBusyAction(null)
            }
        }
    }

    const handleUnsubscribe = (item, trigger) => run(item, 'unsubscribe', async (signal) => {
        const result = await api.unsubscribeSender(accountId, item.sender_address)
        if (signal.aborted) return
        if (result?.status === 'unsubscribed') {
            markUnsubscribed(item.sender_address, result.unsubscribed_at, 'one_click')
            setNotice({ variant: 'success', text: t('Unsubscribe request accepted.') })
            return
        }
        const url = safeUnsubscribeUrl(result?.url)
        if (result?.status !== 'confirm' || !url) throw new Error(t('Could not unsubscribe.'))
        confirmTriggerRef.current = trigger
        setConfirming({ sender: item.sender_address, kind: 'link', url: url.href })
    })

    const handleOpenLink = (item, href) => run(item, 'unsubscribe', async (signal) => {
        const url = safeUnsubscribeUrl(href)
        if (!url) throw new Error(t('Could not unsubscribe.'))
        await api.openExternalUrl(url.href, { throwOnError: true, preserveUrl: true })
        if (signal.aborted) return
        const result = await api.unsubscribeSender(accountId, item.sender_address, { confirmed: true })
        if (signal.aborted) return
        if (result?.status !== 'unsubscribed') throw new Error(t('Could not unsubscribe.'))
        markUnsubscribed(item.sender_address, result.unsubscribed_at, 'manual')
        const handoff = url.protocol === 'mailto:'
            ? { method: 'mailto', target: url.pathname }
            : { method: 'link', target: url.host }
        setHandoffs((prev) => new Map(prev).set(item.sender_address, handoff))
        setNotice({ variant: 'info', text: t('Waiting'), target: handoff.target })
    })

    const handleBulk = (item, action) => run(item, action, async (signal) => {
        const result = await api.bulkSenderAction(accountId, item.sender_address, action)
        onChanged?.(accountId)
        if (signal.aborted) return
        setNotice({
            variant: 'success',
            text: t('Moved {{count}} messages to {{folder}}', {
                count: Number(result?.queued) || 0,
                folder: result?.destination || '',
            }),
        })
        void load()
    })

    // The UI language, not the resolved catalogue: a locale that falls back to
    // English strings still reads its own dates ("20 كانون الأول 2026").
    const dateFormat = (() => {
        try {
            return new Intl.DateTimeFormat(i18n.language || undefined, { dateStyle: 'medium' })
        } catch {
            return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
        }
    })()
    const formatDate = (value) => {
        const date = new Date(value)
        return Number.isNaN(date.getTime()) ? '' : dateFormat.format(date)
    }

    const matches = filterSubscriptions(items, query)
    const visible = allUnreadOnly ? matches.filter(({ message_count, unread_count }) =>
        Number.isSafeInteger(message_count) && message_count > 0 && unread_count === message_count
    ) : matches
    const actionsLocked = loading || busyAction !== null

    const renderConfirmation = (item) => {
        if (confirming?.sender !== item.sender_address) return null
        const url = confirming.kind === 'link' ? safeUnsubscribeUrl(confirming.url) : null
        const message = confirming.kind === 'trash'
            ? t('Move all messages from {{sender}} to Trash?', { sender: item.sender_name || item.sender_address })
            : t('Open unsubscribe link?')
        return (
            <div className="subs-modal__confirm" role="group" aria-label={message}>
                <span className="subs-modal__confirm-text">
                    {message}
                    {url && <> · <bdi>{url.protocol === 'mailto:' ? url.pathname : url.host}</bdi></>}
                </span>
                <div className="subs-modal__confirm-actions">
                    {confirming.kind === 'trash' ? (
                        <button
                            type="button"
                            className="subs-modal__btn subs-modal__btn--danger"
                            disabled={actionsLocked}
                            onClick={() => void handleBulk(item, 'trash')}
                        >
                            {t('Move to Trash')}
                        </button>
                    ) : (
                        <button
                            type="button"
                            className="subs-modal__btn subs-modal__btn--outline"
                            disabled={actionsLocked}
                            onClick={() => void handleOpenLink(item, confirming.url)}
                        >
                            {t('Open link')}
                        </button>
                    )}
                    <button ref={confirmCancelRef} type="button" className="subs-modal__btn" onClick={() => {
                        confirmTriggerRef.current?.focus()
                        setConfirming(null)
                    }}>
                        {t('Cancel')}
                    </button>
                </div>
            </div>
        )
    }

    const renderItem = (item) => {
        const name = item.sender_name || item.sender_address
        const unread = Number(item.unread_count) || 0
        const count = Number(item.message_count) || 0
        const busy = busyAction?.sender === item.sender_address
        const canUnsubscribe = !item.unsubscribed_at
            && Boolean(safeUnsubscribeUrl(item.unsubscribe_url) || safeUnsubscribeUrl(item.unsubscribe_mailto))
        const canOpen = typeof onOpenMessage === 'function' && item.sample_uid && item.sample_folder
        // A manual unsubscribe stays "Waiting" after the dialog reopens: the
        // backend remembers the method, this session remembers the target.
        const handoff = item.unsubscribed_at
            ? handoffs.get(item.sender_address) ?? (unsubscribeMethod(item) === 'manual' ? recordedHandoff(item) : null)
            : null
        const initial = Array.from(name.trim())[0]?.toLocaleUpperCase(i18n.language || undefined) || '?'
        return (
            <li
                key={item.sender_address}
                className={`subs-modal__item${item.unsubscribed_at ? (handoff ? ' is-pending' : ' is-unsubscribed') : ''}`}
                aria-busy={busy}
            >
                <span className="subs-modal__avatar" aria-hidden="true">{initial}</span>
                <div className="subs-modal__sender">
                    {canOpen ? (
                        <button
                            type="button"
                            className="subs-modal__name subs-modal__name--link"
                            title={name}
                            onClick={() => onOpenMessage({ mailbox: item.sample_folder, uid: item.sample_uid })}
                        >
                            <bdi>{name}</bdi>
                        </button>
                    ) : (
                        <strong className="subs-modal__name" title={name}><bdi>{name}</bdi></strong>
                    )}
                    <bdi className="subs-modal__address" title={item.sender_address}>{item.sender_address}</bdi>
                </div>
                <div className="subs-modal__stats">
                    <span className="subs-modal__count">{t('{{count}} messages', { count })}</span>
                    {unread > 0 && (
                        <span className="subs-modal__badge subs-modal__badge--unread" title={t('Unread')} aria-label={`${t('Unread')}: ${unread}`}>
                            {unread}
                        </span>
                    )}
                    {item.latest_date && (
                        <time className="subs-modal__date" dateTime={item.latest_date}>{formatDate(item.latest_date)}</time>
                    )}
                    {item.unsubscribed_at && (handoff ? (
                        <span
                            className={`subs-modal__badge subs-modal__badge--pending subs-modal__badge--${handoff.method}`}
                            title={handoff.target}
                        >
                            {t('Waiting')}
                        </span>
                    ) : (
                        <span className="subs-modal__badge subs-modal__badge--done" title={formatDate(item.unsubscribed_at)}>
                            {t('Unsubscribed')}
                        </span>
                    ))}
                </div>
                <div className="subs-modal__actions">
                    {canUnsubscribe && (
                        <button
                            type="button"
                            className="subs-modal__btn subs-modal__btn--outline"
                            disabled={actionsLocked}
                            onClick={(event) => void handleUnsubscribe(item, event.currentTarget)}
                        >
                            {busy && busyAction.kind === 'unsubscribe' ? t('Unsubscribing…') : t('Unsubscribe')}
                        </button>
                    )}
                    <button
                        type="button"
                        className="subs-modal__btn"
                        disabled={actionsLocked}
                        onClick={() => void handleBulk(item, 'archive')}
                    >
                        {t('Archive all')}
                    </button>
                    <button
                        type="button"
                        className="subs-modal__btn subs-modal__btn--quiet-danger"
                        disabled={actionsLocked}
                        aria-expanded={confirming?.sender === item.sender_address && confirming.kind === 'trash'}
                        onClick={(event) => {
                            confirmTriggerRef.current = event.currentTarget
                            setConfirming({ sender: item.sender_address, kind: 'trash' })
                        }}
                    >
                        {t('Move to Trash')}
                    </button>
                </div>
                {renderConfirmation(item)}
            </li>
        )
    }

    return (
        <dialog
            ref={dialogRef}
            className="db-outbox-dialog db-sidebar-dialog db-sidebar-dialog--wide subs-modal"
            aria-labelledby={titleId}
            onCancel={(event) => {
                event.preventDefault()
                onClose?.()
            }}
        >
            <div className="db-sidebar-dialog__panel">
                <div className="db-sidebar-dialog__header">
                    <h2 id={titleId} className="db-sidebar-dialog__title">{t('Subscriptions')}</h2>
                    <button
                        type="button"
                        className="db-sidebar-dialog__close"
                        onClick={() => onClose?.()}
                        aria-label={t('Close')}
                        title={t('Close')}
                    >
                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                    </button>
                </div>
                <div className="db-sidebar-dialog__body subs-modal__body">
                    <div className="subs-modal__toolbar">
                        <input
                            ref={searchRef}
                            type="search"
                            className="subs-modal__search"
                            value={query}
                            placeholder={t('Search...')}
                            aria-label={t('Search')}
                            onChange={(event) => {
                                setQuery(event.target.value)
                                setConfirming(null)
                            }}
                        />
                        <span className="subs-modal__summary" aria-live="polite">
                            {t('Subscriptions: {{count}}', { count: visible.length })}
                        </span>
                        <button
                            type="button"
                            className="subs-modal__btn"
                            disabled={loading || actionsLocked}
                            onClick={() => void load()}
                        >
                            {t('Refresh')}
                        </button>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, flexBasis: '100%', minHeight: 24, color: 'var(--c-text-1)' }}>
                            <input type="checkbox" checked={allUnreadOnly} disabled={actionsLocked}
                                onChange={(event) => {
                                    setAllUnreadOnly(event.target.checked)
                                    setConfirming(null)
                                }} />
                            {t('All counted subscription messages unread')}
                        </label>
                    </div>

                    <div className={`subs-modal__notice${notice?.variant ? ` is-${notice.variant}` : ''}`} role="status">
                        {notice?.text}
                        {notice?.target && <> · <bdi>{notice.target}</bdi></>}
                    </div>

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

                    {!error && loading && items.length === 0 && (
                        <EmptyState compact title={t('Loading…')} />
                    )}

                    {!error && !loading && items.length === 0 && (
                        <EmptyState
                            compact
                            title={t('No subscriptions found')}
                            description={t('Newsletters and mailing lists in your downloaded mail appear here.')}
                        />
                    )}

                    {!error && items.length > 0 && visible.length === 0 && (
                        <EmptyState compact title={t('No results')} />
                    )}

                    {!error && visible.length > 0 && (
                        <ul className="subs-modal__list" aria-label={t('Subscriptions')} aria-busy={loading}>
                            {visible.map(renderItem)}
                        </ul>
                    )}
                </div>
            </div>
        </dialog>
    )
}
