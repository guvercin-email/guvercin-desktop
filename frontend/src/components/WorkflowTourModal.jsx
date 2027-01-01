import { useId, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { formatCombo, getActiveComboMap } from '../utils/keyboardShortcuts.js'
import { createShortcutMatcher } from '../utils/shortcuts.js'
import './WorkflowTourModal.css'

const DONE_KEY = 'guvercin_workflow_tour_done'
const steps = ['inbox', 'reader', 'palette', 'compose', 'privacy']

function completed() {
    try {
        return localStorage.getItem(DONE_KEY) === '1'
    } catch {
        return false
    }
}

// Mount for first run, or pass replay to explicitly revisit a completed tour.
// Closing and reopening starts a fresh practice session.
export default function WorkflowTourModal({ open = true, replay = false, onClose }) {
    return open ? <TourSession replay={replay} onClose={onClose} /> : null
}

const initial = {
    selected: 1, focused: false, palette: false, slash: false, signed: false, offline: false,
}

function practice(state, action) {
    switch (action) {
        case 'next_mail': return { ...state, selected: Math.min(2, state.selected + 1) }
        case 'prev_mail': return { ...state, selected: Math.max(0, state.selected - 1) }
        case 'reader_focus': return { ...state, focused: !state.focused }
        case 'palette': return { ...state, palette: !state.palette }
        case 'slash': return { ...state, slash: !state.slash, signed: false }
        case 'signature': return { ...state, slash: false, signed: true }
        case 'offline': return { ...state, offline: !state.offline }
        default: return state
    }
}

function TourSession({ replay, onClose }) {
    const { t } = useTranslation()
    const [closed, setClosed] = useState(() => !replay && completed())
    const [index, setIndex] = useState(0)
    const [state, dispatch] = useReducer(practice, initial)
    const [bindings] = useState(getActiveComboMap)
    const [matcher] = useState(() => createShortcutMatcher())
    const dialog = useRef(null)
    const heading = useRef(null)
    const menuItem = useRef(null)
    const toggle = useRef(null)
    const titleId = useId()
    const detailId = useId()
    const step = steps[index]
    const last = index === steps.length - 1

    useLayoutEffect(() => {
        if (closed) return
        const panel = dialog.current
        if (panel.showModal) panel.showModal()
        else panel.setAttribute('open', '')
        const release = createFocusTrap(panel)
        return () => {
            release()
            panel.close?.()
        }
    }, [closed])

    useLayoutEffect(() => {
        heading.current?.focus()
        matcher.reset()
    }, [step, matcher])

    // Opening a practice menu makes its action immediately usable with Enter.
    useLayoutEffect(() => {
        if (menuItem.current) menuItem.current.focus()
        else if (dialog.current && !dialog.current.contains(document.activeElement)) toggle.current?.focus()
    }, [step, state.palette, state.slash])

    function close(reason) {
        if (reason !== 'escape') {
            try {
                localStorage.setItem(DONE_KEY, '1')
            } catch { /* Private browsing or a full store must not block dismissal. */ }
        }
        setClosed(true)
        onClose?.(reason)
    }

    if (closed) return null

    const messages = [
        { from: 'Ada', subject: t('Train tickets'), body: t('Our train leaves at nine. See you at the station!') },
        { from: 'Deniz', subject: t('Lunch by the sea'), body: t('I booked a table by the window for two.') },
        { from: 'Ece', subject: t('Weekend photos'), body: t('The sunset over the ferry was my favorite.') },
    ]
    const mail = messages[state.selected]
    const titles = {
        inbox: t('Move through your inbox'),
        reader: t('Focus reading'),
        palette: t('Command Palette'),
        compose: t('Compose commands'),
        privacy: t('Local privacy and offline sync'),
    }
    const descriptions = {
        inbox: t('Select a message with the keys below. This tour uses sample mail only.'),
        reader: t('Hide the inbox to read without distractions. Press the same key to bring it back.'),
        palette: t('Open the palette to find an action. Choose New Mail to try composing a message.'),
        compose: t('Type / at the start of a line or after a space, then choose a saved signature.'),
        privacy: t('Choose which folders guvercin saves on this device. Read downloaded mail offline and sync when you reconnect.'),
    }
    const keyFor = (id) => Object.keys(bindings).find((key) => bindings[key] === id)
    const controls = {
        inbox: [
            ['next_mail', t('Next message'), keyFor('next_mail')],
            ['prev_mail', t('Previous message'), keyFor('prev_mail')],
        ],
        reader: [['reader_focus', titles.reader, keyFor('reader_focus'), state.focused]],
        palette: [['palette', titles.palette, bindings['Ctrl+K'] ? null : 'Ctrl+K', state.palette]],
        compose: [['slash', titles.compose, '/', state.slash]],
        privacy: [['offline', t('Offline'), null, state.offline]],
    }[step]

    function go(target) {
        if (target >= 0 && target < steps.length) setIndex(target)
    }

    function onKeyDown(event) {
        // Let the shared focus trap cycle Tab. Keep practice keys, including
        // unrelated mail shortcuts, away from the dashboard's window handlers.
        if (event.key === 'Tab') return
        event.stopPropagation()
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape') {
            event.preventDefault()
            if (!event.repeat) close('escape')
            return
        }
        const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
        if (plain && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
            event.preventDefault()
            const rtl = event.currentTarget.closest('[dir]')?.dir === 'rtl'
            go(index + ((event.key === 'ArrowRight') !== rtl ? 1 : -1))
            return
        }
        let action
        if (step === 'palette' && !bindings['Ctrl+K'] && event.key.toLowerCase() === 'k'
            && event.ctrlKey !== event.metaKey && !event.shiftKey && !event.altKey) {
            action = 'palette'
        } else if (step === 'compose' && event.key === '/' && !event.ctrlKey && !event.metaKey) {
            action = 'slash'
        } else if (step === 'inbox' || step === 'reader') {
            action = matcher.match(event, bindings)
        }
        if (action && controls.some(([id]) => id === action)) {
            event.preventDefault()
            if (!event.repeat) dispatch(action)
        }
    }

    return (
        <dialog ref={dialog} className="workflow-tour" role="dialog" aria-modal="true"
            aria-labelledby={titleId} onKeyDown={onKeyDown}
            onCancel={(event) => { event.preventDefault(); close('escape') }}>
            <header>
                <h2 id={titleId}>{t('guvercin in 60 seconds')}</h2>
                <button type="button" onClick={() => close('skip')}>{t('Skip')}</button>
            </header>

            <section>
                <h3 ref={heading} tabIndex={-1} aria-describedby={detailId}>{titles[step]}</h3>
                <p id={detailId}>{descriptions[step]}</p>
                <div className="workflow-tour__controls">
                    {controls.map(([action, label, key, pressed]) => (
                        <button key={action} ref={pressed === undefined ? null : toggle} type="button"
                            aria-pressed={pressed} onClick={() => dispatch(action)}>
                            {key && <kbd dir="ltr">{formatCombo(key)}</kbd>}
                            {label}
                        </button>
                    ))}
                </div>

                <div className="workflow-tour__preview" aria-live="polite" aria-atomic="true">
                    {step === 'inbox' && (
                        <ul aria-label={t('Inbox')}>
                            {messages.map(({ from, subject }, i) => (
                                <li key={from} aria-current={i === state.selected ? 'true' : undefined}>
                                    <strong>{from}</strong><span>{subject}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                    {(step === 'reader' || step === 'privacy' || (step === 'palette' && !state.palette)) && (
                        <div className="workflow-tour__reader">
                            {step === 'reader' && !state.focused && (
                                <div className="workflow-tour__folders">
                                    <strong>{t('Inbox')}</strong><span>{t('Sent')}</span><span>{t('Drafts')}</span>
                                </div>
                            )}
                            <article>
                                <small>{step === 'privacy' ? (state.offline ? t('Offline') : t('Online')) : mail.from}</small>
                                <strong>{mail.subject}</strong>
                                <p>{mail.body}</p>
                            </article>
                        </div>
                    )}
                    {step === 'palette' && state.palette && (
                        <div className="workflow-tour__menu">
                            <strong>{titles.palette}</strong>
                            <button ref={menuItem} type="button" onClick={() => go(index + 1)}>{t('New Mail')}</button>
                        </div>
                    )}
                    {step === 'compose' && (
                        <div className="workflow-tour__menu">
                            <p>{t('See you there!')}</p>
                            {state.slash && (
                                <button ref={menuItem} type="button" onClick={() => dispatch('signature')}>
                                    <kbd dir="ltr">/signature</kbd>{t('Add signature')}
                                </button>
                            )}
                            {state.signed && <strong>{t('Best wishes, Robin')}</strong>}
                        </div>
                    )}
                </div>
            </section>

            <footer>
                <button type="button" disabled={index === 0} onClick={() => go(index - 1)}>{t('Back')}</button>
                <div className="workflow-tour__dots">
                    {steps.map((id, index) => (
                        <button key={id} type="button" aria-label={`${index + 1} / ${steps.length} · ${titles[id]}`} title={titles[id]}
                            aria-current={step === id ? 'step' : undefined} onClick={() => go(index)} />
                    ))}
                </div>
                <button className="workflow-tour__primary" type="button"
                    onClick={() => last ? close('finish') : go(index + 1)}>
                    {last ? t('Finish') : t('Next')}
                </button>
            </footer>
        </dialog>
    )
}
