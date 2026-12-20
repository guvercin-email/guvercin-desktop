import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { confirmDialog } from '../utils/dialog.js'
import { notify } from '../utils/notify.js'
import {
    classifyArmoredKey,
    deletePgpKey,
    formatFingerprint,
    getPgpStatus,
    importPgpKey,
    KEY_FILE_ACCEPT,
    listPgpKeys,
    readKeyFile,
} from '../utils/pgpApi.js'
import './PgpKeyManager.css'

const ERROR_MESSAGES = {
    private_key: 'This is a private key. Only public keys can be imported.',
    checksum: 'The key is damaged: its checksum does not match.',
    invalid_key: 'This is not a valid OpenPGP public key.',
    too_large: 'The key file is too large.',
}

/**
 * Settings card for the OpenPGP public keys of correspondents.
 *
 * `highlight(text)` lets the Settings search mark matching words.
 */
export default function PgpKeyManager({ accountId, highlight = (text) => text }) {
    const { t } = useTranslation()
    const id = useId()
    return (
        <section className="pgp-keys" aria-labelledby={`${id}-title`}>
            <h3 id={`${id}-title`} className="pgp-keys__title">{highlight(t('OpenPGP Public Keys'))}</h3>
            <p className="sp-section__desc">
                {highlight(t('Import the public keys of the people you write to, so you can encrypt messages to them and verify their signatures. Encryption and verification use GnuPG when it is installed.'))}
            </p>
            {accountId
                // Keyed by account so nothing loaded for one is shown for another.
                ? <AccountKeys key={accountId} accountId={accountId} titleId={`${id}-title`} />
                : <p className="sp-section__desc">{t('Select an account to manage its OpenPGP keys.')}</p>}
        </section>
    )
}

function AccountKeys({ accountId, titleId }) {
    const { t, i18n } = useTranslation()
    const id = useId()
    const fileInput = useRef(null)
    const scopeRef = useRef(null)
    const actionRef = useRef(false)
    const refreshIdRef = useRef(0)
    const [status, setStatus] = useState(null)
    const [keys, setKeys] = useState(null)
    const [loadError, setLoadError] = useState('')
    const [armored, setArmored] = useState('')
    const [busy, setBusy] = useState(false)

    const describeError = (error, fallback) => {
        const known = ERROR_MESSAGES[error?.code]
        return known ? t(known) : error?.message || t(fallback)
    }

    const refresh = useCallback(async (signal) => {
        const refreshId = ++refreshIdRef.current
        try {
            const [nextStatus, nextKeys] = await Promise.all([getPgpStatus(accountId, { signal }), listPgpKeys(accountId, { signal })])
            if (signal.aborted || refreshId !== refreshIdRef.current) return
            setStatus(nextStatus)
            setKeys(nextKeys)
            setLoadError('')
        } catch (error) {
            if (!signal.aborted && refreshId === refreshIdRef.current) setLoadError(error.message)
        }
    }, [accountId])

    useLayoutEffect(() => {
        const controller = new AbortController()
        scopeRef.current = controller.signal
        void refresh(controller.signal)
        return () => controller.abort()
    }, [refresh])

    const runAction = async (action, fallback) => {
        const signal = scopeRef.current
        if (actionRef.current || signal.aborted) return
        actionRef.current = true
        setBusy(true)
        try {
            await action(signal)
        } catch (error) {
            if (!signal.aborted) notify.error(describeError(error, fallback))
        } finally {
            actionRef.current = false
            if (!signal.aborted) setBusy(false)
        }
    }

    const importText = async (text, signal) => {
        if (signal.aborted) return
        const kind = classifyArmoredKey(text)
        if (kind !== 'public') {
            notify.warning(t(kind === 'private' ? ERROR_MESSAGES.private_key : ERROR_MESSAGES.invalid_key))
            return
        }
        const result = await importPgpKey(accountId, text)
        if (signal.aborted) return
        const key = result.keys?.[0]
        const name = key?.display_name || key?.email || formatFingerprint(key?.key_id)
        notify.success(result.imported > 0
            ? t('Imported the OpenPGP key of {{name}}.', { name })
            : t('The OpenPGP key of {{name}} was already imported and has been updated.', { name }))
        setArmored('')
        await refresh(signal)
    }

    const handlePaste = (event) => {
        event.preventDefault()
        if (armored.trim()) void runAction((signal) => importText(armored, signal), 'Could not import the OpenPGP key.')
    }

    const handleFile = (event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (!file) return
        void runAction(async (signal) => {
            let text
            try {
                text = await readKeyFile(file)
            } catch (error) {
                if (!signal.aborted) notify.error(describeError(error, 'Could not read the key file.'))
                return
            }
            await importText(text, signal)
        }, 'Could not import the OpenPGP key.')
    }

    const handleDelete = (key) => runAction(async (signal) => {
        const name = key.display_name || key.email || formatFingerprint(key.key_id)
        const confirmed = await confirmDialog(
            t('Delete the OpenPGP key of {{name}} ({{fingerprint}})? You will no longer be able to encrypt to this key or verify its signatures.', {
                name, fingerprint: formatFingerprint(key.fingerprint),
            }),
            t('Delete OpenPGP Key'),
        )
        if (!confirmed || signal.aborted) return
        await deletePgpKey(accountId, key.fingerprint)
        if (signal.aborted) return
        notify.success(t('Deleted the OpenPGP key of {{name}}.', { name }))
        await refresh(signal)
    }, 'Could not delete the OpenPGP key.')

    const formatDate = (value) => {
        const date = new Date(value)
        return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(i18n.language)
    }

    return (
        <div className="pgp-keys__body" aria-busy={busy || (!keys && !loadError)}>
            <div className="pgp-keys__status" role="status">
                {!status ? (
                    <span className="pgp-keys__badge">{t('Checking GnuPG…')}</span>
                ) : status.gpg_available ? (
                    <span className="pgp-keys__badge pgp-keys__badge--ok">
                        {t('GnuPG {{version}} available', { version: status.gpg_version || '' })}
                    </span>
                ) : (
                    <>
                        <span className="pgp-keys__badge pgp-keys__badge--warn">{t('GnuPG not installed')}</span>
                        <span className="pgp-keys__hint">
                            {t('You can still import and store keys. Install GnuPG to encrypt and verify messages.')}
                        </span>
                    </>
                )}
            </div>

            {loadError && <p role="alert" className="pgp-keys__error">{loadError}</p>}

            {keys && keys.length === 0 && (
                <p className="pgp-keys__empty">{t('No OpenPGP keys imported yet.')}</p>
            )}
            {keys && keys.length > 0 && (
                <ul className="pgp-keys__list" aria-labelledby={titleId}>
                    {keys.map((key) => {
                        const name = key.display_name || key.email || t('Unnamed key')
                        return (
                            <li key={key.fingerprint} className="pgp-keys__item">
                                <div className="pgp-keys__identity">
                                    <span className="pgp-keys__name">{name}</span>
                                    {key.email && key.display_name && (
                                        <span className="pgp-keys__email">{key.email}</span>
                                    )}
                                    <code className="pgp-keys__fingerprint" aria-label={t('Fingerprint')}>
                                        {formatFingerprint(key.fingerprint)}
                                    </code>
                                    <span className="pgp-keys__meta">
                                        {t('{{algorithm}} · created {{date}}', {
                                            algorithm: key.algorithm,
                                            date: formatDate(key.created_at),
                                        })}
                                    </span>
                                </div>
                                <button
                                    type="button"
                                    className="pgp-keys__delete"
                                    disabled={busy}
                                    onClick={() => void handleDelete(key)}
                                    aria-label={t('Delete the OpenPGP key of {{name}}', { name })}
                                >
                                    {t('Delete')}
                                </button>
                            </li>
                        )
                    })}
                </ul>
            )}

            <form className="pgp-keys__import" onSubmit={handlePaste}>
                <label htmlFor={`${id}-armor`} className="pgp-keys__label">
                    {t('Paste an armored public key')}
                </label>
                <textarea
                    id={`${id}-armor`}
                    className="pgp-keys__textarea"
                    value={armored}
                    onChange={(event) => setArmored(event.target.value)}
                    placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----"
                    rows={5}
                    spellCheck={false}
                    autoComplete="off"
                    disabled={busy}
                />
                <div className="pgp-keys__actions">
                    <button type="submit" className="sp-save-btn" disabled={busy || !armored.trim()}>
                        {busy ? t('Importing…') : t('Import Key')}
                    </button>
                    <button
                        type="button"
                        className="pgp-keys__file-btn"
                        disabled={busy}
                        onClick={() => fileInput.current?.click()}
                    >
                        {t('Import from File…')}
                    </button>
                    <input
                        ref={fileInput}
                        type="file"
                        accept={KEY_FILE_ACCEPT}
                        className="sp-hidden-file-input"
                        tabIndex={-1}
                        aria-hidden="true"
                        onChange={(event) => void handleFile(event)}
                    />
                </div>
            </form>
        </div>
    )
}
