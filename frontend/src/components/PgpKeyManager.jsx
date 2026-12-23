import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { confirmDialog } from '../utils/dialog.js'
import { notify } from '../utils/notify.js'
import {
    classifyArmoredKey,
    decryptPgpMessage,
    deletePgpKey,
    detectPgpInMail,
    discoverPgpKey,
    formatFingerprint,
    getPgpStatus,
    importPgpKey,
    KEY_FILE_ACCEPT,
    listPgpKeys,
    readKeyFile,
    verifyPgpMessage,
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
    const [discoverEmail, setDiscoverEmail] = useState('')
    const [discovering, setDiscovering] = useState(false)
    const [discovered, setDiscovered] = useState(null)
    const [discoverNotFound, setDiscoverNotFound] = useState('')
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

    const handleDiscover = (event) => {
        event.preventDefault()
        const email = discoverEmail.trim()
        if (!email) return
        void runAction(async (signal) => {
            setDiscovering(true)
            setDiscovered(null)
            setDiscoverNotFound('')
            try {
                const result = await discoverPgpKey(accountId, email, { signal })
                if (signal.aborted) return
                if (result?.found && result?.armored_key) {
                    setDiscovered(result)
                } else {
                    setDiscoverNotFound(email)
                }
            } finally {
                if (!signal.aborted) setDiscovering(false)
            }
        }, 'Could not discover an OpenPGP public key.')
    }

    const handleImportDiscovered = () => {
        if (!discovered?.armored_key) return
        void runAction(async (signal) => {
            await importText(discovered.armored_key, signal)
            if (!signal.aborted) {
                setDiscovered(null)
                setDiscoverEmail('')
                setDiscoverNotFound('')
            }
        }, 'Could not import the OpenPGP key.')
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
                                    <code className="pgp-keys__fingerprint" dir="ltr">
                                        <span className="pgp-keys__visually-hidden">{t('Fingerprint')}: </span>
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

            <form className="pgp-keys__import" onSubmit={handleDiscover}>
                <label htmlFor={`${id}-discover`} className="pgp-keys__label">
                    {t('Discover public key by email (WKD / keys.openpgp.org)')}
                </label>
                <div className="pgp-keys__actions">
                    <input
                        id={`${id}-discover`}
                        type="email"
                        className="pgp-keys__textarea"
                        style={{ flex: '1 1 220px', resize: 'none', minHeight: 'unset' }}
                        value={discoverEmail}
                        onChange={(event) => {
                            setDiscoverEmail(event.target.value)
                            setDiscoverNotFound('')
                        }}
                        placeholder="alice@example.com"
                        autoComplete="off"
                        disabled={busy}
                    />
                    <button
                        type="submit"
                        className="pgp-keys__file-btn"
                        disabled={busy || !discoverEmail.trim()}
                    >
                        {discovering ? t('Discovering…') : t('Discover Key')}
                    </button>
                </div>
                {discoverNotFound && (
                    <p className="pgp-keys__hint" role="status">
                        {t('No public key was found via WKD or keys.openpgp.org for {{email}}.', { email: discoverNotFound })}
                    </p>
                )}
                {discovered && (
                    <div className="pgp-keys__item" role="region" aria-label={t('Discovered OpenPGP key')}>
                        <div className="pgp-keys__identity">
                            <div className="pgp-keys__status">
                                <span className="pgp-keys__badge pgp-keys__badge--ok">
                                    {discovered.source === 'wkd'
                                        ? t('Found via WKD')
                                        : t('Found via keys.openpgp.org')}
                                </span>
                            </div>
                            <span className="pgp-keys__name">
                                {discovered.user_ids?.[0]?.name || discovered.user_ids?.[0]?.email || discovered.user_ids?.[0]?.raw || discoverEmail.trim()}
                            </span>
                            {discovered.user_ids?.[0]?.email && discovered.user_ids?.[0]?.name && (
                                <span className="pgp-keys__email">{discovered.user_ids[0].email}</span>
                            )}
                            <code className="pgp-keys__fingerprint" dir="ltr">
                                <span className="pgp-keys__visually-hidden">{t('Fingerprint')}: </span>
                                {formatFingerprint(discovered.fingerprint)}
                            </code>
                            {discovered.algorithm && (
                                <span className="pgp-keys__meta">
                                    {t('{{algorithm}} · created {{date}}', {
                                        algorithm: discovered.algorithm,
                                        date: formatDate(discovered.created_at),
                                    })}
                                </span>
                            )}
                            <div className="pgp-keys__actions" style={{ marginTop: 6 }}>
                                <button
                                    type="button"
                                    className="sp-save-btn"
                                    disabled={busy}
                                    onClick={handleImportDiscovered}
                                >
                                    {busy ? t('Importing…') : t('Import Discovered Key')}
                                </button>
                                <button
                                    type="button"
                                    className="pgp-keys__file-btn"
                                    disabled={busy}
                                    onClick={() => setDiscovered(null)}
                                >
                                    {t('Dismiss')}
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </form>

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

function verifyStatusText(t, result) {
    switch (result) {
        case 'good':
            return t('Valid OpenPGP signature')
        case 'bad':
            return t('Invalid OpenPGP signature — message may have been altered.')
        case 'expired_signature':
            return t('OpenPGP signature has expired.')
        case 'expired_key':
            return t('Signing key has expired.')
        case 'revoked_key':
            return t('Signing key has been revoked.')
        case 'unknown_key':
            return t('Signer public key is not imported.')
        default:
            return t('Could not verify OpenPGP signature.')
    }
}

export function PgpMessageBanner({ accountId, plainBody, htmlBody }) {
    const { t } = useTranslation()
    const detected = useMemo(() => detectPgpInMail(plainBody, htmlBody), [plainBody, htmlBody])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [decryptResult, setDecryptResult] = useState(null)
    const [verifyResult, setVerifyResult] = useState(null)
    const [showPlaintext, setShowPlaintext] = useState(true)
    const mountedRef = useRef(true)
    // Bumped whenever the message changes, so a decrypt or verify that
    // finishes afterwards cannot show its result under another message.
    const requestRef = useRef(0)

    useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
    }, [])

    useEffect(() => {
        requestRef.current += 1
        setBusy(false)
        setError('')
        setDecryptResult(null)
        setVerifyResult(null)
        setShowPlaintext(true)
    }, [accountId, detected?.block])

    if (!detected || !accountId) return null

    const isEncrypted = detected.kind === 'encrypted'

    const isCurrent = (request) => mountedRef.current && requestRef.current === request

    const handleDecrypt = async () => {
        if (busy) return
        const request = ++requestRef.current
        setBusy(true)
        setError('')
        try {
            const result = await decryptPgpMessage(accountId, detected.block)
            if (!isCurrent(request)) return
            if (result?.decrypted) {
                setDecryptResult(result)
                setShowPlaintext(true)
            } else {
                setDecryptResult(null)
                setError(result?.error || t('Could not decrypt this OpenPGP message.'))
            }
        } catch (err) {
            if (!isCurrent(request)) return
            setError(
                err?.code === 'gpg_unavailable'
                    ? t('GnuPG is not installed. Install GnuPG to decrypt OpenPGP messages.')
                    : err?.message || t('Could not decrypt this OpenPGP message.'),
            )
        } finally {
            if (isCurrent(request)) setBusy(false)
        }
    }

    const handleVerify = async () => {
        if (busy) return
        const request = ++requestRef.current
        setBusy(true)
        setError('')
        try {
            const result = await verifyPgpMessage(accountId, detected.block)
            if (!isCurrent(request)) return
            setVerifyResult(result)
        } catch (err) {
            if (!isCurrent(request)) return
            setError(
                err?.code === 'gpg_unavailable'
                    ? t('GnuPG is not installed. Install GnuPG to verify OpenPGP messages.')
                    : err?.message || t('Could not verify OpenPGP signature.'),
            )
        } finally {
            if (isCurrent(request)) setBusy(false)
        }
    }

    const signerLabel = verifyResult?.signer?.display_name
        || verifyResult?.signer?.email
        || verifyResult?.signer_user_id
        || ''
    const verifiedFingerprint = verifyResult?.signer?.fingerprint || verifyResult?.fingerprint || ''

    return (
        <section
            className="db-pgp-banner"
            aria-label={isEncrypted ? t('OpenPGP Encrypted Message') : t('OpenPGP Signed Message')}
            style={{
                margin: '8px 0 12px',
                padding: '10px 12px',
                borderRadius: 8,
                border: '1px solid var(--c-border-2, var(--border-color))',
                background: 'var(--c-surface-1, var(--bg-secondary))',
                color: 'var(--c-text-1, inherit)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
            }}
        >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong>
                    {isEncrypted ? t('OpenPGP Encrypted Message') : t('OpenPGP Signed Message')}
                </strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {isEncrypted ? (
                        <>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                disabled={busy}
                                onClick={() => void handleDecrypt()}
                            >
                                {busy ? t('Decrypting…') : t('Decrypt with GPG')}
                            </button>
                            {decryptResult && (
                                <button
                                    type="button"
                                    className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                    onClick={() => setShowPlaintext((prev) => !prev)}
                                >
                                    {showPlaintext ? t('Hide decrypted text') : t('Show decrypted text')}
                                </button>
                            )}
                        </>
                    ) : (
                        <button
                            type="button"
                            className="db-advanced-search-btn db-advanced-search-btn--secondary"
                            disabled={busy}
                            onClick={() => void handleVerify()}
                        >
                            {busy ? t('Verifying…') : t('Verify signature')}
                        </button>
                    )}
                </div>
            </div>

            {error && (
                <div role="alert" style={{ color: 'var(--c-danger-text, var(--danger-color))', fontSize: '0.9em' }}>
                    {error}
                </div>
            )}

            {decryptResult && (
                <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: '0.85em' }}>
                        <span style={{
                            padding: '2px 8px',
                            borderRadius: 999,
                            fontWeight: 600,
                            background: 'var(--c-success-bg)',
                            color: 'var(--c-success-text)',
                        }}>
                            {t('Decrypted with GnuPG')}
                        </span>
                        {decryptResult.signature_valid === true && (
                            <span style={{
                                padding: '2px 8px',
                                borderRadius: 999,
                                fontWeight: 600,
                                background: 'var(--c-success-bg)',
                                color: 'var(--c-success-text)',
                            }}>
                                {t('Valid signature')}
                            </span>
                        )}
                        {decryptResult.signature_valid === false && (
                            <span style={{
                                padding: '2px 8px',
                                borderRadius: 999,
                                fontWeight: 600,
                                background: 'var(--c-warning-bg)',
                                color: 'var(--c-warning-text)',
                            }}>
                                {t('Signature could not be verified')}
                            </span>
                        )}
                        {decryptResult.signer_fingerprint && (
                            <code style={{ fontSize: '0.85em', color: 'var(--c-text-2)' }}>
                                {formatFingerprint(decryptResult.signer_fingerprint)}
                            </code>
                        )}
                    </div>
                    {showPlaintext && (
                        <pre style={{
                            margin: 0,
                            padding: '10px 12px',
                            borderRadius: 6,
                            border: '1px solid var(--c-border-2, var(--border-color))',
                            background: 'var(--c-surface-2, var(--bg-primary))',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            fontFamily: 'inherit',
                            fontSize: '0.95em',
                        }}>
                            {decryptResult.plaintext}
                        </pre>
                    )}
                </div>
            )}

            {verifyResult && (
                <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '0.88em' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                        <span style={{
                            padding: '2px 8px',
                            borderRadius: 999,
                            fontWeight: 600,
                            background: verifyResult.result === 'good' ? 'var(--c-success-bg)' : 'var(--c-warning-bg)',
                            color: verifyResult.result === 'good' ? 'var(--c-success-text)' : 'var(--c-warning-text)',
                        }}>
                            {verifyStatusText(t, verifyResult.result)}
                        </span>
                        {signerLabel && <span>{signerLabel}</span>}
                    </div>
                    {verifiedFingerprint && (
                        <code style={{ fontSize: '0.85em', color: 'var(--c-text-2)' }}>
                            {formatFingerprint(verifiedFingerprint)}
                        </code>
                    )}
                </div>
            )}
        </section>
    )
}
