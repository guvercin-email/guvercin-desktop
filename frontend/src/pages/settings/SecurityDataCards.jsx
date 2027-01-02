import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch, downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../../utils/api'
import {
    BACKUP_INTERVALS, BACKUP_PASSPHRASE_MAX_BYTES, BACKUP_RETENTION_MAX, BACKUP_RETENTION_MIN, exportBackup, getBackupSchedule, inspectBackup,
    restoreBackup, runScheduledBackupNow, saveBackupSchedule, snapshotBackupSettings,
} from '../../utils/backupApi.js'
import MailImportModal, { FilePicker } from '../../components/MailImportModal.jsx'
import PgpKeyManager from '../../components/PgpKeyManager.jsx'
import { LocalAiError } from '../../components/LocalAiPanel.jsx'
import SyncDoctorCard from '../../components/SyncDoctorCard.jsx'
import TravelReadinessCard from '../../components/TravelReadinessCard.jsx'
import ColdVaultModal from '../../components/ColdVaultModal.jsx'
import CacheBudgetCard from '../../components/CacheBudgetCard.jsx'
import { loadLocalMailHeaders } from '../../utils/localMailSnapshot.js'
import { getStorageSummary } from '../../utils/storageApi.js'
import { getLocalAiPreferences, loadLocalAiModels, saveLocalAiPreferences, useLocalAiPreferences } from '../../utils/localAiApi.js'
import { notify } from '../../utils/notify.js'
import { HighlightMatch } from './settingsShared.jsx'

const INTERVAL_LABELS = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }

function scheduleDraft(view) {
    return {
        enabled: Boolean(view.enabled),
        interval: view.interval || 'daily',
        retentionCount: view.retention_count ?? 5,
        // An empty field means the default folder; show the path as a hint instead.
        backupDir: view.backup_dir && view.backup_dir !== view.default_backup_dir ? view.backup_dir : '',
        mode: view.mode || 'lightweight',
    }
}

async function loadBackupSettingsSnapshot(t, signal) {
    const response = await apiFetch('/api/auth/accounts', { signal })
    if (!response.ok) throw new Error(t('Unable to load accounts. Please try again.'))
    const { accounts } = await response.json()
    return snapshotBackupSettings(accounts)
}

function scheduledArchiveTime(path) {
    // The API only exposes the latest attempt time. Its retained archive name
    // includes the successful archive's UTC timestamp, with optional subseconds.
    const match = /(?:^|[/\\])Guvercin-auto-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:_\d{9})?\.guvercin-backup$/.exec(path)
    if (!match) return null
    const [, year, month, day, hour, minute, second] = match
    const timestamp = `${year}-${month}-${day}T${hour}:${minute}:${second}Z`
    return Number.isNaN(Date.parse(timestamp)) ? null : timestamp
}

function AutomaticBackupSection({ searchQuery }) {
    const { t, i18n } = useTranslation()
    const id = useId()
    const [schedule, setSchedule] = useState(null)
    const [draft, setDraft] = useState(null)
    const [passphrase, setPassphrase] = useState('')
    const [confirmation, setConfirmation] = useState('')
    const [operation, setOperation] = useState(null)
    const [loadAttempt, setLoadAttempt] = useState(0)
    const [loadFailed, setLoadFailed] = useState(false)
    const [validation, setValidation] = useState('')
    const operationRef = useRef(null)
    const confirmationRef = useRef(null)
    const passphraseRef = useRef(null)
    const busy = operation !== null

    useLayoutEffect(() => () => operationRef.current?.abort(), [])

    useEffect(() => {
        const controller = new AbortController()
        getBackupSchedule({ signal: controller.signal })
            .then((view) => {
                if (controller.signal.aborted) return
                setSchedule(view)
                setDraft(scheduleDraft(view))
            })
            .catch(() => {
                if (!controller.signal.aborted) setLoadFailed(true)
            })
        return () => controller.abort()
    }, [loadAttempt])

    const formatDate = (value) => new Date(value).toLocaleString(i18n.language)
    const update = (patch) => setDraft((current) => ({ ...current, ...patch }))
    const needsPassphrase = draft?.enabled && !schedule?.has_passphrase
    const clearPassphrase = () => {
        setPassphrase('')
        setConfirmation('')
        setValidation('')
    }

    const runOperation = async (kind, action) => {
        if (operationRef.current) return
        const controller = new AbortController()
        operationRef.current = controller
        setOperation(kind)
        try {
            await action(controller.signal)
        } finally {
            operationRef.current = null
            if (!controller.signal.aborted) setOperation(null)
        }
    }

    const handleSave = (event) => {
        event.preventDefault()
        if (operationRef.current || !draft) return
        if ((needsPassphrase && !passphrase)
            || (draft.enabled && new TextEncoder().encode(passphrase).length > BACKUP_PASSPHRASE_MAX_BYTES)) {
            setValidation('length')
            passphraseRef.current?.focus()
            return
        }
        if (draft.enabled && passphrase !== confirmation) {
            setValidation('mismatch')
            confirmationRef.current?.focus()
            return
        }
        const submitted = draft.enabled ? draft : { ...scheduleDraft(schedule), enabled: false }
        const submittedPassphrase = submitted.enabled ? passphrase : ''
        clearPassphrase()
        void runOperation('save', async (signal) => {
            try {
                const clientSettings = submitted.enabled ? await loadBackupSettingsSnapshot(t, signal) : undefined
                if (signal.aborted) return
                const view = await saveBackupSchedule({ ...submitted, passphrase: submittedPassphrase, clientSettings })
                if (signal.aborted) return
                setSchedule(view)
                setDraft(scheduleDraft(view))
                notify.success(t('Automatic backup settings saved.'))
            } catch (error) {
                if (!signal.aborted) notify.error(error, { t, fallback: 'Could not save the automatic backup settings.' })
            }
        })
    }

    const handleRunNow = () => runOperation('run', async (signal) => {
        try {
            const view = await runScheduledBackupNow()
            if (signal.aborted) return
            setSchedule(view)
            notify.success(t('Encrypted backup saved.'))
        } catch (error) {
            if (signal.aborted) return
            notify.error(error, { t, fallback: 'Could not export the encrypted backup.' })
            const view = await getBackupSchedule({ signal }).catch(() => null)
            if (view && !signal.aborted) setSchedule(view)
        }
    })

    const failed = schedule?.last_status === 'failed'
    const successAt = failed
        ? scheduledArchiveTime(schedule.last_file)
        : schedule?.last_run_at

    return (
        <section className="sp-automatic-backup" aria-labelledby={`${id}-title`}>
            <h4 id={`${id}-title`}>
                <HighlightMatch text={t('Automatic backups')} query={searchQuery} />
            </h4>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Save an encrypted backup to a folder on this device on a schedule. The passphrase is kept in your system keychain until you turn automatic backups off.')}
                    query={searchQuery}
                />
            </p>
            {loadFailed && (
                <div>
                    <p role="alert">{t('Could not load the automatic backup settings.')}</p>
                    <button type="button" className="settings-secondary-button" onClick={() => {
                        setLoadFailed(false)
                        setLoadAttempt((attempt) => attempt + 1)
                    }}>{t('Try again')}</button>
                </div>
            )}
            {!draft && !loadFailed && <div role="status">{t('Loading…')}</div>}
            {draft && schedule && <form className="sp-server-form" onSubmit={handleSave} aria-busy={busy}>
                <div className="sp-automatic-backup__status" role="status">
                    {!schedule.last_run_at && !schedule.last_file && <div>{t('No automatic backup has run yet.')}</div>}
                    {(successAt || schedule.last_file) && (
                        <div>
                            {successAt && <div>{t('Last backup: {{date}}', { date: formatDate(successAt) })}</div>}
                            {schedule.last_file && <code><bdi>{schedule.last_file}</bdi></code>}
                        </div>
                    )}
                    {failed && (
                        <div className="sp-automatic-backup__failure">
                            <div>{t('Last backup failed: {{date}}', { date: formatDate(schedule.last_run_at) })}</div>
                            {schedule.last_error && <div>{t(schedule.last_error)}</div>}
                        </div>
                    )}
                    {schedule.enabled && schedule.next_run_at && (
                        <div>{t('Next backup: {{date}}', { date: formatDate(schedule.next_run_at) })}</div>
                    )}
                </div>
                <div className="sp-automatic-backup__toggle">
                    <span className="sp-toggle-row__label" id={`${id}-enabled`}>{t('Back up automatically')}</span>
                    <button type="button" role="switch" aria-checked={draft.enabled} aria-labelledby={`${id}-enabled`}
                        className={`sp-toggle ${draft.enabled ? 'on' : ''}`} disabled={busy}
                        onClick={() => {
                            if (draft.enabled) clearPassphrase()
                            update({ enabled: !draft.enabled })
                        }}>
                        <span className="sp-toggle__knob" />
                    </button>
                </div>
                {draft.enabled && (
                    <div className="sp-automatic-backup__fields">
                        <div className="sp-form-field">
                            <label htmlFor={`${id}-interval`}>{t('Frequency')}</label>
                            <select id={`${id}-interval`} value={draft.interval} disabled={busy}
                                onChange={(event) => update({ interval: event.target.value })}>
                                {BACKUP_INTERVALS.map((interval) => (
                                    <option key={interval} value={interval}>{t(INTERVAL_LABELS[interval])}</option>
                                ))}
                            </select>
                        </div>
                        <div className="sp-form-field">
                            <label htmlFor={`${id}-mode`}>{t('Backup mode')}</label>
                            <select id={`${id}-mode`} value={draft.mode} disabled={busy}
                                onChange={(event) => update({ mode: event.target.value })}>
                                <option value="lightweight">{t('Lightweight backup')}</option>
                                <option value="full">{t('Full backup')}</option>
                            </select>
                        </div>
                        <div className="sp-form-field">
                            <label htmlFor={`${id}-keep`}>{t('Backups to keep')}</label>
                            <input id={`${id}-keep`} type="number" inputMode="numeric" required disabled={busy}
                                min={BACKUP_RETENTION_MIN} max={BACKUP_RETENTION_MAX} step={1}
                                value={draft.retentionCount} onChange={(event) => update({ retentionCount: event.target.value })} />
                        </div>
                        <div className="sp-form-field sp-automatic-backup__wide">
                            <label htmlFor={`${id}-dir`}>{t('Backup folder')}</label>
                            <input id={`${id}-dir`} type="text" spellCheck={false} autoComplete="off" disabled={busy}
                                placeholder={schedule.default_backup_dir} aria-describedby={`${id}-dir-hint`}
                                value={draft.backupDir} onChange={(event) => update({ backupDir: event.target.value })} />
                            <small id={`${id}-dir-hint`}>{t('Leave empty to use the default folder.')}</small>
                        </div>
                        <div className="sp-form-field">
                            <label htmlFor={`${id}-passphrase`}>{t('Backup passphrase')}</label>
                            <input ref={passphraseRef} id={`${id}-passphrase`} type="password" autoComplete="new-password" disabled={busy}
                                required={needsPassphrase} aria-invalid={validation === 'length' || undefined}
                                aria-describedby={validation === 'length' ? `${id}-validation` : schedule.has_passphrase ? `${id}-passphrase-hint` : undefined}
                                value={passphrase} onChange={(event) => {
                                    setPassphrase(event.target.value)
                                    setValidation('')
                                }} />
                        </div>
                        <div className="sp-form-field">
                            <label htmlFor={`${id}-confirm`}>{t('Confirm backup passphrase')}</label>
                            <input ref={confirmationRef} id={`${id}-confirm`} type="password" autoComplete="new-password" disabled={busy}
                                required={needsPassphrase || Boolean(passphrase)}
                                aria-invalid={validation === 'mismatch' || undefined}
                                aria-describedby={validation === 'mismatch' ? `${id}-validation` : undefined}
                                value={confirmation} onChange={(event) => {
                                    setConfirmation(event.target.value)
                                    setValidation('')
                                }} />
                        </div>
                        {schedule.has_passphrase && (
                            <small id={`${id}-passphrase-hint`} className="sp-automatic-backup__wide">
                                {t('A passphrase is saved in your system keychain. Enter a new one only to replace it.')}
                            </small>
                        )}
                    </div>
                )}
                {validation && (
                    <div id={`${id}-validation`} className="sp-form-message sp-form-message--error" role="alert">
                        {validation === 'length'
                            ? t('A backup passphrase of 1 to 1024 bytes is required.')
                            : t('The backup passphrases do not match.')}
                    </div>
                )}
                <div className="sp-automatic-backup__actions">
                    <button type="submit" className="sp-save-btn" disabled={busy}>{operation === 'save' ? t('Saving…') : t('Save')}</button>
                    {schedule.enabled && schedule.has_passphrase && (
                        <button type="button" className="settings-secondary-button" disabled={busy} onClick={handleRunNow}>{t('Back up now')}</button>
                    )}
                </div>
            </form>}
        </section>
    )
}

function EncryptedBackupCard({ searchQuery }) {
    const { t, i18n } = useTranslation()
    const id = useId()
    const [mode, setMode] = useState('lightweight')
    const [exportPassphrase, setExportPassphrase] = useState('')
    const [confirmation, setConfirmation] = useState('')
    const [file, setFile] = useState(null)
    const [importPassphrase, setImportPassphrase] = useState('')
    const [summary, setSummary] = useState(null)
    const [busy, setBusy] = useState(false)

    const formatCount = new Intl.NumberFormat(i18n.language)

    const handleExport = async (event) => {
        event.preventDefault()
        if (busy || !exportPassphrase || !confirmation) return
        if (exportPassphrase !== confirmation) {
            notify.warning(t('The backup passphrases do not match.'))
            return
        }

        setBusy(true)
        setExportPassphrase('')
        setConfirmation('')
        try {
            const response = await apiFetch('/api/auth/accounts')
            if (!response.ok) throw new Error(t('Unable to load accounts. Please try again.'))
            const { accounts } = await response.json()
            const { blob, filename } = await exportBackup(exportPassphrase, snapshotBackupSettings(accounts), mode)
            if (isNativeDownloadAvailable()) {
                if (await saveNativeDownload(blob, filename) === 'saved') {
                    notify.info(t('Encrypted backup saved.'))
                }
            } else {
                downloadBlob(blob, filename)
                notify.info(t('Encrypted backup download started.'))
            }
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not export the encrypted backup.' })
        } finally {
            setBusy(false)
        }
    }

    const handleInspect = async (event) => {
        event.preventDefault()
        if (busy || !file || !importPassphrase) return

        setBusy(true)
        setSummary(null)
        setImportPassphrase('')
        try {
            setSummary(await inspectBackup(importPassphrase, file))
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not inspect the encrypted backup.' })
        } finally {
            setBusy(false)
        }
    }

    const handleRestore = async () => {
        if (busy || !file || !summary || !importPassphrase) return

        setBusy(true)
        setImportPassphrase('')
        try {
            const { restored_accounts, missing_accounts, incompatible_accounts = [] } = await restoreBackup(importPassphrase, file)
            if (missing_accounts.length) {
                notify.warning(t('Accounts restored: {{restored}}. Accounts skipped because they are not set up on this device: {{skipped}}.', {
                    restored: restored_accounts.length,
                    skipped: missing_accounts.length,
                }))
            } else {
                notify.info(t('Backup restored. Accounts restored: {{count}}.', { count: restored_accounts.length }))
            }
            if (incompatible_accounts.length) {
                notify.warning(t('Accounts skipped because the provider differs: {{accounts}}.', {
                    accounts: incompatible_accounts.join(', '),
                }))
            }
            setSummary(null)
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not restore the encrypted backup.' })
        } finally {
            setBusy(false)
        }
    }

    return (
        <section className="sp-backup-card" aria-labelledby={`${id}-title`} aria-busy={busy}>
            <h3 id={`${id}-title`} tabIndex={-1}>
                <HighlightMatch text={t('Encrypted Profile Backup (.guvercin-backup)')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">{t('Save an encrypted backup of your profile. Keep the passphrase to inspect or restore it later.')}</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: 20 }}>
                <form className="sp-server-form" onSubmit={handleExport}>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-mode`}>{t('Backup mode')}</label>
                        <select id={`${id}-mode`} value={mode} disabled={busy} aria-describedby={`${id}-mode-description`}
                            onChange={(event) => setMode(event.target.value)}>
                            <option value="lightweight">{t('Lightweight backup')}</option>
                            <option value="full">{t('Full backup')}</option>
                        </select>
                        <small id={`${id}-mode-description`}>{mode === 'full'
                            ? t('Profile settings, cached email, calendar events, contacts, and tasks.')
                            : t('Profile settings, rules, saved searches, identities, and signatures.')}</small>
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-export`}>{t('New backup passphrase')}</label>
                        <input id={`${id}-export`} type="password" autoComplete="new-password" required disabled={busy}
                            value={exportPassphrase} onChange={(event) => setExportPassphrase(event.target.value)} />
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-confirm`}>{t('Confirm backup passphrase')}</label>
                        <input id={`${id}-confirm`} type="password" autoComplete="new-password" required disabled={busy}
                            value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
                    </div>
                    <button type="submit" className="sp-save-btn" disabled={busy}>{t('Export backup')}</button>
                </form>
                <form className="sp-server-form" onSubmit={handleInspect}>
                    <FilePicker label={t('Backup file')} file={file} accept=".guvercin-backup" disabled={busy}
                        onChange={(selectedFile) => {
                            setFile(selectedFile)
                            setSummary(null)
                            setImportPassphrase('')
                        }} />
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-import`}>{t('Backup passphrase')}</label>
                        <input id={`${id}-import`} type="password" autoComplete="off" required disabled={busy}
                            value={importPassphrase} onChange={(event) => setImportPassphrase(event.target.value)} />
                    </div>
                    <button type="submit" className="settings-secondary-button" disabled={busy || !file}>{t('Inspect backup')}</button>
                    {summary && (
                        <div className="sp-form-message" style={{ border: '1px solid var(--c-border-1)' }}>
                            <div role="status">
                                <strong>{t('Backup preview')}</strong>
                                <div>{summary.mode === 'full' ? t('Full backup') : t('Lightweight backup')}</div>
                                <div>{t('Created {{date}} · Format version {{version}}', {
                                    date: new Date(summary.created_at).toLocaleString(i18n.language),
                                    version: summary.version,
                                })}</div>
                                <div>{t('Accounts: {{accounts}} · Rules: {{rules}} · Saved searches: {{searches}} · Identities: {{identities}} · Signatures: {{signatures}}', {
                                    accounts: summary.account_count,
                                    rules: summary.rules_count,
                                    searches: summary.saved_searches_count,
                                    identities: summary.identities_count,
                                    signatures: summary.signatures_count,
                                })}</div>
                                {summary.mode === 'full' && (
                                    <>
                                        <div>{t('Messages: {{messages}} · Calendar events: {{events}} · Contacts: {{contacts}} · Tasks: {{tasks}}', {
                                            messages: formatCount.format(summary.message_count),
                                            events: formatCount.format(summary.calendar_count),
                                            contacts: formatCount.format(summary.contact_count),
                                            tasks: formatCount.format(summary.task_count),
                                        })}</div>
                                        <div>{t('Compressed payload: {{payload}} bytes · Uncompressed: {{uncompressed}} bytes', {
                                            payload: formatCount.format(summary.payload_bytes),
                                            uncompressed: formatCount.format(summary.uncompressed_bytes),
                                        })}</div>
                                    </>
                                )}
                            </div>
                            <p>{t('Restore merges backup data into matching accounts on this device. Enter the backup passphrase again to restore.')}</p>
                            <button type="button" className="sp-save-btn" disabled={busy || !importPassphrase} onClick={handleRestore}>
                                {t('Restore backup')}
                            </button>
                        </div>
                    )}
                </form>
            </div>
            <AutomaticBackupSection searchQuery={searchQuery} />
        </section>
    )
}

function LocalDiagnosticsCard({ searchQuery }) {
    const { t } = useTranslation()
    const id = useId()

    return (
        <section aria-labelledby={`${id}-title`} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
                <HighlightMatch text={t('Local Diagnostics')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Export a redacted local diagnostics report for troubleshooting. Passwords, tokens, email addresses, and message contents are never included.')}
                    query={searchQuery}
                />
            </p>
            <SyncDoctorCard />
        </section>
    )
}

function MailImportCard({ accountId, searchQuery }) {
    const { t } = useTranslation()
    const id = useId()
    const [open, setOpen] = useState(false)

    return (
        <section aria-labelledby={`${id}-title`} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
                <HighlightMatch text={t('Import MBOX / EML')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">
                <HighlightMatch
                    text={t('Import messages from an .mbox or .eml file, such as an export from Thunderbird or Apple Mail, into this account’s local mail cache.')}
                    query={searchQuery}
                />
            </p>
            <button
                type="button"
                className="sp-save-btn"
                onClick={() => setOpen(true)}
                disabled={!accountId}
                aria-haspopup="dialog"
            >
                {t('Import Mail…')}
            </button>
            {!accountId && (
                <p className="sp-section__desc">{t('Select an account to import mail into.')}</p>
            )}
            <MailImportModal open={open && Boolean(accountId)} accountId={accountId} onClose={() => setOpen(false)} />
        </section>
    )
}

// Plans a local archive from cached headers. Writing and opening encrypted vault
// files needs a native handler, which does not exist yet, so the dialog gets
// none and says that creating an archive is unavailable.
function ColdVaultCard({ accountId, searchQuery }) {
    const { t } = useTranslation()
    const id = useId()
    const request = useRef(null)
    const [busy, setBusy] = useState(false)
    const [failed, setFailed] = useState(false)
    const [messages, setMessages] = useState(null)

    useEffect(() => () => request.current?.abort(), [])

    const open = async () => {
        if (busy) return
        const controller = new AbortController()
        request.current = controller
        setBusy(true)
        setFailed(false)
        try {
            const rows = await loadLocalMailHeaders(accountId, controller.signal)
            if (!controller.signal.aborted) setMessages(rows)
        } catch {
            if (!controller.signal.aborted) setFailed(true)
        } finally {
            if (!controller.signal.aborted) setBusy(false)
        }
    }

    return (
        <section aria-labelledby={`${id}-title`} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
                <HighlightMatch text={t('Cold Vault')} query={searchQuery} />
            </h3>
            <p className="sp-section__desc">
                <HighlightMatch text={t('See how much old mail a local archive would hold.')} query={searchQuery} />
            </p>
            {/* aria-disabled keeps focus here, where the dialog returns it. */}
            <button type="button" className="settings-secondary-button" aria-haspopup="dialog"
                disabled={!accountId} aria-disabled={busy} onClick={open}>
                {t('Open Cold Vault')}
            </button>
            {busy && <p className="sp-section__desc" role="status">{t('Checking local data…')}</p>}
            {failed && <p className="sp-section__desc" role="alert">{t('Could not check all local data.')}</p>}
            <ColdVaultModal open={messages !== null} accountId={accountId} messages={messages ?? undefined}
                onClose={() => setMessages(null)} />
        </section>
    )
}

// The storage summary measures the cached bytes, but lists no single messages.
function CacheBudget({ accountId }) {
    const { t } = useTranslation()
    const [totals, setTotals] = useState(null)
    const [failed, setFailed] = useState(false)

    useEffect(() => {
        const controller = new AbortController()
        getStorageSummary(accountId, controller).then((summary) => {
            if (!Number.isSafeInteger(summary?.cached_body_bytes) || !Number.isSafeInteger(summary.attachment_bytes)) {
                throw new TypeError('Invalid storage summary')
            }
            if (!controller.signal.aborted) {
                setTotals({ totalBytes: summary.cached_body_bytes, attachmentBytes: summary.attachment_bytes })
            }
        }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
        return () => controller.abort()
    }, [accountId])

    return (
        <div style={{ marginTop: 24 }}>
            {totals ? <CacheBudgetCard accountId={accountId} totals={totals} />
                : <p className="sp-section__desc" role={failed ? 'alert' : 'status'}>
                    {failed ? t('Could not load mail storage usage.') : t('Analyzing mail storage…')}
                </p>}
        </div>
    )
}

/* ─── Encryption settings panel ─────────────────────────────────── */
export function EncryptionSettings({ accountId, searchQuery = '' }) {
    const { t } = useTranslation()
    const [dataEncrypted, setDataEncrypted] = useState(null)
    const [loading, setLoading] = useState(true)

    useEffect(() => {
        let active = true
        apiFetch('/api/security/settings')
            .then((r) => r.ok ? r.json() : Promise.reject(r))
            .then((data) => { if (active) setDataEncrypted(data.data_encrypted !== false) })
            .catch((err) => console.warn('[SettingsPage] Could not load the encryption status:', err))
            .finally(() => { if (active) setLoading(false) })
        return () => { active = false }
    }, [])

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Encryption')} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={t('Control how your data is protected at rest.')} query={searchQuery} />
            </p>
            {loading ? (
                <div className="sp-loading-row"><div className="sp-spinner" /><span>{t('Loading…')}</span></div>
            ) : (
                <div className="sp-toggle-row">
                    <div className="sp-toggle-row__info">
                        <span className="sp-toggle-row__label">
                            <HighlightMatch text={t('Encrypt stored data')} query={searchQuery} />
                        </span>
                        {dataEncrypted && (
                            <span className="sp-toggle-row__sub">
                                <HighlightMatch text={t('AES-256 (SQLCipher + XChaCha20) — all local data is encrypted')} query={searchQuery} />
                            </span>
                        )}
                    </div>
                    <span role="status">
                        {dataEncrypted === null ? t('Unknown') : dataEncrypted ? t('Enabled') : t('Disabled')}
                    </span>
                </div>
            )}
            <PgpKeyManager
                accountId={accountId}
                highlight={(text) => <HighlightMatch text={text} query={searchQuery} />}
            />
            <EncryptedBackupCard searchQuery={searchQuery} />
            <MailImportCard accountId={accountId} searchQuery={searchQuery} />
            <LocalDiagnosticsCard searchQuery={searchQuery} />
            <TravelReadinessCard accountId={accountId} highlight={text => <HighlightMatch text={text} query={searchQuery} />} />
            {accountId && <CacheBudget key={`budget-${accountId}`} accountId={accountId} />}
            <ColdVaultCard key={`vault-${accountId}`} accountId={accountId} searchQuery={searchQuery} />
        </div>
    )
}

export function LocalAiSettings({ searchQuery }) {
    const { t } = useTranslation()
    const { enabled, endpoint_url, provider, model } = useLocalAiPreferences()
    const id = useId()
    const [catalog, setCatalog] = useState(null)
    const [pending, setPending] = useState(false)
    const [error, setError] = useState('')
    const requestRef = useRef(null)
    useEffect(() => () => requestRef.current?.abort(), [])

    const update = (changes) => {
        setError('')
        try {
            saveLocalAiPreferences(changes)
            return true
        } catch {
            setError('save_failed')
            return false
        }
    }

    const changeConnection = (changes) => {
        requestRef.current?.abort()
        setPending(false)
        setCatalog(null)
        update(changes)
    }

    const loadModels = async () => {
        const request = new AbortController()
        requestRef.current?.abort()
        requestRef.current = request
        setPending(true)
        setError('')
        try {
            const models = await loadLocalAiModels({ signal: request.signal })
            const current = getLocalAiPreferences()
            if (request.signal.aborted || !current.enabled || current.endpoint_url !== endpoint_url || current.provider !== provider) return
            if (current.model && !models.includes(current.model)) update({ model: '' })
            setCatalog({ endpoint_url, provider, models })
        } catch (failure) {
            if (!request.signal.aborted) setError(failure.code || 'server_error')
        } finally {
            if (!request.signal.aborted) setPending(false)
        }
    }

    const models = catalog?.endpoint_url === endpoint_url && catalog.provider === provider
        ? catalog.models
        : null
    const options = models || (model ? [model] : [])
    // Dim the whole field (label included) while Local AI is off, not just the control.
    const fieldClass = `sp-form-field${enabled ? '' : ' sp-form-field--off'}`

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Local AI (Ollama — Offline Only)')} query={searchQuery} /></h2>
            <p className="sp-section__desc">{t('guvercin sends email text only to the local server you configure. Choose a model that runs on this device.')}</p>
            <div className="sp-toggle-row">
                <div className="sp-toggle-row__info">
                    <span id={`${id}-enabled`} className="sp-toggle-row__label">{t('Enable Local AI')}</span>
                </div>
                <button type="button" role="switch" aria-checked={enabled} aria-labelledby={`${id}-enabled`}
                    className={`sp-toggle ${enabled ? 'on' : ''}`} onClick={() => changeConnection({ enabled: !enabled })}>
                    <span className="sp-toggle__knob" />
                </button>
            </div>
            <div className={fieldClass}>
                <label htmlFor={`${id}-endpoint`}>{t('Endpoint URL')}</label>
                <input id={`${id}-endpoint`} className="sp-input" type="url" dir="ltr" spellCheck={false}
                    disabled={!enabled} value={endpoint_url} onChange={(event) => changeConnection({ endpoint_url: event.target.value })} />
            </div>
            <div className={fieldClass}>
                <label htmlFor={`${id}-provider`}>{t('Provider')}</label>
                <select id={`${id}-provider`} disabled={!enabled} value={provider} onChange={(event) => changeConnection({ provider: event.target.value })}>
                    <option value="ollama">{t('Ollama')}</option>
                    <option value="openai_compat">{t('OpenAI-compatible')}</option>
                </select>
            </div>
            <div className={fieldClass}>
                <button type="button" className="sp-save-btn" disabled={!enabled || pending || !endpoint_url.trim()} onClick={() => void loadModels()}>
                    {pending ? t('Loading models…') : t('Test & Load Models')}
                </button>
                {models?.length === 0 && <p className="sp-form-message" role="status">{t('The local server returned no models.')}</p>}
                {models?.length > 0 && <p className="sp-form-message sp-form-message--success" role="status">{t('Ready')}</p>}
                <LocalAiError code={error} />
            </div>
            <div className={fieldClass}>
                <label htmlFor={`${id}-model`}>{t('Model')}</label>
                <select id={`${id}-model`} disabled={!enabled || pending || !options.length} value={model} onChange={(event) => update({ model: event.target.value })}>
                    <option value="">{t('Select a model')}</option>
                    {options.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
            </div>
        </div>
    )
}
