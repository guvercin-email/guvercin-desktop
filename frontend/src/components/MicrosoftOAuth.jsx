import { invoke } from '@tauri-apps/api/core'
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useNestedFocusTrap } from '../pages/settings/settingsShared.jsx'
import { copyTextToClipboard } from '../utils/externalLinks.js'
import { notify } from '../utils/notify.js'
import { runMicrosoftOAuth } from './microsoftOAuth.js'

const isTauri = () => Boolean(window.__TAURI_INTERNALS__)

function prepareBrowserWindow() {
    const popup = window.open('about:blank', '_blank')
    if (popup) popup.opener = null
    return popup
}

async function openConsent(url, popup) {
    if (isTauri()) {
        await invoke('open_external_url', { url })
    } else {
        if (!popup || popup.closed) throw new Error('Browser window unavailable')
        popup.location.replace(url)
    }
}

export function MicrosoftIcon() {
    return (
        <svg aria-hidden="true" className="button-icon" viewBox="0 0 22 22" width="20" height="20">
            <rect width="10" height="10" fill="#f25022" />
            <rect x="12" width="10" height="10" fill="#7fba00" />
            <rect y="12" width="10" height="10" fill="#00a4ef" />
            <rect x="12" y="12" width="10" height="10" fill="#ffb900" />
        </svg>
    )
}

export function useMicrosoftOAuth({ accountId, onSuccess }) {
    const { t } = useTranslation()
    const requestRef = useRef(null)
    const [flow, setFlow] = useState(null)
    const cancel = () => {
        requestRef.current?.abort()
        requestRef.current = null
        setFlow(null)
    }
    useEffect(() => () => {
        requestRef.current?.abort()
        requestRef.current = null
    }, [])

    const start = async () => {
        if (requestRef.current) return
        const controller = new AbortController()
        const { signal } = controller
        requestRef.current = controller
        setFlow({})

        // Reserve a web popup while the click still grants browser activation.
        let popup
        try {
            if (!isTauri()) popup = prepareBrowserWindow()
        } catch {
            // The dialog still offers both browser and clipboard actions.
        }
        const closeUnusedPopup = () => {
            popup?.close()
            popup = null
        }
        signal.addEventListener('abort', closeUnusedPopup, { once: true })

        try {
            const account = await runMicrosoftOAuth({
                t, signal, accountId,
                onAuthUrl: (url) => {
                    setFlow({ url })
                    void openConsent(url, popup).then(() => {
                        popup = null
                    }).catch(() => {
                        if (!signal.aborted) setFlow((current) => current?.url === url ? { ...current, blocked: true } : current)
                    })
                },
            })
            if (signal.aborted) return
            onSuccess(account)
            setFlow(null)
        } catch (error) {
            if (!signal.aborted) {
                setFlow({ error: error.message || t('Microsoft sign-in failed. Please try again.') })
            }
        } finally {
            signal.removeEventListener('abort', closeUnusedPopup)
            closeUnusedPopup()
            if (requestRef.current === controller) requestRef.current = null
        }
    }

    return { start, cancel, flow, busy: Boolean(flow && !flow.error) }
}

export function MicrosoftOAuthDialog({ flow, cancel, title }) {
    const { t } = useTranslation()
    const dialogRef = useRef(null)
    const titleId = useId()
    const [browserError, setBrowserError] = useState(null)
    const [copyStatus, setCopyStatus] = useState(null)
    useNestedFocusTrap(dialogRef, true, cancel)

    const openLink = async () => {
        let popup
        try {
            if (!isTauri()) popup = prepareBrowserWindow()
            await openConsent(flow.url, popup)
            setBrowserError(false)
        } catch {
            popup?.close()
            setBrowserError(true)
        }
    }

    const copyLink = async () => {
        try {
            await copyTextToClipboard(flow.url, { throwOnError: true })
            setCopyStatus('copied')
        } catch {
            setCopyStatus('error')
        }
    }

    return createPortal(
        <div className="oauth-link-overlay oauth-link-overlay--microsoft">
            <div ref={dialogRef} className="oauth-link-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
                <h3 id={titleId} className="oauth-link-dialog__title">{title}</h3>
                {flow.error ? <p role="alert">{flow.error}</p> : (
                    <>
                        <p className="oauth-link-dialog__hint" role="status">
                            {flow.url ? t('Complete sign-in in your browser, then return here…') : t('Signing in…')}
                        </p>
                        {flow.url && <p className="oauth-link-dialog__url">{flow.url}</p>}
                        {(browserError ?? flow.blocked) && <p role="alert">{t('Could not open the browser. Copy the link to continue.')}</p>}
                        {copyStatus === 'error' && <p role="alert">{t('Could not copy to clipboard')}</p>}
                    </>
                )}
                <div className="oauth-link-dialog__actions">
                    {flow.url && (
                        <>
                            <button type="button" className="oauth-link-dialog__button oauth-link-dialog__button--open" onClick={openLink}>
                                {t('Open in browser')}
                            </button>
                            <button type="button" className="oauth-link-dialog__button" onClick={copyLink}>
                                {copyStatus === 'copied' ? t('Copied') : t('Copy link to clipboard')}
                            </button>
                        </>
                    )}
                    <button type="button" className="oauth-link-dialog__button" onClick={cancel}>
                        {flow.error ? t('Close') : t('Cancel')}
                    </button>
                </div>
            </div>
        </div>,
        document.body,
    )
}

export function MicrosoftReconnect({ accountId, className }) {
    const { t } = useTranslation()
    const title = t('Reconnect Microsoft')
    const oauth = useMicrosoftOAuth({
        accountId,
        onSuccess: () => notify.success(t('Microsoft account reconnected.')),
    })
    return (
        <>
            <button type="button" className={className} onClick={oauth.start}>{title}</button>
            {oauth.flow && <MicrosoftOAuthDialog flow={oauth.flow} cancel={oauth.cancel} title={title} />}
        </>
    )
}
