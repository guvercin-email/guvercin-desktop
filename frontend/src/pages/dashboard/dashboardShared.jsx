// Helpers and small components shared by DashboardPage and MailSection.
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { installIframeLinkInterceptor, sanitizeMailHtml } from '../../utils/externalLinks.js'
import { getMailSanitizeOptions } from '../../utils/mailRenderOptions.js'
import { apiUrl, apiFetch } from '../../utils/api.js'
import { dedupeMailboxes, mailQuery } from '../../utils/mailIdentity.js'
import { attachmentPath, downloadAuthorizedFile } from '../../utils/mailSafety.js'
import { readSnoozedMail } from '../../utils/snoozedMail.js'
import { getNotificationSettings, isWithinQuietHours } from '../../utils/notificationSettings.js'
import { notifyReminder } from '../../utils/notifications.js'
import { notify } from '../../utils/notify.js'
import { uiLocale } from '../../utils/uiLocale.js'

export const EMPTY_OBJECT = Object.freeze({})

const TOOLBAR_STYLE_DEFAULT = 'icon_text_small'

const TOOLBAR_STYLE_OPTIONS = new Set([
    'icon_small',
    'icon_large',
    'text_small',
    'icon_text_small',
    'icon_text_large_vertical',
])

export function normalizeToolbarStyle(value) {
    const normalized = (value || '').toString().trim().toLowerCase()
    if (normalized === 'icon_text') return 'icon_text_small'
    return TOOLBAR_STYLE_OPTIONS.has(normalized) ? normalized : TOOLBAR_STYLE_DEFAULT
}

// Requests a close of the window this view runs in. The Rust side turns the
// request into hide-to-background (see src-tauri/src/lib.rs), so the app keeps
// syncing mail; outside Tauri this is a no-op.
export async function requestWindowClose() {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        await getCurrentWindow().close()
    } catch {
        // Tauri API unavailable — nothing to close.
    }
}

export function resizeIframeToContent(iframe) {
    if (!iframe) return
    try {
        const doc = iframe.contentDocument
        if (!doc) return
        const body = doc.body
        const html = doc.documentElement
        const height = Math.max(
            1,
            Math.ceil(
                Math.max(
                    html?.scrollHeight || 0,
                    body?.scrollHeight || 0,
                    html?.getBoundingClientRect?.().height || 0,
                    body?.getBoundingClientRect?.().height || 0,
                ),
            ),
        )
        iframe.style.height = `${height}px`
    } catch {
        // ignore (sandbox / cross-origin)
    }
}

export function MarkOpenThreadMessageRead({ mail, mailId, delaySeconds, markSeen }) {
    const handled = useRef(false)
    const seen = mail.seen === true
    const uidValidity = mail.uid_validity

    useEffect(() => {
        if (seen) handled.current = true
        if (handled.current || !mailId || !(uidValidity > 0)) return
        const timer = window.setTimeout(() => {
            handled.current = true
            void markSeen([mailId], true, uidValidity)
        }, delaySeconds * 1000)
        return () => window.clearTimeout(timer)
    }, [delaySeconds, mailId, markSeen, seen, uidValidity])

    return null
}

export function ResizableHtmlIframe({ html, title, onLinkClick, accountId }) {
    const { t } = useTranslation()
    const ref = useRef(null)

    useEffect(() => {
        const iframe = ref.current
        if (!iframe) return
        let cleanupDocument
        const handleResize = () => resizeIframeToContent(iframe)

        iframe.onload = () => {
            cleanupDocument?.()
            const doc = iframe.contentDocument
            if (!doc || doc.URL !== 'about:srcdoc') return
            doc.addEventListener('load', handleResize, true)
            doc.addEventListener('error', handleResize, true)
            const disposeLinks = installIframeLinkInterceptor(iframe, onLinkClick)
            const timers = [50, 250].map((delay) => window.setTimeout(handleResize, delay))
            handleResize()
            cleanupDocument = () => {
                doc.removeEventListener('load', handleResize, true)
                doc.removeEventListener('error', handleResize, true)
                timers.forEach((timer) => window.clearTimeout(timer))
                disposeLinks()
            }
        }

        iframe.srcdoc = sanitizeMailHtml(html, getMailSanitizeOptions(accountId, t)) || ''
        return () => {
            iframe.onload = null
            cleanupDocument?.()
        }
    }, [html, onLinkClick, accountId, t])

    return <iframe ref={ref} title={title} sandbox="allow-same-origin" />
}

export function ribbonPopoverPosition(anchor, panel = anchor?.querySelector('.db-submenu-popover')) {
    if (!anchor || !panel) return undefined
    const rect = anchor.getBoundingClientRect()
    const pad = 8
    const gap = 4
    const below = window.innerHeight - rect.bottom - gap - pad
    const above = rect.top - gap - pad
    const height = panel.scrollHeight + (panel.offsetHeight - panel.clientHeight)
    const opensUp = below < height && above > below
    const start = getComputedStyle(anchor).direction === 'rtl' ? rect.right - panel.offsetWidth : rect.left

    return {
        left: Math.max(pad, Math.min(start, window.innerWidth - panel.offsetWidth - pad)),
        top: opensUp ? 'auto' : rect.bottom + gap,
        bottom: opensUp ? window.innerHeight - rect.top + gap : 'auto',
        maxHeight: Math.max(0, opensUp ? above : below),
    }
}

export function SubmenuBar({ items, renderItem }) {
    const { t } = useTranslation()
    const [visibleCount, setVisibleCount] = useState(items.length)
    const [moreOpen, setMoreOpen] = useState(false)
    const [overflowPosition, setOverflowPosition] = useState()
    const barRef = useRef(null)
    const measureRef = useRef(null)
    const moreMeasureRef = useRef(null)
    const moreWrapRef = useRef(null)
    const moreButtonRef = useRef(null)
    const overflowRef = useRef(null)
    const overflowId = useId()
    const hasOverflow = visibleCount < items.length
    const open = hasOverflow && moreOpen

    useLayoutEffect(() => {
        const bar = barRef.current
        const list = measureRef.current
        const measure = () => {
            const available = bar.clientWidth
            if (list.getBoundingClientRect().width <= available) {
                setVisibleCount(list.children.length)
                return
            }

            const gap = parseFloat(getComputedStyle(list).columnGap)
            let used = moreMeasureRef.current.getBoundingClientRect().width
            let count = 0
            for (const item of list.children) {
                used += item.getBoundingClientRect().width + gap
                if (used > available) break
                count += 1
            }
            setVisibleCount(count)
        }
        const observer = new ResizeObserver(measure)
        observer.observe(bar)
        observer.observe(list)
        observer.observe(moreMeasureRef.current)
        measure()
        return () => observer.disconnect()
    }, [])

    useLayoutEffect(() => {
        if (!open) return
        const position = () => setOverflowPosition(ribbonPopoverPosition(moreButtonRef.current, overflowRef.current))
        const observer = new ResizeObserver(position)
        observer.observe(barRef.current)
        position()
        window.addEventListener('resize', position)
        window.addEventListener('scroll', position, true)
        return () => {
            observer.disconnect()
            window.removeEventListener('resize', position)
            window.removeEventListener('scroll', position, true)
        }
    }, [open, visibleCount])

    useEffect(() => {
        if (!open) return
        const closeOutside = (event) => {
            if (!moreWrapRef.current?.contains(event.target)) setMoreOpen(false)
        }
        const close = () => setMoreOpen(false)
        document.addEventListener('mousedown', closeOutside)
        window.addEventListener('blur', close)
        return () => {
            document.removeEventListener('mousedown', closeOutside)
            window.removeEventListener('blur', close)
        }
    }, [open])
    useEffect(() => {
        if (!hasOverflow) setMoreOpen(false)
    }, [hasOverflow])

    const closeOverflow = (event) => {
        setMoreOpen(false)
        if (event.detail === 0) moreButtonRef.current?.focus()
    }
    const handleOverflowKeyDown = (event) => {
        if (!open) return
        if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setMoreOpen(false)
            moreButtonRef.current?.focus()
            return
        }
        if (!['ArrowDown', 'ArrowUp'].includes(event.key) || event.target.closest('.db-submenu-popover')) return
        const buttons = Array.from(overflowRef.current.querySelectorAll('li > .db-submenu-main-btn:not(:disabled)'))
        if (buttons.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        const step = event.key === 'ArrowDown' ? 1 : -1
        const index = buttons.indexOf(document.activeElement)
        const next = index < 0 && step < 0 ? buttons.length - 1 : (index + step + buttons.length) % buttons.length
        buttons[next].focus()
    }
    const moreIcon = <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
    return (
        <div className="db-ribbon-actions" role="group" aria-label={t('Toolbar')} ref={barRef}>
            <div className="db-ribbon-actions__measure" aria-hidden="true" inert>
                <ul ref={measureRef}>{items.map((item) => renderItem(item, { measuring: true }))}</ul>
                <span className="db-submenu-more-btn" ref={moreMeasureRef}>{moreIcon}</span>
            </div>
            <ul className="db-ribbon-actions__visible">
                {items.slice(0, visibleCount).map((item) => renderItem(item, {}))}
            </ul>
            {hasOverflow && (
                <div ref={moreWrapRef} onKeyDown={handleOverflowKeyDown}>
                    <button ref={moreButtonRef} className="db-submenu-more-btn" type="button"
                        aria-label={t('More actions')} title={t('More actions')}
                        aria-expanded={open} aria-controls={open ? overflowId : undefined}
                        onClick={() => setMoreOpen(!open)}>
                        {moreIcon}
                    </button>
                    {open && (
                        <ul className="db-overflow-menu" id={overflowId} ref={overflowRef} style={overflowPosition}>
                            {items.slice(visibleCount).map((item) => renderItem(item, { overflow: true, closeOverflow }))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    )
}

// A bar hidden for focus reading stays mounted (its scroll position and
// state survive) but leaves the layout, the tab order and the accessibility
// tree: `display: none` plus `inert`.
const hiddenBarProps = (hidden) => (hidden
    ? { style: { display: 'none' }, inert: true, 'data-focus-hidden': '' }
    : { style: { display: 'contents' } })

export function LayoutFrame({ region, bar, hidden = false, children }) {
    if (!bar) return children
    const safeRegion = ['top', 'bottom', 'left', 'right'].includes(region) ? region : 'top'
    const isRow = safeRegion === 'left' || safeRegion === 'right'
    const placeBefore = safeRegion === 'top' || safeRegion === 'left'
    const wrapBar = (node) => (
        <div className={`db-layout-region db-layout-region--${safeRegion}`} {...hiddenBarProps(hidden)}>
            {node}
        </div>
    )
    return (
        <div className={`db-layout-frame db-layout-frame--${isRow ? 'row' : 'column'}`}>
            {placeBefore && wrapBar(bar)}
            <div className="db-layout-frame__content">
                {children}
            </div>
            {!placeBefore && wrapBar(bar)}
        </div>
    )
}

const FOLDER_MAP = {
    'INBOX': { icon: <img src="/img/icons/inbox.svg" alt="Inbox" className="svg-icon-inline" />, label: 'Inbox' },
    'Inbox': { icon: <img src="/img/icons/inbox.svg" alt="Inbox" className="svg-icon-inline" />, label: 'Inbox' },
    'Starred': { icon: <img src="/img/icons/star.svg" alt="Starred" className="svg-icon-inline" />, label: 'Starred' },
    'Snoozed': { icon: <img src="/img/icons/clock.svg" alt="Snoozed" className="svg-icon-inline" />, label: 'Snoozed' },
    'Sent': { icon: <img src="/img/icons/sentbox.svg" alt="Sent" className="svg-icon-inline" />, label: 'Sent Items' },
    'Sent Items': { icon: <img src="/img/icons/sentbox.svg" alt="Sent" className="svg-icon-inline" />, label: 'Sent Items' },
    'Drafts': { icon: <img src="/img/icons/draft.svg" alt="Drafts" className="svg-icon-inline" />, label: 'Drafts' },
    'Archive': { icon: <img src="/img/icons/archive.svg" alt="Archive" className="svg-icon-inline" />, label: 'Archive' },
    'Trash': { icon: <img src="/img/icons/recycle-bin.svg" alt="Trash" className="svg-icon-inline" />, label: 'Trash' },
    'Spam': { icon: <img src="/img/icons/spambox.svg" alt="Spam" className="svg-icon-inline" />, label: 'Spam' },
    'Junk': { icon: <img src="/img/icons/spambox.svg" alt="Spam" className="svg-icon-inline" />, label: 'Spam' },
    'All Mail': { icon: <img src="/img/icons/all-mails.svg" alt="All Mails" className="svg-icon-inline" />, label: 'All Mail' },
    '[Gmail]/All Mail': { icon: <img src="/img/icons/all-mails.svg" alt="All Mails" className="svg-icon-inline" />, label: 'All Mail' },
}

// IMAP SPECIAL-USE role -> icon + canonical label. Recognising folders by
// their server-provided role (instead of guessing from the name) lets us show
// Gmail's special folders correctly regardless of the account's language.
const ROLE_MAP = {
    inbox: { icon: <img src="/img/icons/inbox.svg" alt="Inbox" className="svg-icon-inline" />, label: 'Inbox' },
    drafts: { icon: <img src="/img/icons/draft.svg" alt="Drafts" className="svg-icon-inline" />, label: 'Drafts' },
    sent: { icon: <img src="/img/icons/sentbox.svg" alt="Sent" className="svg-icon-inline" />, label: 'Sent Items' },
    all: { icon: <img src="/img/icons/all-mails.svg" alt="All Mail" className="svg-icon-inline" />, label: 'All Mail' },
    archive: { icon: <img src="/img/icons/archive.svg" alt="Archive" className="svg-icon-inline" />, label: 'Archive' },
    junk: { icon: <img src="/img/icons/spambox.svg" alt="Spam" className="svg-icon-inline" />, label: 'Spam' },
    trash: { icon: <img src="/img/icons/trash-bin.svg" alt="Trash" className="svg-icon-inline" />, label: 'Trash' },
    flagged: { icon: <img src="/img/icons/label.svg" alt="Starred" className="svg-icon-inline" />, label: 'Starred' },
    important: { icon: <img src="/img/icons/label.svg" alt="Important" className="svg-icon-inline" />, label: 'Important' },
}

// Sidebar ordering for special folders, keyed by role. Lower sorts first.
export const ROLE_SIDEBAR_PRIORITY = {
    inbox: 10,
    all: 20,
    archive: 30,
    drafts: 40,
    flagged: 50,
    sent: 60,
    important: 70,
    junk: 800,
    trash: 810,
}

/**
 * Display name for a mailbox. Only the standard mailboxes (Inbox, Sent, …)
 * are translated; folders and labels the user created keep their own names.
 * The "folder" context keeps nouns apart from same-spelled actions, e.g. the
 * Archive folder versus the Archive button.
 */
export function folderDisplayName(t, name, role) {
    const info = folderInfo(name || '', role)
    return info.builtin ? t(info.label, { context: 'folder' }) : info.label
}

// Label for a mailbox where its place in the tree is not shown, such as the
// folder visibility list: standard mailboxes get their translated name, and
// user folders keep their full path so nested folders stay distinguishable.
export function mailboxPathLabel(t, name, role) {
    const info = folderInfo(name || '', role)
    if (info.builtin) return t(info.label, { context: 'folder' })
    return String(name || '').replace(/^Folders\//i, '') || String(name || '')
}

export function folderInfo(name, role) {
    if (role && ROLE_MAP[role]) {
        return { ...ROLE_MAP[role], builtin: true }
    }
    const clean = name
        .replace(/^Folders\//i, '')
        .replace(/^Labels\//i, '')
        .replace(/^Etiketler\//i, '')
        .replace(/^\[Labels\]\//i, '')
    // Show only the leaf segment; the parent hierarchy (e.g. "[Gmail]/") is
    // already conveyed by the tree indentation, so repeating it is noise.
    const leaf = clean.split('/').filter(Boolean).pop() || clean
    if (isLabelMailbox(name)) {
        return { icon: <img src="/img/icons/label.svg" alt="Label" className="svg-icon-inline" />, label: leaf }
    }
    const known = FOLDER_MAP[clean] || FOLDER_MAP[name]
    if (known) return { ...known, builtin: true }
    return { icon: <img src="/img/icons/folder.svg" alt="Folder" className="svg-icon-inline" />, label: leaf }
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes === 0) return '0 B'
    if (bytes < 1024) return `${bytes} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let index = 0
    while (bytes >= 1024 && index < units.length - 1) {
        bytes /= 1024
        index++
    }
    return `${bytes.toFixed(1)} ${units[index]}`
}

// Absolute URL for components that fetch the attachment themselves through
// apiFetch (previews, invitations). Never use it as a raw <a href>: the
// backend requires an Authorization header that plain navigation lacks.
export function attachmentUrl(accountId, uid, attachmentId, mailbox, online, uidValidity) {
    return apiUrl(attachmentPath(accountId, uid, attachmentId, mailbox, online, uidValidity))
}

// Save an attachment through the authorized apiFetch, checking the HTTP
// status first so an error body is never written to disk as the file.
export async function downloadMailAttachment({ accountId, uid, attachmentId, mailbox, online, uidValidity, filename, signal, onError }) {
    const path = attachmentPath(accountId, uid, attachmentId, mailbox, online, uidValidity)
    try {
        return await downloadAuthorizedFile(apiFetch, path, filename, { signal })
    } catch (error) {
        console.error('Failed to download attachment:', error)
        onError?.(error)
        return false
    }
}

export function systemHour12Preference() {
    try {
        const resolved = new Intl.DateTimeFormat(uiLocale(), { hour: 'numeric' }).resolvedOptions()
        if (typeof resolved.hour12 === 'boolean') return resolved.hour12
        if (typeof resolved.hourCycle === 'string') return resolved.hourCycle === 'h11' || resolved.hourCycle === 'h12'
        return undefined
    } catch {
        return undefined
    }
}

export function CollapsedTab({ label, title, onClick }) {
    return (
        <button type="button" className="db-collapsed-tab" title={title} onClick={onClick}>
            <span className="db-collapsed-tab__label">{label}</span>
        </button>
    )
}

export const MAIL_FILTER_OPTIONS = [
    { key: 'all', label: 'All', icon: <img src="/img/icons/all-mails.svg" alt="All" className="svg-icon-inline" /> },
    { key: 'unread', label: 'Unread', icon: <img src="/img/icons/unreaed.svg" alt="Unread" className="svg-icon-inline" /> },
    { key: 'suspectedSpam', label: 'Suspected spam', icon: <img src="/img/icons/spambox.svg" alt="" className="svg-icon-inline" /> },
    { key: 'toMe', label: 'To me', icon: <img src="/img/icons/arrow-no-tail.svg" alt="To me" className="svg-icon-inline" /> },
]

export const MAIL_SORT_OPTIONS = [
    { key: 'date', label: 'Date' },
    { key: 'from', label: 'From' },
    { key: 'category', label: 'Category' },
    { key: 'size', label: 'Size' },
    { key: 'subject', label: 'Subject' },
    { key: 'type', label: 'Type' },
]

const MAIL_SORT_DIRECTION_LABELS = {
    date: { asc: 'Oldest on top', desc: 'Newest on top' },
    from: { asc: 'A to Z', desc: 'Z to A' },
    category: { asc: 'A to Z', desc: 'Z to A' },
    size: { asc: 'Smallest on top', desc: 'Largest on top' },
    subject: { asc: 'A to Z', desc: 'Z to A' },
    type: { asc: 'A to Z', desc: 'Z to A' },
}

export function normalizeMailText(value) {
    return (value || '').toString().trim().toLocaleLowerCase()
}

export function createComposeSessionId() {
    return `compose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function getMailType(mail) {
    return normalizeMailText(mail?.content_type) || 'unknown'
}

// The list API carries no attachment count, but a multipart/mixed message is
// what mail clients send when files are attached.
export function mailHasAttachments(mail) {
    return Boolean(mail?.has_attachments
        || mail?.attachments?.length
        || getMailType(mail).startsWith('multipart/mixed'))
}

export function getMailCategory(mail) {
    const explicitCategory = normalizeMailText(mail?.category)
    if (explicitCategory) return explicitCategory

    const mailType = getMailType(mail)
    if (mailType.startsWith('multipart/')) return 'multipart'
    if (mailType.startsWith('text/')) return 'text'
    if (mailType.startsWith('image/')) return 'image'
    if (mailType.startsWith('application/')) return 'application'
    return mailType
}

export function getSortDirectionLabel(sortBy, direction) {
    return MAIL_SORT_DIRECTION_LABELS[sortBy]?.[direction] || 'Newest on top'
}

export function isLabelMailbox(value) {
    return /^(Labels|Etiketler|\[Labels\])(\/|$)/i.test((value || '').trim())
}

export function isMailboxSectionRoot(value) {
    return ['Folders', 'Labels', 'Etiketler', '[Labels]'].includes((value || '').trim())
}

export function isMoveTargetMailbox(value) {
    const mailbox = (value || '').trim()
    if (!mailbox || isMailboxSectionRoot(mailbox)) return false
    return !isLabelMailbox(mailbox)
}

export async function fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail, signal) {
    const query = `${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`
    const options = { cache: 'no-store', signal }
    let response = await apiFetch(`/api/offline/${accountId}/local-content/${query}`, options)
    if (!response.ok && canUseRemoteMail) {
        response = await apiFetch(`/api/mail/${accountId}/content/${query}`, options)
    }
    return response.ok ? response.json() : null
}

// The message an archive proof covers, read from this device only. The open
// reader is not used: a remote copy rewrites inline image links differently,
// which would change the hash of the same message. Without a local copy the
// result has no body, and the dialog says that the message cannot be hashed.
export async function loadArchiveProofMessage(accountId, mail, mailbox, signal) {
    const { html_body: _html, plain_body: _plain, attachments: _files, ...headers } = mail
    try {
        const content = await fetchMessageContent(accountId, mail, mailbox, false, signal)
        if (!content) return headers
        const attachments = []
        for (const file of content.attachments || []) {
            if (file.data_base64) {
                attachments.push(file)
                continue
            }
            const response = await apiFetch(
                attachmentPath(accountId, mail.id, file.id, mailbox, false, mail.uid_validity),
                { cache: 'no-store', signal },
            )
            if (!response.ok) return headers
            attachments.push({ ...file, bytes: await response.arrayBuffer() })
        }
        return { ...headers, ...content, attachments }
    } catch (error) {
        if (signal?.aborted) throw error
        return headers
    }
}

export const MAIL_IDS_DRAG_MIME = 'application/x-guvercin-mail-ids'

export function parseDraggedMailIds(dataTransfer) {
    try {
        const { ids } = JSON.parse(dataTransfer.getData(MAIL_IDS_DRAG_MIME))
        return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string'))] : []
    } catch {
        return []
    }
}

export const LABEL_NAMESPACE_ROOTS = ['Labels', 'Etiketler', '[Labels]']

export function stripLabelMailboxNamespace(value) {
    return (value || '')
        .trim()
        .replace(/^(Labels|Etiketler)\//i, '')
        .replace(/^\[Labels\]\//i, '')
}

export function getMailLabels(mail) {
    if (!Array.isArray(mail?.labels)) return []

    const next = []
    mail.labels.forEach((label) => {
        const trimmed = (label || '').trim()
        if (!trimmed) return
        if (next.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) return
        next.push(trimmed)
    })
    return next
}

export function toggleMailLabelState(mail, labelKey, shouldAdd) {
    const trimmedLabel = (labelKey || '').trim()
    if (!trimmedLabel) return mail

    const labels = getMailLabels(mail)
    const hasLabel = labels.some((label) => label.toLowerCase() === trimmedLabel.toLowerCase())
    const nextLabels = shouldAdd
        ? (hasLabel ? labels : [...labels, trimmedLabel])
        : labels.filter((label) => label.toLowerCase() !== trimmedLabel.toLowerCase())

    const currentCategory = (mail?.category || '').trim()
    const nextCategory = shouldAdd
        ? (currentCategory || nextLabels[0] || '')
        : (currentCategory.toLowerCase() === trimmedLabel.toLowerCase() ? (nextLabels[0] || '') : currentCategory)

    if (
        nextLabels.length === labels.length
        && nextLabels.every((label, index) => label === labels[index])
        && nextCategory === currentCategory
    ) {
        return mail
    }

    return {
        ...mail,
        labels: nextLabels,
        category: nextCategory,
    }
}

export function createDefaultAdvancedSearchDraft() {
    return {
        scope: 'all',
        mailboxes: [],
        from: '',
        to: '',
        cc: '',
        subject: '',
        keywords: '',
        dateStart: '',
        dateEnd: '',
        readStatus: 'all',
        hasAttachments: false,
    }
}

export function buildAdvancedSearchPayload(draft) {
    const readStatus = ['all', 'read', 'unread'].includes(draft?.readStatus) ? draft.readStatus : 'all'
    const mailboxes = dedupeMailboxes(draft?.mailboxes)
    const scope = draft?.scope === 'mailboxes' && mailboxes.length > 0 ? 'mailboxes' : 'all'

    const normalizeField = (value) => {
        const trimmed = (value || '').toString().trim()
        return trimmed ? trimmed : null
    }

    const payload = {
        scope,
        mailboxes: scope === 'mailboxes' ? mailboxes : [],
        readStatus,
        hasAttachments: !!draft?.hasAttachments,
    }

    const from = normalizeField(draft?.from)
    const to = normalizeField(draft?.to)
    const cc = normalizeField(draft?.cc)
    const subject = normalizeField(draft?.subject)
    const keywords = normalizeField(draft?.keywords)
    const dateStart = normalizeField(draft?.dateStart)
    const dateEnd = normalizeField(draft?.dateEnd)

    if (from) payload.from = from
    if (to) payload.to = to
    if (cc) payload.cc = cc
    if (subject) payload.subject = subject
    if (keywords) payload.keywords = keywords
    if (dateStart) payload.dateStart = dateStart
    if (dateEnd) payload.dateEnd = dateEnd

    return payload
}

export function isValidImapLabelKeyword(value) {
    const trimmed = (value || '').trim()
    if (!trimmed) return false
    return !trimmed.split('').some((char) => (
        /\s/.test(char) || ['(', ')', '{', '%', '*', '"', '\\', ']'].includes(char)
    ))
}

export function isCurrentLabelMailbox(mailbox, labelKey) {
    const normalizedMailbox = stripLabelMailboxNamespace(mailbox).toLowerCase()
    const normalizedLabel = (labelKey || '').trim().toLowerCase()
    return normalizedMailbox !== '' && normalizedMailbox === normalizedLabel
}

export function getMailboxNamespacePrefix(mailboxes, namespaceRoots) {
    const root = namespaceRoots.find((candidate) => (
        Array.isArray(mailboxes)
        && mailboxes.some((mailbox) => mailbox === candidate || mailbox.startsWith(`${candidate}/`))
    ))
    return root ? `${root}/` : ''
}

export function applyMailboxNamespace(name, prefix) {
    const trimmed = (name || '').trim().replace(/^\/+|\/+$/g, '')
    if (!trimmed) return ''
    if (!prefix || trimmed.startsWith(prefix)) return trimmed
    return `${prefix}${trimmed}`
}

export function useSnoozedMail(accountId, t) {
    const snoozeKey = `snoozed_mail_${accountId}`
    const [snoozeState, setSnoozeState] = useState(null)
    const snoozedMessages = useMemo(() => {
        if (snoozeState?.key === snoozeKey) return snoozeState.entries
        return readSnoozedMail(accountId)
    }, [accountId, snoozeKey, snoozeState])
    const [snoozeClock, setSnoozeClock] = useState(null)
    useEffect(() => {
        setSnoozeClock({ key: snoozeKey, now: Date.now() })
    }, [snoozeKey])
    const activeSnoozes = useMemo(() => snoozeClock?.key === snoozeKey
        ? snoozedMessages.filter(({ until }) => until > snoozeClock.now) : [],
        [snoozedMessages, snoozeClock, snoozeKey])
    useEffect(() => {
        if (!accountId || !activeSnoozes.length) return
        const next = Math.min(...activeSnoozes.map(({ until }) => until))
        const timer = window.setTimeout(() => {
            const now = Date.now()
            const prefs = getNotificationSettings(accountId)
            if (prefs.enabled && !isWithinQuietHours(prefs)) {
                for (const entry of activeSnoozes.filter(({ until }) => until <= now)) {
                    void notifyReminder({
                        kind: 'snooze',
                        title: t('Snoozed message returned'),
                        body: prefs.showPreview ? entry.subject : '',
                        sound: prefs.soundMode !== 'none',
                    })
                }
            }
            setSnoozeClock({ key: snoozeKey, now })
        }, Math.min(2_147_483_647, Math.max(1, next - Date.now())))
        return () => window.clearTimeout(timer)
    }, [accountId, activeSnoozes, snoozeKey, t])
    const saveSnoozes = (entries) => {
        try {
            localStorage.setItem(snoozeKey, JSON.stringify(entries))
            setSnoozeState({ key: snoozeKey, entries })
            setSnoozeClock({ key: snoozeKey, now: Date.now() })
            return true
        } catch {
            notify.error(t('Could not save the snooze.'))
            return false
        }
    }
    return { activeSnoozes, saveSnoozes }
}

const NO_HIDDEN_BARS = []

// `hiddenBars` lists bars to hide without unmounting them (focus reading);
// the center plane, and the message iframe in it, is never re-created.
export function MailDynamicLayout({ layoutData, mailboxesBar, maillistBar, tabsBar, toolsBar, centerPlane, containerRef, hideCenterPlane = false, hiddenBars = NO_HIDDEN_BARS, className = '' }) {
    const bars = {
        mailboxes: mailboxesBar,
        maillist: maillistBar,
        tabs: tabsBar,
        tools: toolsBar
    }

    const { top = [], bottom = [], left = [], right = [] } = layoutData || {
        top: ['tabs'],
        bottom: ['tools'],
        left: ['mailboxes', 'maillist'],
        right: []
    }

    const normalizeStack = (items) => {
        if (!Array.isArray(items)) return []
        return items
    }

    const topStack = normalizeStack(top)
    const bottomStack = normalizeStack(bottom)
    const leftStack = normalizeStack(left)
    const rightStack = normalizeStack(right)

    const renderStack = (keys, reverse = false, region) => {
        const arr = reverse ? [...keys].reverse() : keys
        return arr.filter((key) => bars[key]).map(key => (
            <div key={key} className={`db-layout-region db-layout-region--${region}`} {...hiddenBarProps(hiddenBars.includes(key))}>
                {bars[key]}
            </div>
        ))
    }

	    return (
	        <div className={className || undefined} style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%', overflow: 'hidden', background: 'var(--c-bg)' }}>
	            {renderStack(topStack, false, 'top')}
	            <div ref={containerRef} style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative' }}>
	                {renderStack(leftStack, false, 'left')}
	                <div
	                    style={
	                        hideCenterPlane
	                            ? { display: 'none' }
                            : { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden', position: 'relative' }
                    }
                    aria-hidden={hideCenterPlane ? 'true' : undefined}
                >
                    {centerPlane}
                </div>
                {renderStack(rightStack, true, 'right')}
            </div>
            {renderStack(bottomStack, true, 'bottom')}
        </div>
    )
}
