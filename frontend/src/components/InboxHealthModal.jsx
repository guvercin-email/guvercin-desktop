import { useEffectEvent, useId, useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { analyzeInboxHealth, formatQuietHours } from '../utils/inboxHealth.js'
import './InboxHealthModal.css'

const LIST_LIMIT = 5

function formatSize(bytes, language) {
    const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte']
    let index = 0
    while (bytes >= 1000 && index < units.length - 1) {
        bytes /= 1000
        index++
    }
    return new Intl.NumberFormat(language, {
        style: 'unit', unit: units[index], maximumFractionDigits: 1,
    }).format(bytes)
}

// The parent supplies cached inbox previews and owns the filter/navigation.
export default function InboxHealthModal({ open, ...props }) {
    return open ? <InboxHealthDialog {...props} /> : null
}

function InboxHealthDialog({ mails, timeZone, onClose, onFilterSender, returnFocusRef }) {
    const { t, i18n } = useTranslation()
    const id = useId()
    const dialogRef = useRef(null)
    const closeOnEscape = useEffectEvent(() => onClose?.())
    const health = useMemo(() => analyzeInboxHealth(mails, { timeZone, t }), [mails, timeZone, t])
    const { total, unread, unreadRatio, score, noisySenders, largestSenders, quietHours } = health
    const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' })
    const unreadSummary = (row) => t('{{unread}} of {{total}} unread', { unread: row.unread, total: row.total })

    useLayoutEffect(() => {
        const dialog = dialogRef.current
        const previous = returnFocusRef?.current || dialog.ownerDocument.activeElement
        if (dialog.showModal) dialog.showModal()
        else dialog.open = true
        const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
        return () => {
            release()
            if (dialog.open) dialog.close?.()
            if (previous?.isConnected) previous.focus({ preventScroll: true })
        }
    }, [returnFocusRef])

    return (
        <dialog
            className="inbox-health"
            ref={dialogRef}
            aria-modal="true"
            aria-labelledby={id}
            onCancel={(event) => {
                event.preventDefault()
                onClose?.()
            }}
        >
            <header className="inbox-health__header">
                <h2 id={id}>{t('Inbox health')}</h2>
                {total > 0 && (
                    <span className="inbox-health__score">
                        {t('Hygiene score')} <strong><bdi dir="ltr">{score}/100</bdi></strong>
                    </span>
                )}
                <button type="button" onClick={onClose} aria-label={t('Close')}>×</button>
            </header>
            <div className="inbox-health__body" role="region" aria-labelledby={id} tabIndex={0}>
                {total === 0 ? <p>{t('No cached mail to analyze yet.')}</p> : (
                    <>
                        <dl className="inbox-health__summary">
                            <div>
                                <dt>{t('Unread ratio')}</dt>
                                <dd>{percent.format(unreadRatio)}</dd>
                                <dd>{unreadSummary({ unread, total })}</dd>
                            </div>
                            <div>
                                <dt>{t('Noisy senders')}</dt>
                                <dd>{noisySenders.length}</dd>
                                <dd>{t('At least two unread messages each')}</dd>
                            </div>
                            <div>
                                <dt>{t('Suggested quiet hours')}</dt>
                                <dd>{quietHours ? <bdi dir="ltr">{formatQuietHours(quietHours)}</bdi> : '—'}</dd>
                                <dd>{quietHours
                                    ? t('Eight hours with the fewest arrivals')
                                    : t('No valid arrival times')}</dd>
                            </div>
                        </dl>

                        <section className="inbox-health__tips">
                            <h3>{t('Recommended actions')}</h3>
                            <ol>
                                {health.recommendations.map((tip) => <li key={tip}>{tip}</li>)}
                            </ol>
                        </section>

                        <section>
                            <h3 id={id + '-noisy'}>{t('Top noisy senders')}</h3>
                            {!noisySenders.length ? <p>{t('No repeat senders with unread mail.')}</p> : (
                                <ul className="inbox-health__list" aria-labelledby={id + '-noisy'}>
                                    {noisySenders.slice(0, LIST_LIMIT).map((row, index) => (
                                        <li key={row.sender}>
                                            <div>
                                                <strong id={id + '-sender-' + index}><bdi dir="ltr">{row.sender}</bdi></strong>
                                                <p>{unreadSummary(row)} · {percent.format(row.unreadRatio)}</p>
                                            </div>
                                            {onFilterSender && (
                                                <button
                                                    type="button"
                                                    aria-describedby={id + '-sender-' + index}
                                                    onClick={() => onFilterSender(row.sender)}
                                                >
                                                    {t('Filter by sender')}
                                                </button>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        <section>
                            <h3 id={id + '-largest'}>{t('Largest senders')}</h3>
                            {!largestSenders.length ? <p>{t('No size or attachment data available.')}</p> : (
                                <>
                                    <p>{t('Estimated from cached message sizes and attachment details.')}</p>
                                    <ul className="inbox-health__list" aria-labelledby={id + '-largest'}>
                                        {largestSenders.slice(0, LIST_LIMIT).map((row) => (
                                            <li key={row.sender}>
                                                <strong><bdi dir="ltr">{row.sender}</bdi></strong>
                                                <p>
                                                    {row.sizeBytes > 0 && <bdi>{formatSize(row.sizeBytes, i18n.language)}</bdi>}
                                                    {row.sizeBytes > 0 && row.attachmentCount > 0 && ' · '}
                                                    {row.attachmentCount > 0 && t('Attachments: {{total}}', { total: row.attachmentCount })}
                                                </p>
                                            </li>
                                        ))}
                                    </ul>
                                </>
                            )}
                        </section>
                    </>
                )}
            </div>
            <footer>{t('Calculated 100% locally from cached mail. Nothing leaves this device.')}</footer>
        </dialog>
    )
}
