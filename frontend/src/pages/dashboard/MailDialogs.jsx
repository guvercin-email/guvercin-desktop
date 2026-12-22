import { useTranslation } from 'react-i18next'
import { folderDisplayName } from './dashboardShared.jsx'

// Modal dialogs rendered at the bottom of MailSection. The state and handlers
// stay in MailSection; these only render them.

export function SnoozeDialog({ snoozeDialog, snoozeDraft, setSnoozeDraft, saveSnooze }) {
    const { t } = useTranslation()
    return (
        <dialog ref={snoozeDialog} className="db-compose-exit-panel" aria-label={t('Snooze message')}
            onCancel={(event) => { event.preventDefault(); setSnoozeDraft(null) }}>
            <form onSubmit={saveSnooze}>
                <div className="db-compose-exit-panel__body">
                    <label>
                        {t('Snooze until')}{' '}
                        <input type="datetime-local" required value={snoozeDraft.date}
                            onChange={(event) => setSnoozeDraft({ ...snoozeDraft, date: event.target.value })} />
                    </label>
                </div>
                <div className="db-compose-exit-panel__actions">
                    <button type="submit" className="db-advanced-search-btn">{t('Snooze message')}</button>
                    <button type="button" className="db-advanced-search-btn" onClick={() => setSnoozeDraft(null)}>{t('Cancel')}</button>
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
                    <div className="db-compose-exit-panel__title">{t('Unsaved Changes')}</div>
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
                className="db-compose-exit-panel"
                onMouseDown={(event) => event.stopPropagation()}
                role="dialog"
                aria-modal="true"
                style={{ minWidth: '400px' }}
            >
                <div className="db-compose-exit-panel__header">
                    <div className="db-compose-exit-panel__title">{t('Block Sender')}</div>
                    <button type="button" className="db-advanced-search-panel__close" onClick={() => setBlockSenderModal(null)}>
                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                    </button>
                </div>
                <div className="db-compose-exit-panel__body" style={{ paddingBottom: '8px' }}>
                    <p style={{ margin: '0 0 12px 0' }}>{t('What would you like to do with emails from this sender?')}</p>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', color: 'var(--text-color)' }}>
                        <input 
                            type="checkbox" 
                            checked={blockSenderApplyExisting}
                            onChange={e => setBlockSenderApplyExisting(e.target.checked)}
                        />
                        {t('Apply to all existing emails from this sender')}
                    </label>
                </div>
                <div className="db-compose-exit-panel__actions" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '8px', padding: '16px' }}>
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
                        onClick={() => handleBlockSenderAction(blockSenderModal, 'Delete')}
                    >
                        {t('Delete Completely')}
                    </button>
                    <button
                        type="button"
                        className="db-advanced-search-btn db-advanced-search-btn--secondary"
                        onClick={() => handleBlockSenderAction(blockSenderModal, 'Archive')}
                    >
                        {t('Archive')}
                    </button>
                    <div style={{ display: 'flex', gap: '8px' }}>
                        <select 
                            className="db-advanced-search-input" 
                            style={{ flex: 1 }}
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
