import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../../utils/focusTrap.js'
import { formatIsoLocalDateTime } from '../../utils/calendarApi.js'
import { folderDisplayName } from './dashboardShared.jsx'

// Modal dialogs rendered at the bottom of MailSection. The state and handlers
// stay in MailSection; these only render them.

export function SnoozeDialog({ snoozeDialog, snoozeDraft, setSnoozeDraft, saveSnooze }) {
    const { t } = useTranslation()
    const [ambiguousTime, setAmbiguousTime] = useState(false)
    const applyPreset = (preset) => {
        const target = new Date()
        if (preset === 'hour') {
            // Add elapsed time before formatting. A repeated local hour may
            // resolve to the earlier instant when the draft is saved.
            target.setTime(target.getTime() + 3_600_000)
        } else {
            const days = preset === 'tomorrow' ? 1 : (8 - target.getDay()) % 7 || 7
            target.setDate(target.getDate() + days)
            target.setHours(9, 0, 0, 0)
        }
        const date = formatIsoLocalDateTime(target)
        const ambiguous = new Date(date).getTime() !== Math.floor(target.getTime() / 60_000) * 60_000
        setAmbiguousTime(ambiguous)
        if (!ambiguous) setSnoozeDraft((prev) => prev ? { ...prev, date } : prev)
    }
    return (
        <dialog ref={snoozeDialog} className="db-compose-exit-panel db-snooze-dialog" aria-labelledby="db-snooze-title"
            onCancel={(event) => { event.preventDefault(); setSnoozeDraft(null) }}>
            <form onSubmit={saveSnooze}>
                <div className="db-compose-exit-panel__header">
                    <h2 id="db-snooze-title" className="db-compose-exit-panel__title">{t('Snooze message')}</h2>
                </div>
                <div className="db-compose-exit-panel__body">
                    <div className="db-snooze-dialog__presets" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBlockEnd: 12 }}>
                        {[
                            ['hour', t('In one hour')],
                            ['tomorrow', t('Tomorrow at 09:00')],
                            ['monday', t('Next Monday at 09:00')],
                        ].map(([preset, label]) => (
                            <button key={preset} type="button" className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                onClick={() => applyPreset(preset)}>{label}</button>
                        ))}
                    </div>
                    {ambiguousTime && <div role="alert">{t('Choose a future snooze time.')}</div>}
                    <label className="db-snooze-dialog__field">
                        <span>{t('Snooze until')}</span>
                        <input type="datetime-local" required value={snoozeDraft.date} className="db-advanced-search-input"
                            onChange={(event) => {
                                setAmbiguousTime(false)
                                setSnoozeDraft({ ...snoozeDraft, date: event.target.value })
                            }} />
                    </label>
                </div>
                <div className="db-compose-exit-panel__actions">
                    <button type="button" className="db-advanced-search-btn db-advanced-search-btn--secondary" onClick={() => setSnoozeDraft(null)}>{t('Cancel')}</button>
                    <button type="submit" className="db-advanced-search-btn">{t('Snooze message')}</button>
                </div>
            </form>
        </dialog>
    )
}

// The exit prompt deliberately has no Send button: someone who is trying to
// leave must never be one Enter away from sending an unfinished mail. Save to
// Drafts is the focused primary action, and Escape keeps editing.
export function ComposeExitDialog({ handleComposeExitAction, composeActionBusy }) {
    const { t } = useTranslation()
    const panelRef = useRef(null)
    const actionRef = useRef(handleComposeExitAction)
    useLayoutEffect(() => { actionRef.current = handleComposeExitAction })
    useLayoutEffect(() => {
        const panel = panelRef.current
        if (!panel) return undefined
        return createFocusTrap(panel, { onEscape: () => actionRef.current('cancel') })
    }, [])
    return (
        <div className="db-advanced-search-modal" onMouseDown={() => handleComposeExitAction('cancel')}>
            <div
                ref={panelRef}
                className="db-compose-exit-panel"
                onMouseDown={(event) => event.stopPropagation()}
                // Focus now sits on a button, not in the editor, so keep app
                // shortcuts ("g c", Ctrl+K…) from acting behind the modal. Tab
                // and Escape still reach the focus trap on the document.
                onKeyDown={(event) => { if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation() }}
                role="dialog"
                aria-modal="true"
                aria-label={t('Leave message')}
                aria-describedby="db-compose-exit-body"
            >
                <div className="db-compose-exit-panel__header">
                    <h2 className="db-compose-exit-panel__title">{t('Unsaved Changes')}</h2>
                </div>
                <div id="db-compose-exit-body" className="db-compose-exit-panel__body">
                    {t('This message has unsaved changes. Do you want to save it to drafts or discard?')}
                </div>
                <div className="db-compose-exit-panel__actions">
                    <button
                        type="button"
                        className="db-advanced-search-btn db-compose-exit-panel__btn"
                        onClick={() => handleComposeExitAction('save')}
                        disabled={composeActionBusy}
                    >
                        {composeActionBusy ? t('Working...') : t('Save to Drafts')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary db-compose-exit-panel__btn"
                        onClick={() => handleComposeExitAction('cancel')}
                        disabled={composeActionBusy}
                    >
                        {t('Continue Editing')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary db-advanced-search-btn--danger db-compose-exit-panel__btn"
                        onClick={() => handleComposeExitAction('discard')}
                        disabled={composeActionBusy}
                    >
                        {t('Discard draft')}
                    </button>
                </div>
            </div>
        </div>
    )
}

export function BlockSenderDialog({
    blockSenderModal,
    setBlockSenderModal,
    blockSenderApplyExisting,
    setBlockSenderApplyExisting,
    blockSenderSelectedFolder,
    setBlockSenderSelectedFolder,
    folders,
    handleBlockSenderAction,
}) {
    const { t } = useTranslation()
    return (
        <div className="db-advanced-search-modal" onMouseDown={() => setBlockSenderModal(null)}>
            <div
                className="db-compose-exit-panel db-block-sender-panel"
                onMouseDown={(event) => event.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-labelledby="db-block-sender-title"
            >
                <div className="db-compose-exit-panel__header">
                    <h2 id="db-block-sender-title" className="db-compose-exit-panel__title">{t('Block Sender')}</h2>
                    <button type="button" className="db-advanced-search-panel__close" onClick={() => setBlockSenderModal(null)} aria-label={t('Close')}>
                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                    </button>
                </div>
                <div className="db-compose-exit-panel__body">
                    <p className="db-block-sender__question">{t('What would you like to do with emails from this sender?')}</p>
                    <label className="db-block-sender__apply">
                        <input
                            type="checkbox"
                            checked={blockSenderApplyExisting}
                            onChange={e => setBlockSenderApplyExisting(e.target.checked)}
                        />
                        {t('Apply to all existing emails from this sender')}
                    </label>
                </div>
                <div className="db-compose-exit-panel__actions db-block-sender__choices">
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary"
                        onClick={() => handleBlockSenderAction(blockSenderModal, 'Spam')}
                    >
                        {t('Move to Spam')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary"
                        onClick={() => handleBlockSenderAction(blockSenderModal, 'Trash')}
                    >
                        {t('Move to Trash')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary"
                        onClick={() => handleBlockSenderAction(blockSenderModal, 'Archive')}
                    >
                        {t('Archive')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary db-advanced-search-btn--danger"
                        onClick={() => handleBlockSenderAction(blockSenderModal, 'Delete')}
                    >
                        {t('Delete Completely')}
                    </button>
                    <div className="db-block-sender__move">
                        <select
                            className="db-advanced-search-select"
                            aria-label={t('Select Folder...')}
                            value={blockSenderSelectedFolder}
                            onChange={e => setBlockSenderSelectedFolder(e.target.value)}
                        >
                            <option value="" disabled>{t('Select Folder...')}</option>
                            {folders.map(f => (
                                <option key={f} value={f}>{folderDisplayName(t, f)}</option>
                            ))}
                        </select>
                        <button
                            type="button"
                            className="db-advanced-search-btn db-advanced-search-btn--secondary"
                            disabled={!blockSenderSelectedFolder}
                            onClick={() => handleBlockSenderAction(blockSenderModal, 'Folder')}
                        >
                            {t('Move')}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    )
}
