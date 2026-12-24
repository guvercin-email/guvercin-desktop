import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { downloadDiagnosticsBundle, formatDiagnosticsBundle } from '../utils/diagnosticsApi.js'
import { copyTextToClipboard } from '../utils/externalLinks.js'
import './SyncDoctorCard.css'

const DATABASE_CHECKS = ['sqlite_integrity', 'fts5_consistency']
const ACCOUNT_CHECKS = ['stranded_missing_bodies', 'stuck_outbox']
const STATUSES = new Set(['ok', 'warning', 'error', 'unavailable'])

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

function readDatabaseCheck(check, entry) {
    const { passed, failed, blocked, skipped } = entry ?? {}
    if (![passed, failed, blocked, skipped].every(isCount)) return null
    let status = 'unavailable'
    if (failed > 0) status = 'error'
    else if (passed > 0) status = blocked > 0 || skipped > 0 ? 'warning' : 'ok'
    return { check, status, count: null }
}

function readAccountCheck(check, entry) {
    const { count, checked_accounts, blocked_accounts, skipped_accounts } = entry ?? {}
    if (![count, checked_accounts, blocked_accounts, skipped_accounts].every(isCount)) return null
    if (checked_accounts === 0) return { check, status: 'unavailable', count: null }
    const status = count > 0 || blocked_accounts > 0 || skipped_accounts > 0 ? 'warning' : 'ok'
    return { check, status, count }
}

function countBucket(count) {
    if (count === null) return 'unknown'
    if (count === 0 || count === 1) return String(count)
    if (count < 10) return '2–9'
    if (count < 100) return '10–99'
    return '100+'
}

export function readSyncDoctorChecks(bundle) {
    const source = bundle?.sync_doctor
    if (!source || typeof source !== 'object') return null

    const checkIds = [...DATABASE_CHECKS, ...ACCOUNT_CHECKS]
    const checks = [
        ...DATABASE_CHECKS.map((check) => readDatabaseCheck(check, source[check])),
        ...ACCOUNT_CHECKS.map((check) => readAccountCheck(check, source[check])),
    ]
    if (!checks.some(Boolean)) return null
    return checks.map((entry, index) => entry ?? { check: checkIds[index], status: 'unavailable', count: null })
}

export function buildSyncDoctorReport(checks) {
    // Construct the report from fixed identifiers and count buckets. Raw diagnostics,
    // including any backend error text or account metadata, stay out of the file.
    return {
        schema_version: 2,
        scope: 'local_only',
        checks: [...DATABASE_CHECKS, ...ACCOUNT_CHECKS].map((check) => {
            const entry = checks.find((entry) => entry.check === check)
            const status = STATUSES.has(entry?.status) ? entry.status : 'unavailable'
            const result = { check, status }
            if (ACCOUNT_CHECKS.includes(check)) {
                result.count = countBucket(status !== 'unavailable' && isCount(entry?.count) ? entry.count : null)
            }
            return result
        }),
    }
}

export default function SyncDoctorCard() {
    const { t, i18n } = useTranslation()
    const id = useId()
    const requestRef = useRef(null)
    const exportRef = useRef(false)
    const [checking, setChecking] = useState(false)
    const [checks, setChecks] = useState(null)
    const [exporting, setExporting] = useState(false)
    const [feedback, setFeedback] = useState('')

    useEffect(() => () => requestRef.current?.abort(), [])

    const runChecks = async () => {
        if (requestRef.current || exportRef.current) return
        const request = new AbortController()
        requestRef.current = request
        setChecks(null)
        setFeedback('')
        setChecking(true)
        try {
            const response = await apiFetch('/api/security/diagnostics', {
                method: 'GET',
                cache: 'no-store',
                redirect: 'error',
                signal: request.signal,
            })
            const results = response.ok ? readSyncDoctorChecks(await response.json()) : null
            if (request.signal.aborted) return
            if (!results) {
                setFeedback('checkFailed')
                return
            }
            setChecks(results)
        } catch {
            if (!request.signal.aborted) setFeedback('checkFailed')
        } finally {
            if (requestRef.current === request) {
                requestRef.current = null
                if (!request.signal.aborted) setChecking(false)
            }
        }
    }

    const shareReport = async (action) => {
        if (!checks || requestRef.current || exportRef.current) return
        exportRef.current = true
        setExporting(true)
        setFeedback('')
        try {
            const report = buildSyncDoctorReport(checks)
            if (action === 'copy') {
                await copyTextToClipboard(formatDiagnosticsBundle(report), { throwOnError: true })
                setFeedback('copied')
            } else {
                const { status } = await downloadDiagnosticsBundle(report, 'guvercin-diagnostics.json')
                setFeedback(status)
            }
        } catch {
            setFeedback(action === 'copy' ? 'copyFailed' : 'downloadFailed')
        } finally {
            exportRef.current = false
            setExporting(false)
        }
    }

    const labels = {
        sqlite_integrity: t('Database integrity'),
        fts5_consistency: t('Search index consistency'),
        stranded_missing_bodies: t('Missing cached message bodies'),
        stuck_outbox: t('Stuck outbox items'),
    }
    const statuses = {
        ok: t('OK'),
        warning: t('Warning'),
        error: t('Error'),
        unavailable: t('Not checked'),
    }
    const messages = {
        checkFailed: t('Could not run health checks.'),
        copyFailed: t('Could not copy the report.'),
        downloadFailed: t('Could not export local diagnostics.'),
        copied: t('Copied'),
        saved: t('Local diagnostics saved.'),
        started: t('Local diagnostics download started.'),
    }
    const failed = ['checkFailed', 'copyFailed', 'downloadFailed'].includes(feedback)
    const numberFormat = new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language)

    return (
        <section className="sync-doctor" aria-labelledby={id}>
            <div className="sync-doctor__header">
                <h4 id={id}>{t('Sync & Health Doctor')}</h4>
                <button type="button" className="sp-save-btn" onClick={runChecks} disabled={checking || exporting}>
                    {t('Check now')}
                </button>
            </div>
            <div aria-live="polite" aria-busy={checking}>
                {checks && (
                    <dl className="sync-doctor__checks">
                        {checks.map(({ check, status, count }) => (
                            <div className="sync-doctor__check" key={check}>
                                <dt>{labels[check]}</dt>
                                <dd>
                                    {count !== null && <span className="sync-doctor__count">{numberFormat.format(count)}</span>}
                                    <span className={`sync-doctor__badge sync-doctor__badge--${status}`}>{statuses[status]}</span>
                                </dd>
                            </div>
                        ))}
                    </dl>
                )}
            </div>
            {checks && (
                <div className="sync-doctor__actions">
                    <button type="button" className="sp-save-btn sync-doctor__secondary" disabled={exporting} onClick={() => shareReport('copy')}>
                        {t('Copy redacted report')}
                    </button>
                    <button type="button" className="sp-save-btn sync-doctor__secondary" disabled={exporting} onClick={() => shareReport('download')}>
                        {t('Download redacted report')}
                    </button>
                </div>
            )}
            <div role="status">{checking ? t('Running health checks…') : !failed && messages[feedback]}</div>
            <div role="alert" className="sync-doctor__error">{failed && messages[feedback]}</div>
        </section>
    )
}
