import { confirmDialog } from '../utils/dialog.js'
import { notify } from '../utils/notify.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import ComposeMailContent from '../components/ComposeMailContent.jsx'
import ComposeFormatTools from '../components/ComposeFormatTools.jsx'
import { ComposeEditorProvider } from '../context/ComposeEditorContext.jsx'
import {
    COMPOSE_WINDOW_ACK_EVENT,
    bindDetachedComposeAccount,
    buildDraftSavePayload,
    isComposeDraftDirty,
    isComposeDraftModified,
    normalizeComposeDraft,
    closeLinkedDraftEditors,
    rememberDraftMessageContext,
} from '../utils/compose.js'
import { bulkSendConfirmMessage, newComposeSubmissionId, queueComposeSend } from '../utils/composeSend.js'
import { prepareComposeAttachments } from '../utils/composeAttachments.js'
import { clearComposeRecovery, loadComposeRecovery, saveComposeRecovery } from '../utils/composeRecovery.js'
import { ComposeExitDialog } from './dashboard/MailDialogs.jsx'
import { getComposeSettings } from '../utils/composeSettings.js'
import './DashboardPage.css'
import { invoke } from '@tauri-apps/api/core'

function safeParse(json) {
    try {
        return JSON.parse(json)
    } catch {
        return null
    }
}

// The context-menu ("Send with guvercin") attach flow opens this window with no
// account context — the Rust side doesn't know which account is active. All
// windows share the same origin, so the active account persisted in
// localStorage by the main window is readable here. It is read exactly once,
// when the payload loads, and bound to the draft (bindDetachedComposeAccount):
// switching accounts in the main window later must not move this draft.
function getSavedAccount() {
    let id = null
    let email = ''
    try { id = localStorage.getItem('current_account_id') } catch { /* ignore */ }
    try { email = localStorage.getItem('saved_email') || '' } catch { /* ignore */ }
    if (!email) {
        try {
            const form = JSON.parse(localStorage.getItem('saved_account_form') || 'null')
            email = form?.email || ''
        } catch { /* ignore */ }
    }
    return { id: id || null, email }
}

function getDetachedLabelHint() {
    try {
        const hint = typeof window !== 'undefined' ? window.__GUV_DETACHED__ : null
        return typeof hint?.label === 'string' ? hint.label : ''
    } catch {
        return ''
    }
}

export default function DetachedComposeWindow({ initialLabel = '' } = {}) {
    const { t } = useTranslation()
    const [windowLabel, setWindowLabel] = useState(() => initialLabel || getDetachedLabelHint())
    const [data, setData] = useState(null)
    const [baselineDraft, setBaselineDraft] = useState(() => normalizeComposeDraft())
    const [draft, setDraft] = useState(() => normalizeComposeDraft())
    const [sending, setSending] = useState(false)
    const [sent, setSent] = useState(false)
    const [pendingSend, setPendingSend] = useState(null)
    const [noticeNow, setNoticeNow] = useState(() => Date.now())
    const [recoveryStorageNotice, setRecoveryStorageNotice] = useState('')
    const [skippedFiles, setSkippedFiles] = useState([])
    const [exitPromptOpen, setExitPromptOpen] = useState(false)
    const [actionBusy, setActionBusy] = useState(false)
    const sendTimeoutRef = useRef(null)
    const closeTimeoutRef = useRef(null)
    const sendInFlightRef = useRef(false)
    // This window is one compose session: every send attempt, including a
    // retry after a failure, carries the same id.
    const submissionIdRef = useRef('')
    const hasRecoveryRef = useRef(false)

    const allowCloseRef = useRef(false)
    const dataRef = useRef(data)
    const draftRef = useRef(draft)
    const baselineDraftRef = useRef(baselineDraft)
    const sentRef = useRef(sent)
    const recoveryAccountId = data?.accountId
    const forgetRecovery = useCallback(() => {
        hasRecoveryRef.current = false
        void clearComposeRecovery({ accountId: recoveryAccountId, slot: 'detached' })
    }, [recoveryAccountId])

    useEffect(() => { dataRef.current = data }, [data])
    useEffect(() => { draftRef.current = draft }, [draft])
    useEffect(() => { baselineDraftRef.current = baselineDraft }, [baselineDraft])
    useEffect(() => { sentRef.current = sent }, [sent])

    useEffect(() => {
        let active = true
        let unlisten = null
        const setup = async () => {
            try {
                const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
                if (!active) return
                const appWindow = getCurrentWebviewWindow()
                const fn = await appWindow.onCloseRequested((event) => {
                    if (allowCloseRef.current || sentRef.current || dataRef.current?.linkedEditor) return
                    
                    // Always prevent default to take control of the close process
                    event.preventDefault()

                    if (sendInFlightRef.current) return
                    
                    const currentDraft = draftRef.current
                    const currentBaseline = baselineDraftRef.current
                    const currentData = dataRef.current

                    const hasMeaningfulChanges = currentData?.baselineDraft
                        ? isComposeDraftModified(currentDraft, currentBaseline)
                        : isComposeDraftDirty(currentDraft)

                    if (hasMeaningfulChanges) {
                        setExitPromptOpen(true)
                    } else {
                        // No changes, allow closing
                        allowCloseRef.current = true
                        appWindow.close()
                    }
                })
                if (!active) {
                    if (typeof fn === 'function') fn()
                } else {
                    unlisten = fn
                }
            } catch {
                // fallback
            }
        }
        setup()
        
        return () => {
            active = false
            if (typeof unlisten === 'function') unlisten()
        }
    }, [])

    // Bound at load time; never re-read from shared storage on re-render.
    const accountId = data?.accountId ?? null
    const accountEmail = data?.accountEmail || ''

    useEffect(() => {
        document.body.style.padding = '0'
        document.body.style.margin = '0'
        document.body.style.overflow = 'hidden'

        if (windowLabel) {
            return () => {
                document.body.style.padding = ''
                document.body.style.margin = ''
                document.body.style.overflow = ''
            }
        }

        let active = true
        const detect = async () => {
            try {
                const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
                const label = getCurrentWebviewWindow().label
                if (active) setWindowLabel(label)
            } catch {
                /* browser fallback */
            }
        }
        detect()
        return () => {
            active = false
            document.body.style.padding = ''
            document.body.style.margin = ''
            document.body.style.overflow = ''
        }
    }, [windowLabel])

    useEffect(() => {
        if (!windowLabel) return
        let active = true
        const load = async () => {
            let composeData = null
            let fromPayload = false
            try {
                const json = await invoke('get_compose_window_data', { label: windowLabel })
                if (json) {
                    composeData = safeParse(json)
                    fromPayload = Boolean(composeData)
                }
            } catch {
                /* IPC error fallback */
            }

            if (!composeData) {
                const stored = localStorage.getItem(`compose_data_${windowLabel}`)
                if (stored) {
                    composeData = safeParse(stored)
                    fromPayload = Boolean(composeData)
                }
            }

            if (!composeData) {
                const saved = getSavedAccount()
                const defaultDraft = normalizeComposeDraft({ from: saved.email || '' })
                composeData = {
                    accountId: saved.id,
                    accountEmail: saved.email,
                    source: 'new',
                    draft: defaultDraft,
                    baselineDraft: defaultDraft,
                }
            }

            if (active && composeData) {
                // Only top-level files are new system attachments. A draft moved
                // here from another composer already reflects the user's choice.
                const { attachments, ...payload } = composeData
                const hasSystemFiles = Array.isArray(attachments) && attachments.length > 0
                const next = normalizeComposeDraft(payload.draft)
                if (hasSystemFiles) {
                    const incoming = normalizeComposeDraft({ attachments }).attachments
                    const prepared = prepareComposeAttachments(incoming)
                    next.attachments.push(...prepared.attachments)
                    setSkippedFiles(prepared.skipped)
                }
                setBaselineDraft(normalizeComposeDraft(payload.baselineDraft ?? payload.draft))
                setDraft(next)
                setData(bindDetachedComposeAccount({ ...payload, hasSystemFiles }, getSavedAccount()))
                if (fromPayload) {
                    // Tell the opener the payload arrived, so it may let go of
                    // its own copy of the draft.
                    try {
                        const { emit } = await import('@tauri-apps/api/event')
                        if (!active) return
                        await emit(COMPOSE_WINDOW_ACK_EVENT, { label: windowLabel })
                    } catch { /* opener keeps its draft when no ack arrives */ }
                }
            }
        }
        load()
        return () => { active = false }
    }, [windowLabel])

    // Keep a sanitized recovery copy (no attachment bytes or Bcc) in the
    // encrypted store before the server draft queue runs (utils/composeRecovery.js).
    useEffect(() => {
        if (!data || data.linkedEditor || !windowLabel || sent) return undefined
        if (!isComposeDraftDirty(draft)) {
            if (hasRecoveryRef.current) forgetRecovery()
            return undefined
        }
        let active = true
        const timer = window.setTimeout(() => {
            void saveComposeRecovery({ accountId: recoveryAccountId, slot: 'detached', draft }).then((result) => {
                if (!active) return
                if (result.ok) {
                    hasRecoveryRef.current = true
                    setRecoveryStorageNotice('')
                } else if (result.storage === 'memory') {
                    hasRecoveryRef.current = true
                    setRecoveryStorageNotice(t('Local draft recovery could not be saved (storage full or unavailable).'))
                }
            })
        }, 1200)
        return () => {
            active = false
            window.clearTimeout(timer)
        }
    }, [data, draft, forgetRecovery, recoveryAccountId, sent, t, windowLabel])

    useEffect(() => {
        if (!data || data.linkedEditor || !windowLabel) return undefined
        let active = true
        void loadComposeRecovery({ accountId: recoveryAccountId, slot: 'detached' }).then((stored) => {
            if (!active || !stored?.draft) return
            // Files handed over by the file manager arrive as top-level
            // attachments; such a window is never blank and must keep them.
            const payloadHasContent = isComposeDraftDirty(data.draft) || data.hasSystemFiles
            if (!payloadHasContent && isComposeDraftDirty(stored.draft)) {
                hasRecoveryRef.current = true
                setDraft(normalizeComposeDraft(stored.draft))
            }
        }).catch(() => { /* recovery is best effort */ })
        return () => { active = false }
    }, [data, recoveryAccountId, windowLabel])

    useEffect(() => () => {
        if (sendTimeoutRef.current) {
            window.clearTimeout(sendTimeoutRef.current)
        }
        if (closeTimeoutRef.current) {
            window.clearTimeout(closeTimeoutRef.current)
        }
    }, [])

    useEffect(() => {
        if (!pendingSend) return undefined
        const intervalId = window.setInterval(() => {
            setNoticeNow(Date.now())
        }, 100)
        return () => window.clearInterval(intervalId)
    }, [pendingSend])

    const closeWindow = useCallback(async () => {
        allowCloseRef.current = true
        if (windowLabel) {
            try { localStorage.removeItem(`compose_data_${windowLabel}`) } catch { /* ignore */ }
        }
        try {
            if (windowLabel) {
                await invoke('close_compose_window', { label: windowLabel })
                return
            }
        } catch {
            /* fallback */
        }
        window.close()
    }, [windowLabel])

    const queueOfflineAction = useCallback(async (actionType, payload, targetUid = null, targetFolder = null, uidValidity) => {
        if (!accountId) {
            throw new Error(t('No account is selected for this message. Open guvercin and sign in, then try again.'))
        }
        const response = await apiFetch(`/api/offline/${accountId}/actions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action_type: actionType,
                target_uid: targetUid,
                target_folder: targetFolder,
                uid_validity: uidValidity,
                payload,
            }),
        })

        if (!response.ok) {
            const errorBody = await response.json().catch(() => null)
            throw new Error(errorBody?.error || errorBody?.message || t('Could not queue {{count}} message actions.', { count: 1 }))
        }

        return response.json().catch(() => null)
    }, [accountId, t])

    const handleSendNow = useCallback(async (composed) => {
        if (dataRef.current?.linkedEditor) return false
        if (!accountId || sendInFlightRef.current || sentRef.current) return false
        sendInFlightRef.current = true
        window.clearTimeout(sendTimeoutRef.current)
        sendTimeoutRef.current = null
        setPendingSend(null)
        setSending(true)
        if (!submissionIdRef.current) {
            submissionIdRef.current = `${composed?.submissionId || ''}`.trim() || newComposeSubmissionId()
        }
        try {
            const ok = await queueComposeSend({
                draft: { ...composed, submissionId: submissionIdRef.current },
                accountEmail,
                queueAction: (actionType, targetUid, payload, targetFolder, uidValidity) => (
                    queueOfflineAction(actionType, payload, targetUid, targetFolder, uidValidity)
                ),
                confirm: async (normalized, context = {}) => {
                    const message = bulkSendConfirmMessage(t, normalized, context)
                    return message ? confirmDialog(message) : true
                },
            })
            if (!ok) return false
            closeLinkedDraftEditors(accountId, composed.syncId)

            sentRef.current = true
            setSent(true)
            forgetRecovery()
            closeTimeoutRef.current = window.setTimeout(() => closeWindow(), 1500)
            return true
        } catch (error) {
            console.error('Failed to queue send action:', error)
            notify.error(t('Failed to send email: {{detail}}', { detail: error?.message || t('Unknown error') }))
            return false
        } finally {
            sendInFlightRef.current = false
            setSending(false)
        }
    }, [accountId, accountEmail, closeWindow, forgetRecovery, queueOfflineAction, t])

    // Resolves only once the server confirmed the save (it answers with the
    // saved draft id). Anything else throws, so callers keep the window open
    // and the local recovery copy intact.
    const handleSaveDraft = useCallback(async (composed) => {
        const payload = buildDraftSavePayload(composed, accountEmail)
        const response = await queueOfflineAction('save_draft', payload, payload.draft_id, composed.draftMailbox || 'Drafts', composed.draftUidValidity)
        const savedId = typeof response?.draft_id === 'string' || typeof response?.draft_id === 'number'
            ? `${response.draft_id}`.trim()
            : ''
        if (!savedId) {
            throw new Error(t('Failed to save draft.'))
        }
        rememberDraftMessageContext({ accountId, draftId: savedId, previousDraftId: payload.draft_id, draft: composed })
        return savedId
    }, [accountEmail, accountId, queueOfflineAction, t])

    const clearPendingSend = useCallback(() => {
        if (sendTimeoutRef.current) {
            window.clearTimeout(sendTimeoutRef.current)
            sendTimeoutRef.current = null
        }
        setPendingSend(null)
    }, [])

    const startDelayedSend = useCallback((composed) => {
        if (dataRef.current?.linkedEditor) return false
        if (sendTimeoutRef.current || sendInFlightRef.current || sentRef.current) return false
        if (!accountId) {
            notify.warning(t('No account is selected for this message. Open guvercin and sign in, then try again.'))
            return false
        }
        try {
            const normalized = normalizeComposeDraft(composed)
            const hasBulkReplyTargets = Array.isArray(normalized?.bulkReplyTargets) && normalized.bulkReplyTargets.length > 0
            if (!hasBulkReplyTargets) {
                const recipientCount = (normalized.toRecipients || []).length + (normalized.ccRecipients || []).length + (normalized.bccRecipients || []).length
                if (recipientCount === 0) {
                    notify.warning(t('Please add at least one recipient.'))
                    return false
                }
            }

            clearPendingSend()
            const durationMs = normalized.scheduledSendAt ? 0 : getComposeSettings(data?.accountId).undoSendSeconds * 1000
            if (durationMs <= 0) {
                void handleSendNow(normalized)
                return true
            }
            const nextPending = {
                draft: normalized,
                durationMs,
                expiresAt: Date.now() + durationMs,
            }
            setDraft(normalized)
            setNoticeNow(Date.now())
            setPendingSend(nextPending)
            sendTimeoutRef.current = window.setTimeout(() => {
                sendTimeoutRef.current = null
                void handleSendNow(normalized)
            }, durationMs)
            return true
        } catch (error) {
            console.error('Failed to schedule send:', error)
            notify.error(error?.message || t('Failed to schedule send.'))
            return false
        }
    }, [t, accountId, clearPendingSend, data?.accountId, handleSendNow])

    const handleSend = useCallback((composed) => {
        startDelayedSend(composed)
    }, [startDelayedSend])

    const handleDiscard = useCallback(() => {
        const hasMeaningfulChanges = data?.baselineDraft
            ? isComposeDraftModified(draft, baselineDraft)
            : isComposeDraftDirty(draft)
        if (!hasMeaningfulChanges) {
            closeWindow()
            return
        }
        setExitPromptOpen(true)
    }, [baselineDraft, closeWindow, data?.baselineDraft, draft])

    const handleExitAction = useCallback(async (action) => {
        if (action === 'cancel') {
            setActionBusy(false)
            setExitPromptOpen(false)
            return
        }

        // The prompt has no Send action: someone leaving the window must never
        // be one Enter away from sending an unfinished mail.
        setActionBusy(true)
        try {
            if (action === 'discard') {
                clearPendingSend()
                forgetRecovery()
                await closeWindow()
                return
            }

            if (action === 'save') {
                clearPendingSend()
                await handleSaveDraft(draft)
                forgetRecovery()
                await closeWindow()
            }
        } catch (error) {
            console.error('Failed to finish compose exit action:', error)
            notify.error(error?.message || t('Failed to complete compose action.'))
        } finally {
            setActionBusy(false)
        }
    }, [t, clearPendingSend, closeWindow, draft, forgetRecovery, handleSaveDraft])

    if (sent) {
        return (
            <div className="dashboard-page" style={{ height: '100vh' }}>
                <div className="db-section-area" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <div className="db-empty-state">
                        <div className="db-empty-icon">✅</div>
                        <div className="db-empty-text">{t('Mail sent successfully!')}</div>
                    </div>
                </div>
            </div>
        )
    }

    if (!data) {
        return (
            <div className="dashboard-page" style={{ height: '100vh' }}>
                <div className="db-section-area" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <div className="db-loading">
                        <div className="db-spinner" />
                        {t('Loading compose data...')}
                    </div>
                </div>
            </div>
        )
    }

    const countdown = pendingSend
        ? t('Mail will be sent in {{count}} seconds.', {
            count: Math.max(0, Math.ceil((pendingSend.expiresAt - noticeNow) / 1000)),
        })
        : ''

    return (
        <ComposeEditorProvider>
        <div className="dashboard-page" style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
            {!pendingSend && (
                <div className="db-tools-bar db-detached-format-bar">
                    <div className="db-submenu db-submenu--format">
                        <ComposeFormatTools />
                    </div>
                </div>
            )}
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                {pendingSend ? (
                    <div className="db-section-area" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <div className="db-empty-state">
                            <div className="db-empty-icon">✉️</div>
                            <div className="db-empty-text">{countdown}</div>
                        </div>
                    </div>
                ) : (
                    <ComposeMailContent
                        draft={draft}
                        onDraftChange={setDraft}
                        onSend={handleSend}
                        onDiscard={data?.linkedEditor ? closeWindow : handleDiscard}
                        linkedEditor={data?.linkedEditor}
                    showTopDiscard={true}
                    accountEmail={accountEmail}
                        accountId={accountId}
                        sending={sending}
                    />
                )}
            </div>
            {(skippedFiles.length > 0 || recoveryStorageNotice) && (
                <div className="db-action-notices" aria-live="polite" role="status">
                    <div className="db-action-notice db-action-notice--warning">
                        <div className="db-action-notice__body">
                            <span className="db-action-notice__text">
                                {skippedFiles.length
                                    ? t('Skipped {{names}} because JPEG metadata could not be removed.', { names: skippedFiles.join(', ') })
                                    : recoveryStorageNotice}
                            </span>
                            <div className="db-action-notice__actions">
                                <button type="button" className="db-action-notice__undo"
                                    onClick={() => skippedFiles.length ? setSkippedFiles([]) : setRecoveryStorageNotice('')}>
                                    {t('Dismiss')}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
            {pendingSend && (
                <div className="db-action-notices" aria-live="polite">
                    <div className="db-action-notice db-action-notice--warning">
                        <div className="db-action-notice__body">
                            <span className="db-action-notice__text">{countdown}</span>
                            <div className="db-action-notice__actions">
                                <button type="button" className="db-action-notice__commit" onClick={() => handleSendNow(pendingSend.draft)}>
                                    {t('Send now')}
                                </button>
                                <button type="button" className="db-action-notice__undo" onClick={clearPendingSend}>
                                    {t('Undo')}
                                </button>
                            </div>
                        </div>
                        <div className="db-action-notice__progress">
                            <span
                                className="db-action-notice__progress-bar"
                                style={{
                                    width: `${Math.max(0, ((pendingSend.expiresAt - noticeNow) / pendingSend.durationMs) * 100)}%`,
                                }}
                            />
                        </div>
                    </div>
                </div>
            )}
            {exitPromptOpen && (
                <ComposeExitDialog handleComposeExitAction={handleExitAction} composeActionBusy={actionBusy} />
            )}
        </div>
        </ComposeEditorProvider>
    )
}
