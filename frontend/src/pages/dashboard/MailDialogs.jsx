import { useTranslation } from 'react-i18next'
import { folderDisplayName } from './dashboardShared.jsx'

// Modal dialogs rendered at the bottom of MailSection. The state and handlers
// stay in MailSection; these only render them.

export function SnoozeDialog({ snoozeDialog, snoozeDraft, setSnoozeDraft, saveSnooze }) {
    const { t } = useTranslation()
    return (
        <dialog ref={snoozeDialog} className="db-compose-exit-panel db-snooze-dialog" aria-labelledby="db-snooze-title"
            onCancel={(event) => { event.preventDefault(); setSnoozeDraft(null) }}>
            <form onSubmit={saveSnooze}>
                <div className="db-compose-exit-panel__header">
                    <h2 id="db-snooze-title" className="db-compose-exit-panel__title">{t('Snooze message')}</h2>
                </div>
                <div className="db-compose-exit-panel__body">
                    <label className="db-snooze-dialog__field">
                        <span>{t('Snooze until')}</span>
                        <input type="datetime-local" required value={snoozeDraft.date} className="db-advanced-search-input"
                            onChange={(event) => setSnoozeDraft({ ...snoozeDraft, date: event.target.value })} />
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

export function ComposeExitDialog({ handleComposeExitAction, composeActionBusy }) {
    const { t } = useTranslation()
    return (
        <div className="db-advanced-search-modal" onMouseDown={() => handleComposeExitAction('cancel')}>
            <div
                className="db-compose-exit-panel"
                onMouseDown={(event) => event.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-label={t('Leave message')}
            >
                <div className="db-compose-exit-panel__header">
                    <h2 className="db-compose-exit-panel__title">{t('Unsaved Changes')}</h2>
                </div>
                <div className="db-compose-exit-panel__body">
                    {t('This message has unsaved changes. Do you want to save it to drafts or discard?')}
                </div>
                <div className="db-compose-exit-panel__actions">
                    <button
                        type="button"
                        className="db-advanced-search-btn db-compose-exit-panel__btn db-compose-exit-panel__btn--send"
                        onClick={() => handleComposeExitAction('send')}
                        disabled={composeActionBusy}
                    >
                        {composeActionBusy ? t('Working...') : t('Send')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-compose-exit-panel__btn db-compose-exit-panel__btn--save"
                        onClick={() => handleComposeExitAction('save')}
                        disabled={composeActionBusy}
                    >
                        {composeActionBusy ? t('Working...') : t('Save to Drafts')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary db-compose-exit-panel__btn"
                        onClick={() => handleComposeExitAction('discard')}
                        disabled={composeActionBusy}
                    >
                        {t('Discard')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary db-compose-exit-panel__btn"
                        onClick={() => handleComposeExitAction('cancel')}
                        disabled={composeActionBusy}
                    >
                        {t('Continue Editing')}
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
