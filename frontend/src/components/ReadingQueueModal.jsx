import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { fetchThreadByMessage } from '../utils/threadApi.js'
import { readingKey, readingSource } from '../utils/readingQueue.js'
import './ReadingQueueModal.css'

export function BookmarkIcon({ saved = false }) {
    return (
        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill={saved ? 'currentColor' : 'none'}
            stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M6 3h12v18l-6-4-6 4z" />
        </svg>
    )
}

// This endpoint looks up the visible cache row, including header-only mail,
// without fetching a body or marking the message as read.
async function lookup(accountId, item, signal) {
    try {
        const thread = await fetchThreadByMessage(accountId, item, { signal })
        return readingSource(item, thread)
    } catch {
        return null
    }
}

export default function ReadingQueueModal({ accountId, entries, onRemove, onOpen, onClose }) {
    const { t } = useTranslation()
    const titleId = useId()
    const dialogRef = useRef(null)
    const closeRef = useRef(null)
    const nextFocus = useRef(null)
    const opening = useRef(null)
    const [sources, setSources] = useState(() => new Map())
    const closeOnEscape = useEffectEvent(() => onClose())

    useLayoutEffect(() => {
        const dialog = dialogRef.current
        const previous = document.activeElement
        if (dialog.showModal) dialog.showModal()
        else dialog.open = true
        const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
        closeRef.current.focus()
        return () => {
            opening.current?.abort()
            release()
            dialog.close?.()
            if (previous?.isConnected) previous.focus({ preventScroll: true })
        }
    }, [])

    const unresolved = useEffectEvent(() => entries.filter((entry) => !sources.has(readingKey(entry))))
    useEffect(() => {
        const controller = new AbortController()
        const remaining = unresolved().values()
        // Bound concurrent cache queries, even for lists spanning many folders.
        const load = async () => {
            for (const item of remaining) {
                const source = await lookup(accountId, item, controller.signal)
                if (controller.signal.aborted) return
                setSources((prev) => new Map(prev).set(readingKey(item), source))
            }
        }
        for (let i = 0; i < 4; i++) void load()
        return () => {
            controller.abort()
            opening.current?.abort()
        }
    }, [accountId, entries])

    const open = async (item) => {
        // A sync may have replaced the mailbox generation since the dialog opened.
        opening.current?.abort()
        const controller = new AbortController()
        opening.current = controller
        const source = await lookup(accountId, item, controller.signal)
        if (controller.signal.aborted) return
        if (source) onOpen(source.target)
        else setSources((prev) => new Map(prev).set(readingKey(item), null))
    }

    useLayoutEffect(() => {
        if (nextFocus.current == null) return
        const rows = dialogRef.current.querySelectorAll('.reading-queue__remove')
        const target = rows[Math.min(nextFocus.current, rows.length - 1)] || closeRef.current
        target.focus()
        nextFocus.current = null
    }, [entries])

    return (
        <dialog ref={dialogRef} className="reading-queue" aria-labelledby={titleId}
            onCancel={(event) => { event.preventDefault(); onClose() }}
            onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
            <header>
                <div>
                    <h2 id={titleId}>{t('Reading list')}</h2>
                    <p aria-live="polite" aria-atomic="true">{t('Saved on this device: {{total}}', { total: entries.length })}</p>
                </div>
                <button type="button" ref={closeRef} onClick={onClose} aria-label={t('Close')}>
                    <span aria-hidden="true">×</span>
                </button>
            </header>
            {entries.length === 0 ? (
                <p className="reading-queue__empty"><BookmarkIcon />{t('Use Read later to save messages here.')}</p>
            ) : (
                <ul>
                    {entries.map((item, index) => {
                        const key = readingKey(item)
                        const source = sources.get(key)
                        const title = source ? source.subject || t('(No Subject)')
                            : source === undefined ? t('Loading...') : t('Message unavailable')
                        return (
                            <li key={key}>
                                <button type="button" className="reading-queue__message" disabled={!source}
                                    onClick={() => open(item)}>
                                    <strong dir="auto">{title}</strong>
                                    <span><bdi>{source?.sender}</bdi>{source?.sender && ' · '}<bdi>{item.mailbox}</bdi></span>
                                </button>
                                <button type="button" className="reading-queue__remove"
                                    onClick={() => {
                                        opening.current?.abort()
                                        if (onRemove(item)) nextFocus.current = index
                                    }}>
                                    {source ? t('Done') : t('Remove')}
                                </button>
                            </li>
                        )
                    })}
                </ul>
            )}
        </dialog>
    )
}
