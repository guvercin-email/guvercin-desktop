import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
    HOUR_MS,
    QUEUE_ACTIONS,
    QUEUE_GROUPS,
    VALIDATION_REASONS,
    applyQueueAction,
    buildSendPresets,
    detectOfflineQueueRisk,
    formatTzOffset,
    formatWallDateTime,
    fromDateTimeLocalValue,
    getItemScheduledMs,
    isItemPaused,
    normalizeTzOffsetMin,
    sortAndGroupScheduledQueue,
    toDateTimeLocalValue,
    validateScheduledTime,
} from '../utils/scheduledSendManager.js'
import './ScheduledSendDrawer.css'

const GROUP_SECTIONS = [
    { key: QUEUE_GROUPS.DUE_NOW, label: 'Due now', tone: 'warning' },
    { key: QUEUE_GROUPS.UPCOMING_TODAY, label: 'Today', tone: 'accent' },
    { key: QUEUE_GROUPS.UPCOMING_WEEK, label: 'This week', tone: 'neutral' },
    { key: QUEUE_GROUPS.LATER, label: 'Later', tone: 'neutral' },
]

function formatRecipients(item) {
    if (!item) return ''
    if (typeof item.recipients === 'string' && item.recipients.trim()) return item.recipients.trim()
    if (Array.isArray(item.to)) {
        return item.to.filter(Boolean).join(', ')
    }
    if (typeof item.to === 'string' && item.to.trim()) return item.to.trim()
    return ''
}

function validationErrorText(reason, t) {
    switch (reason) {
        case VALIDATION_REASONS.IN_PAST:
            return t('Scheduled time must be in the future.')
        case VALIDATION_REASONS.TOO_SOON:
            return t('Scheduled time must be at least 1 minute from now.')
        case VALIDATION_REASONS.TOO_FAR:
            return t('Scheduled time cannot be more than 365 days ahead.')
        default:
            return t('Please choose a valid date and time.')
    }
}

function offlineRiskMessage(risk, t) {
    if (!risk || !risk.hasRisk) return ''
    switch (risk.reason) {
        case 'offline_with_overdue':
            return t(
                'You are offline with {{count}} overdue message(s). Keep guvercin open and reconnect to dispatch local queued mail.',
                { count: risk.overdueCount },
            )
        case 'offline_with_queue':
            return t(
                'You are offline. guvercin must be open and online to dispatch {{count}} local scheduled message(s).',
                { count: risk.offlineAtRiskCount },
            )
        case 'overdue_pending':
            return t(
                '{{count}} scheduled message(s) are overdue. Keep guvercin open and online to dispatch local queued mail.',
                { count: risk.overdueCount },
            )
        case 'scheduled_while_offline':
            return t(
                '{{count}} message(s) were scheduled while offline. Keep guvercin open and online to dispatch local queued mail.',
                { count: risk.offlineAtRiskCount },
            )
        default:
            return t('Keep guvercin open and online to dispatch local queued mail.')
    }
}

function itemBadgeInfo(item, isOverdue, t) {
    const status = String(item?.status ?? '').trim().toLowerCase()
    if (status === 'sending') return { label: t('Sending'), tone: 'info' }
    if (isItemPaused(item)) return { label: t('Paused'), tone: 'neutral' }
    if (isOverdue || status === 'due_now' || status === 'pending_retry' || status === 'failed') {
        return { label: t('Due now'), tone: 'warning' }
    }
    if (item?.scheduledWhileOffline || status === 'offline_pending') {
        return { label: t('Scheduled offline'), tone: 'warning' }
    }
    return { label: t('Scheduled'), tone: 'accent' }
}

export default function ScheduledSendDrawer({
    open = true,
    items = [],
    isOnline = true,
    nowMs: controlledNowMs = null,
    userTzOffsetMin,
    recipientTzOffsetMin = null,
    onAction,
    onReschedule,
    onSendNow,
    onCancelToDraft,
    onTogglePause,
    onClose,
    mode = 'drawer',
}) {
    const { t } = useTranslation()
    const baseId = useId()
    const titleId = `${baseId}-title`
    const descId = `${baseId}-desc`
    const drawerRef = useRef(null)
    const closeRef = useRef(null)

    const [clockNowMs, setClockNowMs] = useState(() => Date.now())
    const [editingId, setEditingId] = useState(null)
    const [customDateTime, setCustomDateTime] = useState('')
    const [validationError, setValidationError] = useState('')
    const [statusAnnouncement, setStatusAnnouncement] = useState('')

    const nowMs = Number.isFinite(controlledNowMs) ? controlledNowMs : clockNowMs
    const resolvedUserTz = useMemo(() => {
        if (userTzOffsetMin !== undefined && userTzOffsetMin !== null) {
            return normalizeTzOffsetMin(userTzOffsetMin, 0)
        }
        return normalizeTzOffsetMin(-new Date(nowMs).getTimezoneOffset(), 0)
    }, [userTzOffsetMin, nowMs])

    const resolvedDefaultRecipientTz = useMemo(
        () => (recipientTzOffsetMin === null || recipientTzOffsetMin === undefined
            ? null
            : normalizeTzOffsetMin(recipientTzOffsetMin, null)),
        [recipientTzOffsetMin],
    )

    const closeOnEscape = useEffectEvent(() => onClose?.())

    useLayoutEffect(() => {
        if (!open || mode !== 'drawer' || !drawerRef.current) return undefined
        const release = createFocusTrap(drawerRef.current, { onEscape: onClose ? closeOnEscape : undefined })
        if (closeRef.current) closeRef.current.focus()
        return release
    }, [open, mode, onClose])

    useEffect(() => {
        if (!open || Number.isFinite(controlledNowMs)) return undefined
        const timer = window.setInterval(() => setClockNowMs(Date.now()), 30_000)
        return () => window.clearInterval(timer)
    }, [open, controlledNowMs])

    const safeItems = useMemo(() => (Array.isArray(items) ? items : []), [items])

    const grouped = useMemo(
        () => sortAndGroupScheduledQueue(safeItems, nowMs, resolvedUserTz),
        [safeItems, nowMs, resolvedUserTz],
    )

    const totalCount = useMemo(
        () =>
            grouped.due_now.length +
            grouped.upcoming_today.length +
            grouped.upcoming_week.length +
            grouped.later.length,
        [grouped],
    )

    const offlineRisk = useMemo(
        () => detectOfflineQueueRisk(safeItems, isOnline, nowMs),
        [safeItems, isOnline, nowMs],
    )

    if (!open) return null

    const dispatchQueueAction = (item, action, payload = {}, announcement = '') => {
        const nextItems = applyQueueAction(safeItems, item.id, action, { ...payload, nowMs })
        onAction?.({ id: item.id, action, payload: { ...payload, nowMs }, nextItems, item })

        if (action === QUEUE_ACTIONS.RESCHEDULE) {
            onReschedule?.(item, payload.scheduledAt, nextItems)
        } else if (action === QUEUE_ACTIONS.SEND_NOW) {
            onSendNow?.(item, nextItems)
        } else if (action === QUEUE_ACTIONS.CANCEL_TO_DRAFT) {
            onCancelToDraft?.(item, nextItems)
        } else if (action === QUEUE_ACTIONS.PAUSE || action === QUEUE_ACTIONS.RESUME) {
            onTogglePause?.(item, action === QUEUE_ACTIONS.PAUSE, nextItems)
        }

        if (announcement) setStatusAnnouncement(announcement)
    }

    const openRescheduleEditor = (item) => {
        if (editingId === item.id) {
            setEditingId(null)
            setCustomDateTime('')
            setValidationError('')
            return
        }
        const currentMs = getItemScheduledMs(item)
        const seedMs = currentMs !== null && currentMs > nowMs ? currentMs : nowMs + HOUR_MS
        setEditingId(item.id)
        setCustomDateTime(toDateTimeLocalValue(seedMs, resolvedUserTz))
        setValidationError('')
    }

    const handleApplyPreset = (item, preset) => {
        const check = validateScheduledTime(preset.targetMs, nowMs)
        if (!check.valid) {
            setValidationError(validationErrorText(check.reason, t))
            return
        }
        setValidationError('')
        setEditingId(null)
        setCustomDateTime('')
        dispatchQueueAction(
            item,
            QUEUE_ACTIONS.RESCHEDULE,
            { scheduledAt: preset.targetMs, tzOffsetMin: preset.tzOffsetMin },
            t('Rescheduled to {{time}}.', { time: formatWallDateTime(preset.targetMs, resolvedUserTz) }),
        )
    }

    const handleApplyCustomTime = (item, event) => {
        event.preventDefault()
        const parsedMs = fromDateTimeLocalValue(customDateTime, resolvedUserTz)
        const check = validateScheduledTime(parsedMs, nowMs)
        if (!check.valid) {
            setValidationError(validationErrorText(check.reason, t))
            return
        }
        setValidationError('')
        setEditingId(null)
        setCustomDateTime('')
        dispatchQueueAction(
            item,
            QUEUE_ACTIONS.RESCHEDULE,
            { scheduledAt: parsedMs, tzOffsetMin: resolvedUserTz },
            t('Rescheduled to {{time}}.', { time: formatWallDateTime(parsedMs, resolvedUserTz) }),
        )
    }

    const handleSendNow = (item) => {
        if (!isOnline) return
        if (editingId === item.id) setEditingId(null)
        dispatchQueueAction(item, QUEUE_ACTIONS.SEND_NOW, {}, t('Queued for immediate send.'))
    }

    const handleCancelToDraft = (item) => {
        if (editingId === item.id) setEditingId(null)
        dispatchQueueAction(item, QUEUE_ACTIONS.CANCEL_TO_DRAFT, {}, t('Moved message back to drafts.'))
    }

    const handleTogglePause = (item) => {
        const paused = isItemPaused(item)
        const action = paused ? QUEUE_ACTIONS.RESUME : QUEUE_ACTIONS.PAUSE
        dispatchQueueAction(
            item,
            action,
            {},
            paused ? t('Scheduled send resumed.') : t('Scheduled send paused.'),
        )
    }

    const drawerContent = (
        <aside
            ref={drawerRef}
            className={`scheduled-send-drawer scheduled-send-drawer--${mode}`}
            role={mode === 'drawer' ? 'dialog' : 'region'}
            aria-modal={mode === 'drawer' ? 'true' : undefined}
            aria-labelledby={titleId}
            aria-describedby={descId}
        >
            <header className="scheduled-send-drawer__header">
                <div className="scheduled-send-drawer__title-block">
                    <div className="scheduled-send-drawer__title-row">
                        <h2 id={titleId} className="scheduled-send-drawer__title">
                            {t('Scheduled send queue')}
                        </h2>
                        <span className="scheduled-send-drawer__count-badge">
                            <span className="scheduled-send-drawer__sr-only">
                                {t('Total scheduled messages')}:{' '}
                            </span>
                            {totalCount}
                        </span>
                    </div>
                    <p id={descId} className="scheduled-send-drawer__subtitle">
                        {t('Local queue managed on this device by guvercin.')}
                    </p>
                </div>
                <div className="scheduled-send-drawer__header-controls">
                    <span className="scheduled-send-drawer__tz-pill" title={t('Local time zone')}>
                        {formatTzOffset(resolvedUserTz)}
                    </span>
                    {onClose && (
                        <button
                            ref={closeRef}
                            type="button"
                            className="scheduled-send-drawer__close-btn"
                            onClick={onClose}
                            aria-label={t('Close')}
                        >
                            <span aria-hidden="true">×</span>
                        </button>
                    )}
                </div>
            </header>

            {offlineRisk.hasRisk && (
                <div className="scheduled-send-drawer__banner scheduled-send-drawer__banner--warning" role="alert">
                    <strong>{t('Local dispatch notice')}:</strong>{' '}
                    <span>{offlineRiskMessage(offlineRisk, t)}</span>
                </div>
            )}

            {!offlineRisk.hasRisk && offlineRisk.requiresAppOpenNotice && (
                <p className="scheduled-send-drawer__banner scheduled-send-drawer__banner--info" role="note">
                    {t('guvercin must be open and online at the scheduled time to dispatch local queued mail.')}
                </p>
            )}

            <p className="scheduled-send-drawer__sr-only" role="status" aria-live="polite" aria-atomic="true">
                {statusAnnouncement}
            </p>

            <div className="scheduled-send-drawer__body">
                {totalCount === 0 ? (
                    <div className="scheduled-send-drawer__empty">
                        <p className="scheduled-send-drawer__empty-title">{t('No scheduled messages')}</p>
                        <p className="scheduled-send-drawer__empty-desc">
                            {t('Messages you schedule for later will appear here.')}
                        </p>
                    </div>
                ) : (
                    GROUP_SECTIONS.map(({ key, label, tone }) => {
                        const groupItems = grouped[key]
                        if (groupItems.length === 0) return null
                        const groupHeadingId = `${baseId}-group-${key}`

                        return (
                            <section
                                key={key}
                                className="scheduled-send-drawer__group"
                                aria-labelledby={groupHeadingId}
                            >
                                <div className="scheduled-send-drawer__group-head">
                                    <h3 id={groupHeadingId} className="scheduled-send-drawer__group-title">
                                        {t(label)}
                                    </h3>
                                    <span
                                        className={`scheduled-send-drawer__group-count scheduled-send-drawer__group-count--${tone}`}
                                    >
                                        {groupItems.length}
                                    </span>
                                </div>

                                <ul className="scheduled-send-drawer__list">
                                    {groupItems.map((item) => {
                                        const scheduledMs = getItemScheduledMs(item)
                                        const paused = isItemPaused(item)
                                        const isSending = String(item.status ?? '').toLowerCase() === 'sending'
                                        const isOverdue = !paused && scheduledMs !== null && scheduledMs <= nowMs
                                        const badge = itemBadgeInfo(item, isOverdue, t)
                                        const recipients = formatRecipients(item)
                                        const isEditing = editingId === item.id
                                        const itemRecipientTz =
                                            item.recipientTzOffsetMin !== undefined && item.recipientTzOffsetMin !== null
                                                ? normalizeTzOffsetMin(item.recipientTzOffsetMin, null)
                                                : resolvedDefaultRecipientTz
                                        const presets = isEditing
                                            ? buildSendPresets(nowMs, resolvedUserTz, itemRecipientTz)
                                            : []
                                        const pickerId = `${baseId}-picker-${item.id}`
                                        const errorId = `${baseId}-error-${item.id}`

                                        return (
                                            <li
                                                key={item.id}
                                                className={`scheduled-send-drawer__card scheduled-send-drawer__card--${badge.tone}`}
                                            >
                                                <div className="scheduled-send-drawer__card-head">
                                                    <div className="scheduled-send-drawer__identity">
                                                        <strong className="scheduled-send-drawer__subject" dir="auto">
                                                            {item.subject || t('(no subject)')}
                                                        </strong>
                                                        {recipients && (
                                                            <span className="scheduled-send-drawer__recipients" dir="auto">
                                                                {recipients}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <span
                                                        className={`scheduled-send-drawer__badge scheduled-send-drawer__badge--${badge.tone}`}
                                                    >
                                                        {badge.label}
                                                    </span>
                                                </div>

                                                <div className="scheduled-send-drawer__meta">
                                                    {scheduledMs !== null && (
                                                        <span className="scheduled-send-drawer__time">
                                                            {t('Scheduled')}:{' '}
                                                            <time dateTime={new Date(scheduledMs).toISOString()}>
                                                                {formatWallDateTime(scheduledMs, resolvedUserTz)}
                                                            </time>{' '}
                                                            ({formatTzOffset(resolvedUserTz)})
                                                        </span>
                                                    )}
                                                    {scheduledMs !== null &&
                                                        itemRecipientTz !== null &&
                                                        itemRecipientTz !== resolvedUserTz && (
                                                            <span className="scheduled-send-drawer__recipient-time">
                                                                {t('Recipient local time')}:{' '}
                                                                {formatWallDateTime(scheduledMs, itemRecipientTz)} (
                                                                {formatTzOffset(itemRecipientTz)})
                                                            </span>
                                                        )}
                                                </div>

                                                {item.lastError && (
                                                    <p className="scheduled-send-drawer__item-error" role="note">
                                                        {item.lastError}
                                                    </p>
                                                )}

                                                <div className="scheduled-send-drawer__actions">
                                                    <button
                                                        type="button"
                                                        className="scheduled-send-drawer__btn scheduled-send-drawer__btn--primary"
                                                        disabled={!isOnline || isSending}
                                                        title={!isOnline ? t('Reconnect to send now') : undefined}
                                                        onClick={() => handleSendNow(item)}
                                                    >
                                                        {t('Send now')}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="scheduled-send-drawer__btn"
                                                        disabled={isSending}
                                                        aria-expanded={isEditing}
                                                        onClick={() => openRescheduleEditor(item)}
                                                    >
                                                        {t('Reschedule')}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="scheduled-send-drawer__btn"
                                                        disabled={isSending}
                                                        aria-pressed={paused}
                                                        onClick={() => handleTogglePause(item)}
                                                    >
                                                        {paused ? t('Resume') : t('Pause')}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="scheduled-send-drawer__btn scheduled-send-drawer__btn--danger"
                                                        disabled={isSending}
                                                        onClick={() => handleCancelToDraft(item)}
                                                    >
                                                        {t('Move to drafts')}
                                                    </button>
                                                </div>

                                                {isEditing && (
                                                    <div className="scheduled-send-drawer__reschedule">
                                                        <div
                                                            className="scheduled-send-drawer__presets"
                                                            role="group"
                                                            aria-label={t('Quick reschedule presets')}
                                                        >
                                                            {presets.map((preset) => (
                                                                <button
                                                                    key={preset.id}
                                                                    type="button"
                                                                    className={`scheduled-send-drawer__preset-pill${
                                                                        preset.isRecipientTz
                                                                            ? ' scheduled-send-drawer__preset-pill--recipient'
                                                                            : ''
                                                                    }`}
                                                                    onClick={() => handleApplyPreset(item, preset)}
                                                                >
                                                                    <span className="scheduled-send-drawer__preset-label">
                                                                        {t(preset.label)}
                                                                    </span>
                                                                    <span className="scheduled-send-drawer__preset-time">
                                                                        {formatWallDateTime(
                                                                            preset.targetMs,
                                                                            preset.tzOffsetMin,
                                                                        )}
                                                                    </span>
                                                                </button>
                                                            ))}
                                                        </div>

                                                        <form
                                                            className="scheduled-send-drawer__custom-form"
                                                            onSubmit={(event) => handleApplyCustomTime(item, event)}
                                                            noValidate
                                                        >
                                                            <label
                                                                htmlFor={pickerId}
                                                                className="scheduled-send-drawer__picker-label"
                                                            >
                                                                {t('Custom date and time')}
                                                            </label>
                                                            <div className="scheduled-send-drawer__picker-row">
                                                                <input
                                                                    id={pickerId}
                                                                    type="datetime-local"
                                                                    className="scheduled-send-drawer__picker-input"
                                                                    value={customDateTime}
                                                                    aria-invalid={Boolean(validationError)}
                                                                    aria-describedby={validationError ? errorId : undefined}
                                                                    onChange={(event) => {
                                                                        setCustomDateTime(event.target.value)
                                                                        if (validationError) setValidationError('')
                                                                    }}
                                                                />
                                                                <button
                                                                    type="submit"
                                                                    className="scheduled-send-drawer__btn scheduled-send-drawer__btn--primary"
                                                                >
                                                                    {t('Apply schedule')}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className="scheduled-send-drawer__btn"
                                                                    onClick={() => {
                                                                        setEditingId(null)
                                                                        setValidationError('')
                                                                    }}
                                                                >
                                                                    {t('Cancel')}
                                                                </button>
                                                            </div>
                                                            {validationError && (
                                                                <p
                                                                    id={errorId}
                                                                    className="scheduled-send-drawer__validation-error"
                                                                    role="alert"
                                                                >
                                                                    {validationError}
                                                                </p>
                                                            )}
                                                        </form>
                                                    </div>
                                                )}
                                            </li>
                                        )
                                    })}
                                </ul>
                            </section>
                        )
                    })
                )}
            </div>
        </aside>
    )

    if (mode === 'panel') return drawerContent

    return (
        <div
            className="scheduled-send-drawer__backdrop"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose?.()
            }}
        >
            {drawerContent}
        </div>
    )
}
