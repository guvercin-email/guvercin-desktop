import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch, downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../../utils/api'
import { exportBackup, inspectBackup, restoreBackup, snapshotBackupSettings } from '../../utils/backupApi.js'
import { exportDiagnosticsBundle } from '../../utils/diagnosticsApi.js'
import MailImportModal from '../../components/MailImportModal.jsx'
import PgpKeyManager from '../../components/PgpKeyManager.jsx'
import { LocalAiError } from '../../components/LocalAiPanel.jsx'
import { getLocalAiPreferences, loadLocalAiModels, saveLocalAiPreferences, useLocalAiPreferences } from '../../utils/localAiApi.js'
import { notify } from '../../utils/notify.js'
import { HighlightMatch } from './settingsShared.jsx'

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
        <section aria-labelledby={`${id}-title`} aria-busy={busy} style={{
            marginTop: 24, padding: 16, border: '1px solid var(--c-border-1)', borderRadius: 12,
        }}>
            <h3 id={`${id}-title`} style={{ margin: 0 }}>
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
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-file`}>{t('Backup file')}</label>
                        <input id={`${id}-file`} type="file" accept=".guvercin-backup" required disabled={busy}
                            style={{ maxWidth: '100%' }} onChange={(event) => {
                                setFile(event.target.files[0] ?? null)
                                setSummary(null)
                                setImportPassphrase('')
                            }} />
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${id}-import`}>{t('Backup passphrase')}</label>
                        <input id={`${id}-import`} type="password" autoComplete="off" required disabled={busy}
                            value={importPassphrase} onChange={(event) => setImportPassphrase(event.target.value)} />
                    </div>
                    <button type="submit" className="sp-save-btn" disabled={busy || !file}>{t('Inspect backup')}</button>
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
        </section>
    )
}

function LocalDiagnosticsCard({ searchQuery }) {
    const { t } = useTranslation()
    const id = useId()
    const [busy, setBusy] = useState(false)

    const handleExportDiagnostics = async () => {
        if (busy) return
        setBusy(true)
        try {
            const { status } = await exportDiagnosticsBundle()
            if (status === 'saved') {
                notify.success(t('Local diagnostics saved.'))
            } else if (status === 'started') {
                notify.success(t('Local diagnostics download started.'))
            }
        } catch (error) {
            notify.error(error, { t, fallback: 'Could not export local diagnostics.' })
        } finally {
            setBusy(false)
        }
    }

    return (
        <section aria-labelledby={`${id}-title`} aria-busy={busy} style={{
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
            <button
                type="button"
                className="sp-save-btn"
                onClick={handleExportDiagnostics}
                disabled={busy}
            >
                {busy ? t('Exporting…') : t('Export Local Diagnostics')}
            </button>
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

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={t('Local AI (Ollama — Offline Only)')} query={searchQuery} /></h2>
            <p className="sp-section__desc">{t('Guvercin sends email text only to the local server you configure. Choose a model that runs on this device.')}</p>
            <div className="sp-toggle-row">
                <div className="sp-toggle-row__info">
                    <span id={`${id}-enabled`} className="sp-toggle-row__label">{t('Enable Local AI')}</span>
                </div>
                <button type="button" role="switch" aria-checked={enabled} aria-labelledby={`${id}-enabled`}
                    className={`sp-toggle ${enabled ? 'on' : ''}`} onClick={() => changeConnection({ enabled: !enabled })}>
                    <span className="sp-toggle__knob" />
                </button>
            </div>
            <div className="sp-form-field">
                <label htmlFor={`${id}-endpoint`}>{t('Endpoint URL')}</label>
                <input id={`${id}-endpoint`} className="sp-input" type="url" spellCheck={false}
                    disabled={!enabled} value={endpoint_url} onChange={(event) => changeConnection({ endpoint_url: event.target.value })} />
            </div>
            <div className="sp-form-field">
                <label htmlFor={`${id}-provider`}>{t('Provider')}</label>
                <select id={`${id}-provider`} disabled={!enabled} value={provider} onChange={(event) => changeConnection({ provider: event.target.value })}>
                    <option value="ollama">{t('Ollama')}</option>
                    <option value="openai_compat">{t('OpenAI-compatible')}</option>
                </select>
            </div>
            <div className="sp-form-field">
                <button type="button" className="sp-btn sp-btn-primary" disabled={!enabled || pending || !endpoint_url.trim()} onClick={() => void loadModels()}>
                    {pending ? t('Loading models…') : t('Test & Load Models')}
                </button>
                {models?.length === 0 && <p role="status">{t('The local server returned no models.')}</p>}
                <LocalAiError code={error} />
            </div>
            <div className="sp-form-field">
                <label htmlFor={`${id}-model`}>{t('Model')}</label>
                <select id={`${id}-model`} disabled={!enabled || pending || !options.length} value={model} onChange={(event) => update({ model: event.target.value })}>
                    <option value="">{t('Select a model')}</option>
                    {options.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
            </div>
        </div>
    )
}
