// Helpers and small components shared by DashboardPage and MailSection.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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

export const SubmenuBar = ({ children, submenuScrollRef, submenuMoreRef, submenuVisibleCount, setSubmenuVisibleCount }) => {
    const { t } = useTranslation()
    const [isMoreOpen, setIsMoreOpen] = useState(false)
    const measureRef = useRef(null)

    useLayoutEffect(() => {
        const check = () => {
            if (!measureRef.current || !submenuScrollRef.current) return
            const items = Array.from(measureRef.current.querySelectorAll('li'))
            // Current available width of the component
            const containerWidth = measureRef.current.parentElement.offsetWidth
            
            let totalWidth = 0
            const widths = items.map(li => {
                const w = li.offsetWidth + 2 // width + gap
                totalWidth += w
                return w
            })

            // If everything fits without the "More" button, display all
            if (totalWidth <= containerWidth) {
                setSubmenuVisibleCount((prev) => (prev === items.length ? prev : items.length))
                return
            }

            // Otherwise, we need space for the "More" button (~42px)
            const moreBtnWidth = 42
            let used = moreBtnWidth
            let count = 0
            for (let i = 0; i < widths.length; i++) {
                if (used + widths[i] <= containerWidth) {
                    used += widths[i]
                    count++
                } else {
                    break
                }
            }
            setSubmenuVisibleCount((prev) => (prev === count ? prev : count))
        }
        const ro = new ResizeObserver(check)
        if (submenuScrollRef.current && submenuScrollRef.current.parentElement) {
            ro.observe(submenuScrollRef.current.parentElement)
        }
        check()
        return () => ro.disconnect()
    }, [children, submenuScrollRef, setSubmenuVisibleCount])

    const moreBtnWrapRef = useRef(null)

    // Close more menu when clicking outside the entire button+menu area
    useEffect(() => {
        if (!isMoreOpen) return
        const handleClick = (e) => {
            if (moreBtnWrapRef.current && !moreBtnWrapRef.current.contains(e.target)) {
                setIsMoreOpen(false)
            }
        }
        // Use mousedown so it fires before any click handlers inside
        document.addEventListener('mousedown', handleClick)
        return () => document.removeEventListener('mousedown', handleClick)
    }, [isMoreOpen])

    const childList = []
    React.Children.forEach(children, child => {
        if (child && child.type === React.Fragment) {
            React.Children.forEach(child.props.children, c => childList.push(c))
        } else if (child) {
            childList.push(child)
        }
    })

    // Flattern nested lists if they are wrapped in ribbons
    const ribbonChildren = []
    childList.forEach(child => {
        if (child && child.type === 'ul') {
            React.Children.forEach(child.props.children, c => ribbonChildren.push(c))
        } else {
            ribbonChildren.push(child)
        }
    })

    const visible = ribbonChildren.slice(0, submenuVisibleCount)
    const hidden = ribbonChildren.slice(submenuVisibleCount)

    return (
        <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', position: 'relative' }}>
            <div ref={measureRef} style={{ position: 'absolute', visibility: 'hidden', pointerEvents: 'none', display: 'flex', gap: 2, whiteSpace: 'nowrap', left: -9999 }}>
                <ul style={{ display: 'flex', gap: 2 }}>{ribbonChildren}</ul>
            </div>
            <div className="db-submenu-scroll" ref={submenuScrollRef}>
                <ul style={{ display: 'flex', gap: 2, margin: 0, padding: '0 10px', listStyle: 'none' }}>
                    {visible}
                </ul>
            </div>
            {hidden.length > 0 && (
                <div ref={moreBtnWrapRef} style={{ position: 'relative', flexShrink: 0 }}>
                    <button className="db-submenu-more-btn" aria-label={t('More actions')} title={t('More actions')} aria-expanded={isMoreOpen} onClick={() => setIsMoreOpen(prev => !prev)}>
                        <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
                    </button>
                    {isMoreOpen && (
                        <div className="db-overflow-menu" ref={submenuMoreRef} onClick={() => setIsMoreOpen(false)}>
                            <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column' }}>
                                {hidden.map((child, i) => (
                                    <div key={i} className="db-overflow-menu-item">
                                        {child}
                                    </div>
                                ))}
                            </ul>
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}

export function LayoutFrame({ region, bar, children }) {
    if (!bar) return children
    const safeRegion = ['top', 'bottom', 'left', 'right'].includes(region) ? region : 'top'
    const isRow = safeRegion === 'left' || safeRegion === 'right'
    const placeBefore = safeRegion === 'top' || safeRegion === 'left'
    const wrapBar = (node) => (
        <div className={`db-layout-region db-layout-region--${safeRegion}`} style={{ display: 'contents' }}>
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

export function useClock() {
    const [now, setNow] = useState(new Date())
    useEffect(() => {
        const timer = setInterval(() => setNow(new Date()), 1000)
        return () => clearInterval(timer)
    }, [])

    const hour12 = systemHour12Preference()
    const timeOptions = { hour: '2-digit', minute: '2-digit' }
    if (typeof hour12 === 'boolean') timeOptions.hour12 = hour12

    const timeStr = new Intl.DateTimeFormat(uiLocale(), timeOptions).format(now)
    const dateStr = new Intl.DateTimeFormat(uiLocale(), { day: '2-digit', month: '2-digit', year: 'numeric' }).format(now)
    return { time: timeStr, date: dateStr }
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

export function MailDynamicLayout({ layoutData, mailboxesBar, maillistBar, tabsBar, toolsBar, centerPlane, hideCenterPlane = false }) {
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
            <div key={key} className={`db-layout-region db-layout-region--${region}`} style={{ display: 'contents' }}>
                {bars[key]}
            </div>
        ))
    }

	    return (
	        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%', overflow: 'hidden', background: 'var(--c-bg)' }}>
	            {renderStack(topStack, false, 'top')}
	            <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative' }}>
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
