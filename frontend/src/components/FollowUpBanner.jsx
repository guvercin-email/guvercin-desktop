import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    deleteFollowUp,
    listFollowUps,
    muteThread,
    saveFollowUp,
    setFollowUpStatus,
} from '../utils/followupsApi.js'
import './FollowUpBanner.css'

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000

const DEFAULT_API = {
    listFollowUps,
    saveFollowUp,
    setFollowUpStatus,
    deleteFollowUp,
    muteThread,
}

export function buildThreeDayReminderPayload(mail, nowMs = Date.now()) {
    return {
        messageId: String(mail?.message_id || mail?.messageId || mail?.id || ''),
        subject: String(mail?.subject || ''),
        recipient: String(mail?.recipient_to || mail?.address || mail?.recipient || ''),
        dueAtMs: nowMs + THREE_DAYS_MS,
    }
}

/**
 * Whether a saved reminder belongs to this message. Reminders created without a
 * Message-ID carry the uid instead, which repeats across folders, so those must
 * also agree on the subject.
 */
export function followUpMatchesMail(item, mail) {
    const key = String(item?.message_id || '')
    if (!key || !mail) return false
    const messageId = String(mail.message_id || mail.messageId || '')
    if (messageId && key === messageId) return true
    return key === String(mail.id ?? '') && String(item.subject || '') === String(mail.subject || '')
}

export default function FollowUpBanner({
    accountId,
    activeMail = null,
    threadKey = '',
    showQuickActions = true,
    api = DEFAULT_API,
    onChanged,
}) {
    const { t, i18n } = useTranslation()
    const dueFormatter = useMemo(() => {
        try {
            return new Intl.DateTimeFormat(i18n.language || undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
        } catch {
            return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
        }
    }, [i18n.language])
    const [items, setItems] = useState([])
    const [busyId, setBusyId] = useState(null)
    const [quickBusy, setQuickBusy] = useState(false)
    const [statusMessage, setStatusMessage] = useState('')
    const [error, setError] = useState('')
    const [nowMs, setNowMs] = useState(() => Date.now())

    const load = useCallback(async () => {
        if (!accountId) {
            setItems([])
            return
        }
        try {
            const list = await api.listFollowUps(accountId)
            const pending = (Array.isArray(list) ? list : []).filter(
                (entry) => entry && entry.status !== 'completed',
            )
            setItems(pending)
            setNowMs(Date.now())
            setError('')
        } catch (err) {
            console.warn('[FollowUpBanner] Failed to load follow-ups:', err)
            setError(err?.message || t('Could not load follow-up reminders.'))
        }
    }, [accountId, api, t])

    useEffect(() => {
        void load()
    }, [load])

    const handleMarkDone = async (item) => {
        if (!accountId || !item?.id || busyId) return
        setBusyId(item.id)
        setError('')
        try {
            await api.setFollowUpStatus(accountId, item.id, 'completed')
            setItems((prev) => prev.filter((entry) => entry.id !== item.id))
            onChanged?.()
        } catch (err) {
            console.warn('[FollowUpBanner] Failed to mark follow-up done:', err)
            setError(err?.message || t('Could not update follow-up reminder.'))
        } finally {
            setBusyId(null)
        }
    }

    const handleDismiss = async (item) => {
        if (!accountId || !item?.id || busyId) return
        setBusyId(item.id)
        setError('')
        try {
            await api.deleteFollowUp(accountId, item.id)
            setItems((prev) => prev.filter((entry) => entry.id !== item.id))
            onChanged?.()
        } catch (err) {
            console.warn('[FollowUpBanner] Failed to dismiss follow-up:', err)
            setError(err?.message || t('Could not dismiss follow-up reminder.'))
        } finally {
            setBusyId(null)
        }
    }

    const handleRemindThreeDays = async () => {
        if (!accountId || !activeMail || quickBusy) return
        const payload = buildThreeDayReminderPayload(activeMail)
        if (!payload.messageId) return
        setQuickBusy(true)
        setError('')
        try {
            await api.saveFollowUp(accountId, payload)
            setStatusMessage(t('Follow-up reminder set for 3 days.'))
            await load()
            onChanged?.()
        } catch (err) {
            console.warn('[FollowUpBanner] Failed to create follow-up reminder:', err)
            setError(err?.message || t('Could not save follow-up reminder.'))
        } finally {
            setQuickBusy(false)
        }
    }

    const handleMuteThread = async () => {
        if (!accountId || !threadKey || quickBusy) return
        setQuickBusy(true)
        setError('')
        try {
            await api.muteThread(accountId, threadKey)
            setStatusMessage(t('Thread muted.'))
            onChanged?.()
        } catch (err) {
            console.warn('[FollowUpBanner] Failed to mute thread:', err)
            setError(err?.message || t('Could not mute thread.'))
        } finally {
            setQuickBusy(false)
        }
    }

    // Next to an open message only that message's reminders are relevant.
    const visibleItems = activeMail ? items.filter((item) => followUpMatchesMail(item, activeMail)) : items
    const hasQuickActions = Boolean(showQuickActions && accountId && (activeMail || threadKey))
    if (!visibleItems.length && !hasQuickActions && !error && !statusMessage) {
        return null
    }

    return (
        <section className="followup-banner" aria-label={t('Follow-up reminders')}>
            {error && (
                <p className="followup-banner__error" role="alert">
                    {error}
                </p>
            )}
            {statusMessage && (
                <p className="followup-banner__status" role="status">
                    {statusMessage}
                </p>
            )}

            {visibleItems.length > 0 && (
                <ul className="followup-banner__list">
                    {visibleItems.map((item) => {
                        const isDue = Number(item.due_at_ms) > 0 && Number(item.due_at_ms) <= nowMs
                        const isBusy = busyId === item.id
                        return (
                            <li
                                key={item.id}
                                className={`followup-banner__item${isDue ? ' is-due' : ''}`}
                            >
                                <div className="followup-banner__meta">
                                    <span className="followup-banner__when">
                                        <span className="followup-banner__tag">{t(isDue ? 'Overdue' : 'Reminder')}</span>
                                        {Number(item.due_at_ms) > 0 && (
                                            <time className="followup-banner__due" dateTime={new Date(Number(item.due_at_ms)).toISOString()}>
                                                {dueFormatter.format(Number(item.due_at_ms))}
                                            </time>
                                        )}
                                    </span>
                                    <strong className="followup-banner__subject" dir="auto">
                                        {item.subject || t('(no subject)')}
                                    </strong>
                                    {/* Next to the open message its own recipient is noise. */}
                                    {item.recipient && !activeMail && (
                                        <span className="followup-banner__recipient">
                                            {item.recipient}
                                        </span>
                                    )}
                                </div>
                                <div className="followup-banner__actions">
                                    <button
                                        type="button"
                                        className="followup-banner__btn followup-banner__btn--primary"
                                        disabled={isBusy}
                                        onClick={() => void handleMarkDone(item)}
                                    >
                                        {t('Mark Done')}
                                    </button>
                                    <button
                                        type="button"
                                        className="followup-banner__btn"
                                        disabled={isBusy}
                                        onClick={() => void handleDismiss(item)}
                                    >
                                        {t('Dismiss')}
                                    </button>
                                </div>
                            </li>
                        )
                    })}
                </ul>
            )}

            {hasQuickActions && (
                <div className="followup-banner__quick">
                    {activeMail && (
                        <button
                            type="button"
                            className="followup-banner__btn"
                            disabled={quickBusy}
                            onClick={() => void handleRemindThreeDays()}
                        >
                            {t('Remind me in 3 days')}
                        </button>
                    )}
                    {threadKey && (
                        <button
                            type="button"
                            className="followup-banner__btn"
                            disabled={quickBusy}
                            onClick={() => void handleMuteThread()}
                        >
                            {t('Mute Thread')}
                        </button>
                    )}
                </div>
            )}
        </section>
    )
}
