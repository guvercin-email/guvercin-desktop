import React, { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import './ComposeInline.css'

const isMacPlatform = () => {
    try {
        return /mac|iphone|ipad/i.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '')
    } catch {
        return false
    }
}

/**
 * Compact quick-reply box for the bottom of the reading pane.
 *
 * Collapsed it shows "Reply" / "Reply all" buttons; expanded it is a plain
 * textarea. Cmd/Ctrl+Enter sends, Escape collapses (the typed text is kept).
 * Sending and popping out are delegated to the parent, which builds the real
 * reply draft (recipients, threading headers, quote, signature):
 *   onSend({ mode, text })   -> Promise<boolean>; true clears the box
 *   onPopOut({ mode, text }) -> opens the full composer with the text
 */
export default function ComposeInline({
    replyRecipients = '',
    replyAllRecipients = '',
    canReplyAll = true,
    disabled = false,
    onSend,
    onPopOut,
}) {
    const { t } = useTranslation()
    const textareaId = useId()
    const hintId = useId()
    const textareaRef = useRef(null)
    const [expanded, setExpanded] = useState(false)
    const [mode, setMode] = useState('reply')
    const [text, setText] = useState('')
    const [sending, setSending] = useState(false)
    const [error, setError] = useState('')

    useEffect(() => {
        if (expanded) textareaRef.current?.focus()
    }, [expanded])

    const open = (nextMode) => {
        setMode(nextMode)
        setError('')
        setExpanded(true)
        // Already open: just move focus back into the box.
        textareaRef.current?.focus()
    }

    const collapse = () => {
        setExpanded(false)
        setError('')
    }

    const effectiveMode = canReplyAll ? mode : 'reply'
    const canSend = !disabled && !sending && text.trim().length > 0

    const send = async () => {
        if (!canSend || typeof onSend !== 'function') return
        setSending(true)
        setError('')
        try {
            const ok = await onSend({ mode: effectiveMode, text })
            if (ok) {
                setText('')
                setExpanded(false)
            }
        } catch (err) {
            setError(err?.message || t('Failed to send email.'))
        } finally {
            setSending(false)
        }
    }

    const popOut = () => {
        if (disabled || typeof onPopOut !== 'function') return
        onPopOut({ mode: effectiveMode, text })
    }

    const handleKeyDown = (event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            event.stopPropagation()
            void send()
            return
        }
        if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            collapse()
        }
    }

    const recipients = effectiveMode === 'reply_all' ? replyAllRecipients : replyRecipients
    const sendShortcut = isMacPlatform() ? '⌘↵' : 'Ctrl+Enter'

    if (!expanded) {
        return (
            <div className="guv-quick-reply guv-quick-reply--collapsed" role="group" aria-label={t('Quick reply')}>
                <button type="button" className="guv-quick-reply__start" disabled={disabled} onClick={() => open('reply')}>
                    <img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" />
                    <span>{text.trim() ? t('Continue reply') : t('Reply')}</span>
                </button>
                {canReplyAll && (
                    <button type="button" className="guv-quick-reply__start" disabled={disabled} onClick={() => open('reply_all')}>
                        <img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" />
                        <span>{t('Reply all')}</span>
                    </button>
                )}
                {text === '' && [t('Thank you, I received it.'), t('I’ll review it and get back to you.')].map((phrase) => (
                    <button key={phrase} type="button" className="guv-quick-reply__start" disabled={disabled || sending}
                        onClick={() => {
                            setText(phrase)
                            open('reply')
                        }}>
                        {phrase}
                    </button>
                ))}
            </div>
        )
    }

    return (
        <div className="guv-quick-reply" role="group" aria-label={t('Quick reply')}>
            <div className="guv-quick-reply__head">
                <div className="guv-quick-reply__modes" role="radiogroup" aria-label={t('Reply mode')}>
                    <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveMode === 'reply'}
                        className={`guv-quick-reply__mode${effectiveMode === 'reply' ? ' is-active' : ''}`}
                        onClick={() => open('reply')}
                    >
                        {t('Reply')}
                    </button>
                    {canReplyAll && (
                        <button
                            type="button"
                            role="radio"
                            aria-checked={effectiveMode === 'reply_all'}
                            className={`guv-quick-reply__mode${effectiveMode === 'reply_all' ? ' is-active' : ''}`}
                            onClick={() => open('reply_all')}
                        >
                            {t('Reply all')}
                        </button>
                    )}
                </div>
                {!!recipients && (
                    <div className="guv-quick-reply__to" title={recipients}>
                        {t('To:')} {recipients}
                    </div>
                )}
            </div>
            <label htmlFor={textareaId} className="guv-quick-reply__sr">{t('Quick reply')}</label>
            <textarea
                id={textareaId}
                ref={textareaRef}
                className="guv-quick-reply__input"
                value={text}
                rows={4}
                disabled={sending}
                placeholder={t('Write a quick reply…')}
                aria-describedby={hintId}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={handleKeyDown}
            />
            {!!error && <div className="guv-quick-reply__error" role="alert">{error}</div>}
            <div className="guv-quick-reply__foot">
                <span id={hintId} className="guv-quick-reply__hint">
                    {t('{{shortcut}} to send · Esc to collapse', { shortcut: sendShortcut })}
                </span>
                <div className="guv-quick-reply__actions">
                    <button type="button" className="guv-quick-reply__secondary" onClick={popOut} disabled={disabled || sending}>
                        <img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />
                        <span>{t('Pop out to full composer')}</span>
                    </button>
                    <button type="button" className="guv-quick-reply__secondary" onClick={collapse} disabled={sending}>
                        {t('Cancel')}
                    </button>
                    <button type="button" className="guv-quick-reply__send" onClick={() => { void send() }} disabled={!canSend}>
                        {sending ? t('Sending...') : t('Send')}
                    </button>
                </div>
            </div>
        </div>
    )
}
