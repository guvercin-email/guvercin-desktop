import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { PgpMessageBanner } from '../../components/PgpKeyManager.jsx'
import TrackerShieldBadge from '../../components/TrackerShieldBadge.jsx'
import {
    allowRemoteAssets, copyTextToClipboard, getLinkClickBehavior, installIframeLinkInterceptor,
    isAllowedAttachmentImagePath, openExternalUrl, sanitizeMailHtml, stripTrackingParams,
} from '../../utils/externalLinks.js'
import { adaptInlineEmailColors, buildDarkEmailStyleSheet, hasDarkEmailStyles } from '../../utils/darkMailTheme.js'
import { rescueDarkModeStyles, restoreOriginalStyles } from '../../utils/darkModeRescue.js'
import { sanitizeLink } from '../../utils/linkSanitizer.js'
import { getMailSanitizeOptions } from '../../utils/mailRenderOptions.js'
import { foldQuotesInDocument } from '../../utils/quoteDetect.js'
import { blockMailTrackers } from '../../utils/trackerBlocker.js'
import { DEFAULT_READER_TYPOGRAPHY, readerTypographyStyle } from '../../components/ReaderTypographyPopover.jsx'
import { resizeIframeToContent } from './dashboardShared.jsx'

export { PgpMessageBanner }

function parseInertMail(html) {
    const doc = document.implementation.createHTMLDocument('')
    doc.open()
    doc.write(html || '')
    doc.close()
    return doc
}

function imageCandidateUrls(element) {
    const candidates = [element.getAttribute('src')?.trim()]
    const srcset = element.getAttribute('srcset') || ''
    // A candidate URL can contain commas. Separators after the URL delimit
    // candidates only outside descriptor parentheses.
    let cursor = 0
    while (cursor < srcset.length) {
        while (/[\t\n\f\r ,]/.test(srcset[cursor] ?? '')) cursor += 1
        if (cursor === srcset.length) break
        const start = cursor
        while (cursor < srcset.length && !/[\t\n\f\r ]/.test(srcset[cursor])) cursor += 1
        const url = srcset.slice(start, cursor)
        candidates.push(url.replace(/,+$/, ''))
        if (url.endsWith(',')) continue
        let depth = 0
        while (cursor < srcset.length) {
            const char = srcset[cursor++]
            if (char === ',' && depth === 0) break
            if (char === '(') depth += 1
            if (char === ')') depth = Math.max(0, depth - 1)
        }
    }
    return candidates
}

function blockedDomainsFor(html) {
    const doc = parseInertMail(html)
    const candidates = new Map()
    for (const element of doc.querySelectorAll('img, input[type="image" i], picture > source')) {
        for (const value of imageCandidateUrls(element)) {
            if (!value || !/^(?:https?:)?\/\//i.test(value)) continue
            try {
                const url = new URL(value.startsWith('//') ? `https:${value}` : value)
                candidates.set(url.href, url.hostname.replace(/\.$/, ''))
            } catch { /* Ignore malformed image sources. */ }
        }
    }

    // The classifier withholds a blocked target wherever it appears. Give
    // each candidate a single-source image in this inert document so even an
    // unused srcset fallback gets an individual verdict from the same rules.
    const probes = new Map()
    for (const [url, hostname] of candidates) {
        const probe = doc.createElement('img')
        probe.setAttribute('src', url)
        doc.body.append(probe)
        probes.set(probe, hostname)
    }
    const { images } = blockMailTrackers(doc)
    for (const { element } of images) probes.delete(element)
    return [...new Set(probes.values())].sort()
}

function prepareMail(html, options) {
    // Stage image URLs in an inert document before handing the markup to the sanitizer.
    const doc = parseInertMail(html)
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

// Zero specificity: only text the sender left unstyled follows the reader.
function typographyRules(typography) {
    const { fontSize, lineHeight } = readerTypographyStyle(typography)
    const rules = []
    if (fontSize && typography.fontSize !== DEFAULT_READER_TYPOGRAPHY.fontSize) rules.push(`font-size: ${fontSize};`)
    if (typography.lineSpacing !== DEFAULT_READER_TYPOGRAPHY.lineSpacing) rules.push(`line-height: ${lineHeight};`)
    return rules.length ? `\n:where(body) { ${rules.join(' ')} }` : ''
}

// Own this iframe so the color toggle updates the live document, including
// any remote images the user has already loaded and any expanded quotes.
export function ReadingHtmlMail({
    html, title, accountId, mailbox, uid, uidValidity, attachments,
    onLinkClick, dark, foldQuotes = false, suppressPgpBanner = false,
    toggleHost = null, typography = DEFAULT_READER_TYPOGRAPHY,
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

    const typographyCss = typographyRules(typography)
    const rescue = scheme === 'dark' && typography.darkModeRescue
    const applyReaderStyles = useCallback((frame) => {
        const { iframe, style } = frame
        const doc = style.ownerDocument
        const dark = scheme === 'dark'
        // Undo in reverse order: the rescue was applied on top of the inline colors.
        restoreOriginalStyles(doc)
        frame.restoreInlineColors?.()
        const senderDark = hasDarkEmailStyles(doc)
        frame.restoreInlineColors = dark && !senderDark ? adaptInlineEmailColors(doc) : null
        style.textContent = buildDarkEmailStyleSheet(doc, { dark }) + typographyCss
        // Mail without dark styles is already recolored by the stylesheet. Mail
        // that brings its own can still leave inline dark text or white panels.
        if (rescue && senderDark) rescueDarkModeStyles(doc)
        resizeIframeToContent(iframe)
    }, [rescue, scheme, typographyCss])

    useLayoutEffect(() => {
        const current = readerStyle.current
        if (current) applyReaderStyles(current)
    }, [applyReaderStyles])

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
        applyReaderStyles(readerStyle.current)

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
    const shieldHost = toggleHost?.hasAttribute('data-reader-tools') ? toggleHost : null
    const showShield = mail.blockedTrackerCount > 0
    const showLoadImages = mail.remoteImages === 'prompt' && mail.hasRemoteImages && loadedImages !== mail
    const shield = showShield && (
        <TrackerShieldBadge count={mail.blockedTrackerCount} getDomains={() => blockedDomainsFor(html)} buttonHost={shieldHost} />
    )

    return (
        <div className="db-mail-body-html">
            {!suppressPgpBanner && (
                <PgpMessageBanner accountId={accountId} htmlBody={html} />
            )}
            {dark && toggleHost && createPortal(schemeToggle, toggleHost)}
            {((dark && !toggleHost) || showLoadImages || showShield) && (
                <div className="db-mail-body-html__controls">
                    {dark && !toggleHost && schemeToggle}
                    {shield}
                    {showLoadImages && (
                        <button type="button" className="db-mail-action-btn" onClick={loadRemoteImages}>
                            {t('Load images')}
                        </button>
                    )}
                </div>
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
