import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../../utils/api'
import { getAccountProvider, isOAuthAccount, loadAccountProvider } from '../../components/accountProvider.js'
import { MicrosoftReconnect } from '../../components/MicrosoftOAuth.jsx'
import { HighlightMatch, useSettingsDraft } from './settingsShared.jsx'

/* ─── Server settings (shared by IMAP and SMTP) ─────────────────── */
// Mirrors the backend's SMTP resolver: the SMTP mode is its own setting, and
// the IMAP mode is only a fallback for accounts saved before they were split.
function resolveSmtpSslMode(data) {
    const explicit = String(data?.smtp_ssl_mode || data?.smtpSslMode || '').trim()
    if (explicit) return explicit.toUpperCase()
    const legacy = String(data?.ssl_mode || data?.sslMode || '').trim()
    if (legacy) return legacy.toUpperCase()
    return Number(data?.smtp_port ?? data?.smtpPort) === 465 ? 'SSL' : 'STARTTLS'
}

export function ServerSettings({ accountId, type, searchQuery = '' }) {
    const { t } = useTranslation()
    const isImap = type === 'imap'
    const draftId = isImap ? 'imap-server' : 'smtp-server'
    const draftLabel = isImap ? 'IMAP server' : 'SMTP server'
    const [form, setForm] = useState({
        server: '',
        port: '',
        password: '',
        sslMode: 'STARTTLS',
    })
    const [loading, setLoading] = useState(true)
    const [loadAttempt, setLoadAttempt] = useState(0)
    const [loadFailed, setLoadFailed] = useState(false)
    const [provider, setProvider] = useState('')
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)
    const serverFormRef = useRef(null)
    const formRef = useRef(form)
    const oauthAccount = isOAuthAccount({ oauth_provider: provider })
    useLayoutEffect(() => {
        formRef.current = form
    }, [form])

    // Load current settings
    useEffect(() => {
        baselineRef.current = null
        setLoadFailed(false)
        setLoading(true)
        if (!accountId) {
            setLoadFailed(true)
            setLoading(false)
            return
        }
        const controller = new AbortController()
        const { signal } = controller
        const options = { cache: 'no-store', signal }
        apiFetch(`/api/account/${accountId}/settings`, options)
            .then(async (response) => {
                if (!response.ok) throw new Error('Failed to load server settings')
                const data = await response.json()
                const accountProvider = isOAuthAccount(data) ? getAccountProvider(data) : await loadAccountProvider(accountId, options)
                if (signal.aborted) return
                const port = isImap ? data.imap_port ?? data.imapPort : data.smtp_port ?? data.smtpPort
                const next = {
                    server: isImap ? (data.imap_server || data.imapServer || '') : (data.smtp_server || data.smtpServer || ''),
                    port: port == null ? '' : String(port),
                    password: '',
                    sslMode: isImap
                        ? (data.ssl_mode || data.sslMode || 'STARTTLS')
                        : resolveSmtpSslMode(data),
                }
                baselineRef.current = { server: next.server, port: next.port, sslMode: next.sslMode }
                setProvider(accountProvider)
                setForm(next)
                setLoading(false)
            })
            .catch(() => {
                if (signal.aborted) return
                setLoadFailed(true)
                setLoading(false)
            })
        return () => controller.abort()
    }, [accountId, isImap, loadAttempt])

    const handleChange = (e) => {
        const { name, value } = e.target
        setForm((prev) => ({ ...prev, [name === `${type}-sslMode` ? 'sslMode' : name]: value }))
    }

    const persistServerSettings = useCallback(async () => {
        if (!accountId) return
        const f = formRef.current
        const port = Number(f.port)
        if (!f.server.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
            serverFormRef.current?.reportValidity()
            setMessage({ type: 'error', text: t('Enter a valid server address and port.') })
            throw new Error('invalid_server_settings')
        }
        setSaving(true)
        setMessage(null)
        try {
            const body = isImap
                ? {
                    imapServer: f.server,
                    imapPort: f.port,
                    sslMode: f.sslMode,
                }
                : {
                    smtpServer: f.server,
                    smtpPort: f.port,
                    smtpSslMode: f.sslMode,
                }
            if (!oauthAccount && f.password) body.password = f.password

            const res = await apiFetch(`/api/account/${accountId}/settings`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
            if (!res.ok) throw new Error('Save failed')
            baselineRef.current = { server: f.server, port: f.port, sslMode: f.sslMode }
            setMessage({ type: 'success', text: t('Settings saved successfully.') })
            setForm((prev) => ({ ...prev, password: '' }))
        } catch {
            setMessage({ type: 'error', text: t('Failed to save settings.') })
            throw new Error('save_failed')
        } finally {
            setSaving(false)
        }
    }, [t, accountId, isImap, oauthAccount])

    const handleSave = (e) => {
        e.preventDefault()
        void persistServerSettings().catch((err) => console.warn('[SettingsPage] Settings action failed:', err))
    }

    const b = baselineRef.current
    const serverDirty = !loading && b != null && (
        form.server !== b.server
        || form.port !== b.port
        || form.sslMode !== b.sslMode
        || form.password.length > 0
    )
    useSettingsDraft(draftId, draftLabel, {
        isDirty: serverDirty,
        save: persistServerSettings,
        revert: () => {
            const base = baselineRef.current
            if (!base) return
            setForm({ server: base.server, port: base.port, password: '', sslMode: base.sslMode })
        },
    })

    if (loading || loadFailed) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={isImap ? 'IMAP' : 'SMTP'} query={searchQuery} /></h2>
                {loadFailed ? (
                    <div>
                        <p role="alert">{t('Unable to load server settings.')}</p>
                        {accountId && <button type="button" className="sp-ghost-btn" onClick={() => setLoadAttempt((n) => n + 1)}>{t('Try again')}</button>}
                    </div>
                ) : (
                    <div className="sp-loading-row">
                        <div className="sp-spinner" />
                        <span>{t('Loading settings…')}</span>
                    </div>
                )}
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={isImap ? 'IMAP' : 'SMTP'} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={isImap ? t('Incoming mail server settings.') : t('Outgoing mail server settings.')} query={searchQuery} />
            </p>

            {provider === 'microsoft' && (
                <div className="sp-accounts-actions">
                    <span className="sp-badge">{t('Microsoft OAuth')}</span>
                    <MicrosoftReconnect accountId={accountId} className="sp-ghost-btn" />
                </div>
            )}
            <form ref={serverFormRef} className="sp-server-form" onSubmit={handleSave}>
                <div className="sp-form-row sp-form-row--2col">
                    <div className="sp-form-field">
                        <label htmlFor={`${type}-server`}>
                            <HighlightMatch text={isImap ? t('IMAP Server') : t('SMTP Server')} query={searchQuery} />
                        </label>
                        <input
                            id={`${type}-server`}
                            type="text"
                            name="server"
                            dir="ltr"
                            spellCheck={false}
                            placeholder="127.0.0.1"
                            value={form.server}
                            onChange={handleChange}
                            required
                        />
                    </div>
                    <div className="sp-form-field">
                        <label htmlFor={`${type}-port`}>
                            <HighlightMatch text={isImap ? t('IMAP Port') : t('SMTP Port')} query={searchQuery} />
                        </label>
                        <input
                            id={`${type}-port`}
                            type="number"
                            name="port"
                            placeholder={isImap ? '1143' : '1025'}
                            min="1"
                            max="65535"
                            step="1"
                            dir="ltr"
                            value={form.port}
                            onChange={handleChange}
                            required
                        />
                    </div>
                </div>

                {!oauthAccount && (
                    <div className="sp-form-field">
                        <label htmlFor={`${type}-password`}><HighlightMatch text={t('Password')} query={searchQuery} /></label>
                        <input
                            id={`${type}-password`}
                            type="password"
                            name="password"
                            placeholder={t('Leave blank to keep current password')}
                            value={form.password}
                            onChange={handleChange}
                        />
                    </div>
                )}

                <div className="sp-form-field">
                    <span id={`${type}-encryption-label`}><HighlightMatch text={t('Connection Encryption Mode')} query={searchQuery} /></span>
                    <div className="sp-radio-group" role="group" aria-labelledby={`${type}-encryption-label`}>
                        {['STARTTLS', 'SSL', 'NONE'].map((mode) => (
                            <label key={mode} className="sp-radio-label">
                                <input
                                    type="radio"
                                    name={`${type}-sslMode`}
                                    value={mode}
                                    checked={form.sslMode === mode}
                                    onChange={handleChange}
                                />
                                <HighlightMatch text={mode === 'SSL' ? 'SSL/TLS' : mode} query={searchQuery} />
                            </label>
                        ))}
                    </div>
                </div>

                {message && (
                    <div className={`sp-form-message sp-form-message--${message.type}`} role={message.type === 'error' ? 'alert' : 'status'}>
                        {message.text}
                    </div>
                )}

                <button
                    type="submit"
                    className="sp-save-btn"
                    disabled={saving || !serverDirty}
                >
                    {saving ? t('Saving…') : t('Save Settings')}
                </button>
            </form>
        </div>
    )
}
