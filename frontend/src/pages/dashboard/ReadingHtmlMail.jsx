import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { PgpMessageBanner } from '../../components/PgpKeyManager.jsx'
import {
    allowRemoteAssets, copyTextToClipboard, getLinkClickBehavior, installIframeLinkInterceptor,
    isAllowedAttachmentImagePath, openExternalUrl, sanitizeMailHtml, stripTrackingParams,
} from '../../utils/externalLinks.js'
import { adaptInlineEmailColors, buildDarkEmailStyleSheet, hasDarkEmailStyles } from '../../utils/darkMailTheme.js'
import { sanitizeLink } from '../../utils/linkSanitizer.js'
import { getMailSanitizeOptions } from '../../utils/mailRenderOptions.js'
import { foldQuotesInDocument } from '../../utils/quoteDetect.js'
import { blockMailTrackers } from '../../utils/trackerBlocker.js'
import { resizeIframeToContent } from './dashboardShared.jsx'

export { PgpMessageBanner }

function prepareMail(html, options) {
    // A document without a browsing context keeps the original HTML inert.
    // Stage image URLs out of band before handing the markup to the sanitizer.
    const doc = document.implementation.createHTMLDocument('')
    doc.open()
    doc.write(html || '')
    doc.close()

    const { blockedTrackerCount, images } = blockMailTrackers(doc)
    doc.querySelectorAll(
        'iframe, frame, frameset, object, embed, applet, link, svg, math, audio, video, source, base, meta[http-equiv]',
    ).forEach((element) => element.remove())
    doc.querySelectorAll('[background], [ping], [data-guv-reader-image], [data-guv-reader-link]').forEach((element) => {
        element.removeAttribute('background')
        element.removeAttribute('ping')
        element.removeAttribute('data-guv-reader-image')
        element.removeAttribute('data-guv-reader-link')
    })

    const assets = []
    let hasRemoteImages = false
    for (const { element, src } of images) {
        if (!doc.documentElement.contains(element)) continue
        if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(src)) {
            element.setAttribute('src', src)
        } else if (isAllowedAttachmentImagePath(src, options)) {
            const path = src.slice(src.indexOf('/api/'))
            element.setAttribute('data-guv-reader-image', String(assets.push({ path }) - 1))
        } else if (options.remoteImages !== 'block' && /^(?:https?:)?\/\//i.test(src)) {
            element.setAttribute('data-guv-reader-image', String(assets.push({ url: src }) - 1))
            hasRemoteImages = true
        }
    }

    const links = []
    doc.querySelectorAll('a[href], area[href]').forEach((element) => {
        const raw = element.getAttribute('href').trim()
        const url = raw.startsWith('//') ? 'https:' + raw : raw
        if (!/^https?:\/\//i.test(url)) return
        if (sanitizeLink(url) !== url || stripTrackingParams(url) !== url) {
            element.setAttribute('data-guv-reader-link', String(links.push(url) - 1))
        }
    })

    return {
        srcDoc: sanitizeMailHtml(doc.documentElement.outerHTML, { ...options, remoteImages: 'block' }),
        blockedTrackerCount, hasRemoteImages, assets, links, remoteImages: options.remoteImages,
    }
}

// Own this iframe so the color toggle updates the live document, including
// any remote images the user has already loaded and any expanded quotes.
export function ReadingHtmlMail({
    html, title, accountId, mailbox, uid, uidValidity, attachments,
    onLinkClick, dark, foldQuotes = false, suppressPgpBanner = false,
    toggleHost = null,
}) {
    const { t } = useTranslation()
    const [showOriginal, setShowOriginal] = useState(false)
    const [loadedImages, setLoadedImages] = useState(null)
    const iframeRef = useRef(null)
    const frameCleanup = useRef(null)
    const readerStyle = useRef(null)
    const scheme = dark && !showOriginal ? 'dark' : 'light'
    const messageScope = useMemo(() => ({
        accountId, mailbox, uid, uidValidity, attachments: attachments ?? [],
    }), [accountId, mailbox, uid, uidValidity, attachments])
    const mail = useMemo(() => prepareMail(html, {
        ...getMailSanitizeOptions(accountId, t),
        ...messageScope,
        // Skip the sanitizer's blanket color rules while retaining its CSP,
        // remote asset controls and neutralized links.
        forPrint: true,
    }), [accountId, html, messageScope, t])

    useLayoutEffect(() => {
        // Two messages can have identical markup after their assets become
        // slots. Reload when either the markup or the slot manifest changes.
        const iframe = iframeRef.current
        iframe.srcdoc = mail.srcDoc
        return () => {
            frameCleanup.current?.()
            frameCleanup.current = null
            readerStyle.current = null
        }
    }, [mail])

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

    const loadRemoteImages = () => {
        const frame = readerStyle.current
        if (frame?.mail !== mail || frame.signal.aborted) return
        allowRemoteAssets(frame.style.ownerDocument, accountId, { ...messageScope, signal: frame.signal })
        setLoadedImages(mail)
    }

    const handleLoad = (event) => {
        const iframe = event.currentTarget
        const doc = iframe.contentDocument
        if (!doc?.head || doc.URL !== 'about:srcdoc') return

        frameCleanup.current?.()
        const controller = new AbortController()
        const { signal } = controller
        doc.querySelectorAll('[data-guv-reader-image]').forEach((image) => {
            const asset = mail.assets[image.getAttribute('data-guv-reader-image')]
            image.removeAttribute('data-guv-reader-image')
            if (asset?.path) image.setAttribute('data-guv-image', asset.path)
            if (asset?.url) image.setAttribute('data-blocked-src', asset.url)
        })
        doc.querySelectorAll('[data-guv-reader-link]').forEach((element) => {
            const url = mail.links[element.getAttribute('data-guv-reader-link')]
            element.removeAttribute('data-guv-reader-link')
            if (url) element.setAttribute('data-external-href', url)
        })

        const style = doc.createElement('style')
        const policy = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')
        if (policy) policy.after(style)
        else doc.head.prepend(style)
        readerStyle.current = { iframe, style, mail, signal }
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
        if (mail.remoteImages === 'auto' && mail.hasRemoteImages) {
            allowRemoteAssets(doc, accountId, { ...messageScope, signal })
        }
        const disposeLinks = installIframeLinkInterceptor(iframe, async (url) => {
            const target = sanitizeLink(url)
            if (target !== url || stripTrackingParams(url) !== url) {
                const behavior = await getLinkClickBehavior(url)
                if (signal.aborted) return
                if (behavior === 'open') return openExternalUrl(target, { preserveUrl: true })
                if (behavior === 'copy') return copyTextToClipboard(target)
            }
            return onLinkClick?.(url)
        }, messageScope)
        frameCleanup.current = () => {
            controller.abort()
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
            {mail.blockedTrackerCount > 0 && (
                <div role="status">
                    {t('Blocked {{count}} trackers', {
                        count: mail.blockedTrackerCount,
                        defaultValue_one: 'Blocked {{count}} tracker',
                        defaultValue_other: 'Blocked {{count}} trackers',
                    })}
                </div>
            )}
            {mail.remoteImages === 'prompt' && mail.hasRemoteImages && loadedImages !== mail && (
                <button type="button" className="db-mail-action-btn" onClick={loadRemoteImages}>
                    {t('Load images')}
                </button>
            )}
            <iframe
                ref={iframeRef}
                title={title}
                sandbox="allow-same-origin"
                referrerPolicy="no-referrer"
                style={{ colorScheme: scheme, backgroundColor: scheme === 'dark' ? 'var(--c-surface-2)' : undefined }}
                onLoad={handleLoad}
            />
        </div>
    )
}
