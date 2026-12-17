import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../../utils/api'
import { HighlightMatch, useSettingsDraft } from './settingsShared.jsx'

/* ─── Server settings (shared by IMAP and SMTP) ─────────────────── */
// Mirrors the backend's SMTP resolver: the SMTP mode is its own setting, and
// the IMAP mode is only a fallback for accounts saved before they were split.
function resolveSmtpSslMode(data) {
    const explicit = String(data?.smtpSslMode || '').trim()
    if (explicit) return explicit.toUpperCase()
    const legacy = String(data?.sslMode || '').trim()
    if (legacy) return legacy.toUpperCase()
    return Number(data?.smtpPort) === 465 ? 'SSL' : 'STARTTLS'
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
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState(null)
    const baselineRef = useRef(null)
    const formRef = useRef(form)
    useLayoutEffect(() => {
        formRef.current = form
    }, [form])

    // Load current settings
    useEffect(() => {
        if (!accountId) {
            setLoading(false)
            return
        }
        let active = true
        apiFetch(`/api/account/${accountId}/settings`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(r)))
            .then((data) => {
                if (!active) return
                const next = {
                    server: isImap ? (data.imapServer || '') : (data.smtpServer || ''),
                    port: isImap ? (data.imapPort != null ? String(data.imapPort) : '') : (data.smtpPort != null ? String(data.smtpPort) : ''),
                    password: '',
                    sslMode: isImap
                        ? (data.sslMode || 'STARTTLS')
                        : resolveSmtpSslMode(data),
                }
                baselineRef.current = { server: next.server, port: next.port, sslMode: next.sslMode }
                setForm(next)
                setLoading(false)
            })
            .catch(() => {
                if (active) setLoading(false)
            })
        return () => {
            active = false
        }
    }, [accountId, isImap])

    const handleChange = (e) => {
        const { name, value } = e.target
        setForm((prev) => ({ ...prev, [name]: value }))
    }

    const persistServerSettings = useCallback(async () => {
        if (!accountId) return
        const f = formRef.current
        setSaving(true)
        setMessage(null)
        try {
            const body = isImap
                ? {
                    imapServer: f.server,
                    imapPort: f.port,
                    sslMode: f.sslMode,
                    ...(f.password ? { password: f.password } : {}),
                }
                : {
                    smtpServer: f.server,
                    smtpPort: f.port,
                    smtpSslMode: f.sslMode,
                    ...(f.password ? { password: f.password } : {}),
                }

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
    }, [t, accountId, isImap])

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

    if (loading) {
        return (
            <div className="sp-section">
                <h2 className="sp-section__title"><HighlightMatch text={isImap ? 'IMAP' : 'SMTP'} query={searchQuery} /></h2>
                <div className="sp-loading-row">
                    <div className="sp-spinner" />
                    <span>{t('Loading settings…')}</span>
                </div>
            </div>
        )
    }

    return (
        <div className="sp-section">
            <h2 className="sp-section__title"><HighlightMatch text={isImap ? 'IMAP' : 'SMTP'} query={searchQuery} /></h2>
            <p className="sp-section__desc">
                <HighlightMatch text={isImap ? t('Incoming mail server settings.') : t('Outgoing mail server settings.')} query={searchQuery} />
            </p>

            <form className="sp-server-form" onSubmit={handleSave}>
                <div className="sp-form-row sp-form-row--2col">
                    <div className="sp-form-field">
                        <label htmlFor={`${type}-server`}>
                            <HighlightMatch text={isImap ? t('IMAP Server') : t('SMTP Server')} query={searchQuery} />
                        </label>
                        <input
                            id={`${type}-server`}
                            type="text"
                            name="server"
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
                            step="1"
                            value={form.port}
                            onChange={handleChange}
                            required
                        />
                    </div>
                </div>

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

                <div className="sp-form-field">
                    <label><HighlightMatch text={t('Connection Encryption Mode')} query={searchQuery} /></label>
                    <div className="sp-radio-group">
                        {['STARTTLS', 'SSL', 'NONE'].map((mode) => (
                            <label key={mode} className="sp-radio-label">
                                <input
                                    type="radio"
                                    name="sslMode"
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
                    <div className={`sp-form-message sp-form-message--${message.type}`}>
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
