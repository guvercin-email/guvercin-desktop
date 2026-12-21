import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { PgpMessageBanner } from '../../components/PgpKeyManager.jsx'
import { installIframeLinkInterceptor, sanitizeMailHtml } from '../../utils/externalLinks.js'
import { adaptInlineEmailColors, buildDarkEmailStyleSheet, hasDarkEmailStyles } from '../../utils/darkMailTheme.js'
import { getMailSanitizeOptions } from '../../utils/mailRenderOptions.js'
import { foldQuotesInDocument } from '../../utils/quoteDetect.js'
import { resizeIframeToContent } from './dashboardShared.jsx'

export { PgpMessageBanner }

// Own this iframe so the color toggle updates the live document, including
// any remote images the user has already loaded and any expanded quotes.
export function ReadingHtmlMail({
    html, title, accountId, mailbox, uid, uidValidity, attachments,
    onLinkClick, dark, foldQuotes = false, suppressPgpBanner = false,
    toggleHost = null,
}) {
    const { t } = useTranslation()
    const [showOriginal, setShowOriginal] = useState(false)
    const frameCleanup = useRef(null)
    const readerStyle = useRef(null)
    const scheme = dark && !showOriginal ? 'dark' : 'light'
    const messageScope = useMemo(() => ({
        accountId, mailbox, uid, uidValidity, attachments: attachments ?? [],
    }), [accountId, mailbox, uid, uidValidity, attachments])
    const srcDoc = useMemo(() => sanitizeMailHtml(html, {
        ...getMailSanitizeOptions(accountId, t),
        ...messageScope,
        // Skip the sanitizer's blanket color rules while retaining its CSP,
        // remote asset controls and neutralized links.
        forPrint: true,
    }), [accountId, html, messageScope, t])

    const applyColors = useCallback((frame) => {
        const { iframe, style } = frame
        const doc = style.ownerDocument
        const dark = scheme === 'dark'
        frame.restoreInlineColors?.()
        frame.restoreInlineColors = dark && !hasDarkEmailStyles(doc) ? adaptInlineEmailColors(doc) : null
        style.textContent = buildDarkEmailStyleSheet(doc, { dark })
        resizeIframeToContent(iframe)
    }, [scheme])

    useLayoutEffect(() => {
        const current = readerStyle.current
        if (current) applyColors(current)
    }, [applyColors])

    useEffect(() => () => frameCleanup.current?.(), [])

    const handleLoad = (event) => {
        const iframe = event.currentTarget
        const doc = iframe.contentDocument
        if (!doc?.head || doc.URL !== 'about:srcdoc') return

        frameCleanup.current?.()
        const style = doc.createElement('style')
        const policy = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')
        if (policy) policy.after(style)
        else doc.head.prepend(style)
        readerStyle.current = { iframe, style }
        if (foldQuotes) {
            foldQuotesInDocument(doc, {
                showQuoteLabel: t('Show quoted text'),
                hideQuoteLabel: t('Hide quoted text'),
                showSignatureLabel: t('Show signature'),
                hideSignatureLabel: t('Hide signature'),
            })
        }
        applyColors(readerStyle.current)

        const resize = () => resizeIframeToContent(iframe)
        doc.addEventListener('toggle', resize, true)
        doc.addEventListener('load', resize, true)
        doc.addEventListener('error', resize, true)
        let frameWidth = iframe.clientWidth
        const widthObserver = new ResizeObserver(() => {
            const width = iframe.clientWidth
            if (width === frameWidth || width === 0) return
            frameWidth = width
            // Measure reflowed content without the previous viewport height as a floor.
            iframe.style.height = '0px'
            resize()
        })
        widthObserver.observe(iframe)
        const disposeLinks = installIframeLinkInterceptor(iframe, onLinkClick, messageScope)
        frameCleanup.current = () => {
            widthObserver.disconnect()
            doc.removeEventListener('toggle', resize, true)
            doc.removeEventListener('load', resize, true)
            doc.removeEventListener('error', resize, true)
            disposeLinks()
        }
    }

    const toggleLabel = showOriginal ? t('Adapt to dark mode') : t('View in light mode')
    const schemeToggle = (
        <button
            type="button"
            className="db-mail-action-btn db-scheme-toggle"
            title={toggleLabel}
            aria-label={toggleLabel}
            onClick={() => setShowOriginal((original) => !original)}
        >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.4" />
                <path d={showOriginal ? 'M8 2a6 6 0 0 0 0 12z' : 'M8 2a6 6 0 0 1 0 12z'} fill="currentColor" />
            </svg>
        </button>
    )

    return (
        <div className="db-mail-body-html">
            {!suppressPgpBanner && (
                <PgpMessageBanner accountId={accountId} htmlBody={html} />
            )}
            {dark && (toggleHost ? createPortal(schemeToggle, toggleHost) : schemeToggle)}
            <iframe
                title={title}
                sandbox="allow-same-origin"
                referrerPolicy="no-referrer"
                srcDoc={srcDoc}
                style={{ colorScheme: scheme, backgroundColor: scheme === 'dark' ? 'var(--c-surface-2)' : undefined }}
                onLoad={handleLoad}
            />
        </div>
    )
}
