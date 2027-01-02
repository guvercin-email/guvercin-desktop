import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { analyzeHeaders } from '../utils/v010Api.js'
import { isDesktopRuntime as isDesktopBackendAvailable } from '../utils/runtime.js'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
    DELAYED_HOP_THRESHOLD_MS,
    buildForensicsReport,
    formatDurationMs,
} from '../utils/headerForensics.js'
import './HeaderForensicsModal.css'

const AUTH_METHODS = [
    { key: 'spf', label: 'SPF' },
    { key: 'dkim', label: 'DKIM' },
    { key: 'dmarc', label: 'DMARC' },
    { key: 'arc', label: 'ARC' },
]

const VERDICT_MARKS = {
    pass: '✓',
    fail: '✕',
    softfail: '!',
    neutral: '–',
    none: '○',
}

const VERDICT_LABELS = {
    pass: 'Pass',
    fail: 'Fail',
    softfail: 'Soft fail',
    neutral: 'Neutral',
    none: 'None',
}

function LockIcon() {
    return (
        <svg className="header-forensics__icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none">
            <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
            <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    )
}

function WarningIcon() {
    return (
        <svg className="header-forensics__icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none">
            <path d="M8 2.25 14.25 13.5H1.75L8 2.25Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <path d="M8 6.25v3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="8" cy="11.75" r="0.85" fill="currentColor" />
        </svg>
    )
}

function formatHopTimestamp(isoString, language) {
    if (!isoString) return '—'
    const ms = Date.parse(isoString)
    if (!Number.isFinite(ms)) return isoString
    try {
        return new Intl.DateTimeFormat(language || undefined, {
            dateStyle: 'medium',
            timeStyle: 'medium',
        }).format(new Date(ms))
    } catch {
        return isoString
    }
}

export default function HeaderForensicsModal({
    useBackendApi = isDesktopBackendAvailable(),
    open = true,
    rawHeaders,
    message,
    subject,
    onClose,
    returnFocusRef,
}) {
    if (!open) return null
    const resolvedRawHeaders = typeof rawHeaders === 'string'
        ? rawHeaders
        : (message?.rawHeaders ?? message?.raw_headers ?? message?.headers ?? '')
    const resolvedSubject = subject || message?.subject || ''
    return (
        <HeaderForensicsDialog
            useBackendApi={useBackendApi}
            rawHeaders={resolvedRawHeaders}
            subject={resolvedSubject}
            onClose={onClose}
            returnFocusRef={returnFocusRef}
        />
    )
}

function HeaderForensicsDialog({ useBackendApi, rawHeaders, subject, onClose, returnFocusRef }) {
    const { t, i18n } = useTranslation()
    const baseId = useId()
    const dialogRef = useRef(null)
    const [showRawHeaders, setShowRawHeaders] = useState(false)
    const [copyStatus, setCopyStatus] = useState('')
    const closeOnEscape = useEffectEvent(() => onClose?.())

    const local = useMemo(() => buildForensicsReport(rawHeaders), [rawHeaders])

    const [remote, setRemote] = useState(null)
    useEffect(() => {
        if (!useBackendApi || !local.headerCount || typeof rawHeaders !== 'string') return
        const controller = new AbortController()
        const { signal } = controller
        async function sync() {
            const result = await analyzeHeaders({ rawHeaders }, { signal })
            if (!result.ok) return
            const anomalyDetails = [...local.anomalyDetails]
            function warn(code, message) {
                if (result.data[code] === true && !anomalyDetails.some(item => item.code === code)) {
                    anomalyDetails.push({ code, message, severity: 'warning' })
                }
            }
            warn('reply_to_mismatch', 'Reply-To domain differs from From domain')
            warn('return_path_mismatch', 'Return-Path domain differs from From domain')
            const { alignment } = local.authVerdicts
            const value = {
                ...local,
                authVerdicts: {
                    ...local.authVerdicts,
                    alignment: {
                        ...alignment,
                        replyToMismatch: alignment.replyToMismatch || result.data.reply_to_mismatch === true,
                        returnPathMismatch: alignment.returnPathMismatch || result.data.return_path_mismatch === true,
                    },
                },
                anomalyDetails,
                anomalies: anomalyDetails.map(item => item.message),
            }
            if (!signal.aborted) setRemote({ source: local, value })
        }
        // The synchronous report remains available on cancellation or backend errors.
        sync().catch(() => {})
        return () => controller.abort()
    }, [useBackendApi, local, rawHeaders])
    const report = useBackendApi && remote?.source === local ? remote.value : local
    const displaySubject = subject || report.metadata.subject || ''

    useLayoutEffect(() => {
        const node = dialogRef.current
        const previous = returnFocusRef?.current || node.ownerDocument.activeElement
        if (node.showModal) node.showModal()
        else node.open = true
        const release = createFocusTrap(node, { onEscape: closeOnEscape })
        return () => {
            release()
            if (node.open) node.close?.()
            if (previous?.isConnected) previous.focus({ preventScroll: true })
        }
    }, [returnFocusRef])

    const encryptedHopCount = report.hops.length - report.unencryptedHopCount
    const maxHopDelayMs = Math.max(
        1,
        ...report.hops.map((hop) => (typeof hop.hopDelayMs === 'number' ? hop.hopDelayMs : 0)),
    )

    async function handleCopyReportJson() {
        setCopyStatus('')
        try {
            if (!navigator?.clipboard?.writeText) {
                throw new Error('Clipboard unavailable')
            }
            await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
            setCopyStatus(t('Report JSON copied'))
        } catch {
            setCopyStatus(t('Could not copy to clipboard'))
        }
    }

    const titleId = `${baseId}-title`
    const descId = `${baseId}-desc`
    const anomaliesId = `${baseId}-anomalies`
    const authId = `${baseId}-auth`
    const timelineId = `${baseId}-timeline`
    const rawPanelId = `${baseId}-raw-headers`

    const hasHeaders = report.headerCount > 0
    const { authVerdicts } = report

    return (
        <dialog
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descId}
            className="header-forensics"
            onCancel={(event) => {
                event.preventDefault()
                onClose?.()
            }}
            onClick={(event) => {
                if (event.target === dialogRef.current) onClose?.()
            }}
            onKeyDown={(event) => {
                if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
            }}
        >
            <header className="header-forensics__header">
                <div className="header-forensics__title-group">
                    <h2 id={titleId}>{t('Header & delivery forensics')}</h2>
                    {displaySubject && (
                        <p className="header-forensics__subject">
                            <bdi>{displaySubject}</bdi>
                        </p>
                    )}
                </div>
                <div className="header-forensics__header-actions">
                    <button
                        type="button"
                        className="header-forensics__btn header-forensics__btn--primary"
                        onClick={handleCopyReportJson}
                    >
                        {t('Copy Report JSON')}
                    </button>
                    <button
                        type="button"
                        className="header-forensics__btn header-forensics__btn--close"
                        onClick={onClose}
                        aria-label={t('Close')}
                    >
                        {t('Close')}
                    </button>
                </div>
            </header>

            <div className="header-forensics__status-bar" role="status" aria-live="polite">
                {copyStatus}
            </div>

            <div className="header-forensics__body" role="region" aria-labelledby={titleId} tabIndex={0}>
                {!hasHeaders ? (
                    <p className="header-forensics__empty">{t('No raw email headers available to analyze.')}</p>
                ) : (
                    <>
                        <dl className="header-forensics__summary">
                            <div className="header-forensics__stat">
                                <dt>{t('Delivery hops')}</dt>
                                <dd><bdi dir="ltr">{report.hops.length}</bdi></dd>
                            </div>
                            <div className="header-forensics__stat">
                                <dt>{t('Total delivery time')}</dt>
                                <dd><bdi dir="ltr">{formatDurationMs(report.totalDeliveryMs)}</bdi></dd>
                            </div>
                            <div
                                className="header-forensics__stat"
                                data-tone={report.unencryptedHopCount > 0 ? 'warning' : 'success'}
                            >
                                <dt>{t('TLS hops')}</dt>
                                <dd>
                                    <bdi dir="ltr">{encryptedHopCount}/{report.hops.length}</bdi>
                                </dd>
                            </div>
                            <div
                                className="header-forensics__stat"
                                data-tone={report.anomalies.length > 0 ? 'warning' : 'success'}
                            >
                                <dt>{t('Anomalies')}</dt>
                                <dd><bdi dir="ltr">{report.anomalies.length}</bdi></dd>
                            </div>
                        </dl>

                        {report.anomalyDetails.length > 0 ? (
                            <section
                                className="header-forensics__anomalies"
                                role="alert"
                                aria-labelledby={anomaliesId}
                            >
                                <h3 id={anomaliesId}>{t('Anomaly warnings')}</h3>
                                <ul className="header-forensics__anomaly-list">
                                    {report.anomalyDetails.map((item) => (
                                        <li
                                            key={item.code}
                                            className="header-forensics__anomaly-item"
                                            data-severity={item.severity}
                                        >
                                            <span className="header-forensics__anomaly-mark" aria-hidden="true">
                                                {item.severity === 'danger' ? '✕' : '!'}
                                            </span>
                                            <span>{t(item.message)}</span>
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        ) : (
                            <p className="header-forensics__clean-note">
                                {t('No delivery or alignment anomalies detected.')}
                            </p>
                        )}

                        <section className="header-forensics__section" aria-labelledby={authId}>
                            <div className="header-forensics__section-head">
                                <h3 id={authId}>{t('Authentication chain')}</h3>
                                {authVerdicts.authservId && (
                                    <span className="header-forensics__meta">
                                        {t('Reported by')} <bdi dir="ltr">{authVerdicts.authservId}</bdi>
                                    </span>
                                )}
                            </div>
                            <ul className="header-forensics__verdicts">
                                {AUTH_METHODS.map(({ key, label }) => {
                                    const verdict = authVerdicts[key] || 'none'
                                    return (
                                        <li
                                            key={key}
                                            className="header-forensics__verdict-chip"
                                            data-method={key}
                                            data-verdict={verdict}
                                        >
                                            <span className="header-forensics__verdict-method" dir="ltr">{label}</span>
                                            <span className="header-forensics__verdict-state">
                                                <span aria-hidden="true">{VERDICT_MARKS[verdict] || '○'}</span>{' '}
                                                {t(VERDICT_LABELS[verdict] || 'None')}
                                            </span>
                                            {key === 'dkim' && authVerdicts.signingDomain && (
                                                <code className="header-forensics__signing-domain" dir="ltr">
                                                    d={authVerdicts.signingDomain}
                                                </code>
                                            )}
                                        </li>
                                    )
                                })}
                            </ul>
                            {(authVerdicts.domains.from || authVerdicts.domains.returnPath || authVerdicts.domains.replyTo) && (
                                <dl className="header-forensics__domains">
                                    {authVerdicts.domains.from && (
                                        <div>
                                            <dt>{t('From domain')}</dt>
                                            <dd><code dir="ltr">{authVerdicts.domains.from}</code></dd>
                                        </div>
                                    )}
                                    {authVerdicts.domains.returnPath && (
                                        <div data-mismatch={authVerdicts.alignment.returnPathMismatch ? 'true' : 'false'}>
                                            <dt>{t('Return-Path domain')}</dt>
                                            <dd>
                                                <code dir="ltr">{authVerdicts.domains.returnPath}</code>
                                                {authVerdicts.alignment.returnPathMismatch && (
                                                    <span className="header-forensics__pill header-forensics__pill--warning">
                                                        {t('Mismatch')}
                                                    </span>
                                                )}
                                            </dd>
                                        </div>
                                    )}
                                    {authVerdicts.domains.replyTo && (
                                        <div data-mismatch={authVerdicts.alignment.replyToMismatch ? 'true' : 'false'}>
                                            <dt>{t('Reply-To domain')}</dt>
                                            <dd>
                                                <code dir="ltr">{authVerdicts.domains.replyTo}</code>
                                                {authVerdicts.alignment.replyToMismatch && (
                                                    <span className="header-forensics__pill header-forensics__pill--warning">
                                                        {t('Mismatch')}
                                                    </span>
                                                )}
                                            </dd>
                                        </div>
                                    )}
                                </dl>
                            )}
                        </section>

                        <section className="header-forensics__section" aria-labelledby={timelineId}>
                            <h3 id={timelineId}>{t('Delivery waterfall')}</h3>
                            {report.hops.length === 0 ? (
                                <p className="header-forensics__empty">
                                    {t('No Received headers found in this message.')}
                                </p>
                            ) : (
                                <ol className="header-forensics__timeline">
                                    {report.hops.map((hop) => {
                                        const delayMs = typeof hop.hopDelayMs === 'number' ? hop.hopDelayMs : 0
                                        const isDelayed = delayMs > DELAYED_HOP_THRESHOLD_MS
                                        const barPercent = hop.index === 1 || delayMs === 0
                                            ? 0
                                            : Math.max(4, Math.min(100, Math.round((delayMs / maxHopDelayMs) * 100)))

                                        return (
                                            <li
                                                key={`${hop.index}-${hop.timestamp || 'no-ts'}`}
                                                className="header-forensics__hop"
                                                data-tls={hop.tlsEncrypted ? 'encrypted' : 'unencrypted'}
                                                data-delayed={isDelayed ? 'true' : 'false'}
                                            >
                                                <div className="header-forensics__hop-top">
                                                    <span className="header-forensics__hop-index" dir="ltr">
                                                        #{hop.index}
                                                    </span>
                                                    <div className="header-forensics__hop-route">
                                                        <bdi dir="ltr">{hop.fromHost || t('Origin')}</bdi>
                                                        <span className="header-forensics__arrow" aria-hidden="true">→</span>
                                                        <bdi dir="ltr">{hop.byHost || t('Unknown host')}</bdi>
                                                    </div>
                                                    <div className="header-forensics__hop-badges">
                                                        {hop.protocol && (
                                                            <span className="header-forensics__pill" dir="ltr">
                                                                {hop.protocol}
                                                            </span>
                                                        )}
                                                        <span
                                                            className={hop.tlsEncrypted
                                                                ? 'header-forensics__pill header-forensics__pill--success'
                                                                : 'header-forensics__pill header-forensics__pill--warning'}
                                                        >
                                                            {hop.tlsEncrypted ? <LockIcon /> : <WarningIcon />}
                                                            {hop.tlsEncrypted
                                                                ? (hop.tlsVersion || t('TLS'))
                                                                : t('Unencrypted')}
                                                        </span>
                                                        {hop.clockSkew && (
                                                            <span className="header-forensics__pill header-forensics__pill--warning">
                                                                {t('Clock skew')}
                                                            </span>
                                                        )}
                                                        {isDelayed && (
                                                            <span className="header-forensics__pill header-forensics__pill--danger">
                                                                {t('Delayed (>60s)')}
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>

                                                <div className="header-forensics__hop-waterfall">
                                                    <time
                                                        className="header-forensics__timestamp"
                                                        dateTime={hop.timestamp || undefined}
                                                        dir="ltr"
                                                    >
                                                        {formatHopTimestamp(hop.timestamp, i18n.language)}
                                                    </time>
                                                    <div className="header-forensics__bar-wrap">
                                                        <div className="header-forensics__bar-track" aria-hidden="true">
                                                            <div
                                                                className="header-forensics__bar-fill"
                                                                data-delayed={isDelayed ? 'true' : 'false'}
                                                                style={{ width: `${barPercent}%` }}
                                                            />
                                                        </div>
                                                        <span className="header-forensics__delay" dir="ltr">
                                                            {hop.index === 1
                                                                ? t('Origin hop')
                                                                : formatDurationMs(hop.hopDelayMs)}
                                                        </span>
                                                    </div>
                                                </div>
                                            </li>
                                        )
                                    })}
                                </ol>
                            )}
                        </section>

                        <section className="header-forensics__section">
                            <div className="header-forensics__raw-controls">
                                <button
                                    type="button"
                                    className="header-forensics__btn"
                                    aria-expanded={showRawHeaders}
                                    aria-controls={rawPanelId}
                                    onClick={() => setShowRawHeaders((prev) => !prev)}
                                >
                                    {showRawHeaders ? t('Hide raw headers') : t('Show raw headers')} ({report.headerCount})
                                </button>
                            </div>
                            <div
                                id={rawPanelId}
                                className="header-forensics__raw-panel"
                                hidden={!showRawHeaders}
                            >
                                <pre className="header-forensics__raw-pre" dir="ltr">
                                    <code>{rawHeaders.trim()}</code>
                                </pre>
                            </div>
                        </section>
                    </>
                )}
            </div>

            <footer id={descId} className="header-forensics__footer">
                {t('Analyzed 100% locally in guvercin from raw message headers. Nothing leaves this device.')}
            </footer>
        </dialog>
    )
}
