import { Fragment, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import './ShortcutHelpModal.css'
import { SHORTCUT_CATEGORIES, formatCombo, getShortcuts } from '../utils/keyboardShortcuts.js'

function ShortcutRows({ entries }) {
    return (
        <dl className="db-shortcut-help__list">
            {entries.map(({ id, keys, label }) => (
                <div key={id} className="db-shortcut-help__row">
                    <dt className="db-shortcut-help__keys">
                        {keys.map((sequence, keyIndex) => (
                            <Fragment key={sequence}>
                                {keyIndex > 0 && <span aria-hidden="true">/</span>}
                                {/* A sequence such as "G I" is two presses: one keycap each. */}
                                {formatCombo(sequence).split(' ').map((step, index) => (
                                    <kbd key={index}>{step}</kbd>
                                ))}
                            </Fragment>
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

    // The help lists what the keys do right now: the user's keymap from
    // Settings, without disabled or unbound shortcuts.
    const groups = useMemo(() => {
        const active = getShortcuts().filter((shortcut) => shortcut.enabled && shortcut.keys.length > 0)
        return SHORTCUT_CATEGORIES.map((category) => ({
            ...category,
            entries: [
                ...active.filter((shortcut) => shortcut.category === category.id)
                    .map((shortcut) => ({ id: shortcut.id, keys: shortcut.keys, label: t(shortcut.label) })),
                ...(category.id === 'navigation' ? [{ id: 'shortcut_help', keys: ['?'], label: t('Keyboard Shortcuts') }] : []),
            ],
        })).filter((group) => group.entries.length > 0)
    }, [t])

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
                <div className="db-shortcut-help__body" tabIndex={0}>
                    {groups.map((group) => (
                        <section key={group.id}>
                            <h3>{t(group.label)}</h3>
                            <ShortcutRows entries={group.entries} />
                        </section>
                    ))}
                </div>
            </div>
        </div>
    )
}
