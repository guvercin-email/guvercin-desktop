import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import './ShortcutHelpModal.css'
import { FOLDER_SHORTCUTS, MAIL_SHORTCUTS, formatShortcut } from '../utils/shortcutRegistry.js'

const ACTION_LABELS = {
    next_mail: 'Next message',
    prev_mail: 'Previous message',
    archive: 'Archive',
    toggle_star: 'Toggle star',
    reply: 'Reply',
    reply_all: 'Reply all',
    forward: 'Forward',
    delete: 'Delete',
    compose_new: 'New message',
}

const FOLDER_LABELS = {
    INBOX: 'Go to Inbox',
    Sent: 'Go to Sent',
    Drafts: 'Go to Drafts',
    Trash: 'Go to Trash',
    Archive: 'Go to Archive',
}

function ShortcutRows({ entries }) {
    return (
        <dl className="db-shortcut-help__list">
            {entries.map(([combo, label]) => (
                <div key={combo} className="db-shortcut-help__row">
                    <dt className="db-shortcut-help__keys">
                        {/* A sequence such as "g i" is two presses: one keycap each. */}
                        {formatShortcut(combo).split(/\s+/).filter(Boolean).map((step, index) => (
                            <kbd key={index}>{step.length === 1 ? step.toUpperCase() : step}</kbd>
                        ))}
                    </dt>
                    <dd>{label}</dd>
                </div>
            ))}
        </dl>
    )
}

export default function ShortcutHelpModal({ onClose }) {
    const { t } = useTranslation()
    const panelRef = useRef(null)
    const onCloseRef = useRef(onClose)
    onCloseRef.current = onClose

    useEffect(() => {
        const panel = panelRef.current
        if (!panel) return undefined
        return createFocusTrap(panel, { onEscape: () => onCloseRef.current?.() })
    }, [])

    const mailEntries = Object.entries(MAIL_SHORTCUTS).map(([key, action]) => [key, t(ACTION_LABELS[action] || action)])
    const folderEntries = Object.entries(FOLDER_SHORTCUTS).map(([combo, folder]) => [combo, t(FOLDER_LABELS[folder] || folder)])

    return (
        <div className="db-shortcut-help__backdrop" onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose?.()
        }}>
            <div
                ref={panelRef}
                className="db-shortcut-help"
                role="dialog"
                aria-modal="true"
                aria-labelledby="db-shortcut-help-title"
            >
                <header className="db-shortcut-help__header">
                    <h2 id="db-shortcut-help-title">{t('Keyboard Shortcuts')}</h2>
                    <button type="button" className="db-shortcut-help__close" onClick={onClose} aria-label={t('Close')} title={t('Close')}>
                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                    </button>
                </header>
                <div className="db-shortcut-help__body">
                    <section>
                        <h3>{t('Mail Actions')}</h3>
                        <ShortcutRows entries={mailEntries} />
                    </section>
                    <section>
                        <h3>{t('Navigation')}</h3>
                        <ShortcutRows entries={[...folderEntries, ['?', t('Keyboard Shortcuts')]]} />
                    </section>
                </div>
            </div>
        </div>
    )
}
