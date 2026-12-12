import Clock from '../components/Clock.jsx'
import { systemHour12Preference } from '../utils/timeFormat.js'
import { confirmDialog, promptDialog } from '../utils/dialog.js'
import CalendarInvitation from '../components/CalendarInvitation.jsx'
import OfficeAttachmentPreview from '../components/OfficeAttachmentPreview.jsx'
import { buildSpamModel, isLikelySpam, MAX_SPAM_EXAMPLES, spamFeatures } from '../utils/spamModel.js'
import UnifiedInbox from '../components/UnifiedInbox.jsx'
import MailReadingControls, { useMailReadingSettings } from '../components/MailReadingControls.jsx'
import React, { lazy, Suspense, useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { apiFetch, downloadApiFile } from '../utils/api'
import {
    normalizeMailboxResponse,
    indexInOrderIgnoreCase,
    defaultMailboxSidebarPriority,
} from '../utils/mailboxes'
import { useOfflineSync } from '../context/OfflineSyncContext.jsx'
import { useTheme } from '../context/ThemeContext.jsx'
import CommandPalette from '../components/CommandPalette.jsx'
import Avatar from '../components/Avatar.jsx'
import ComposeMailContent from '../components/ComposeMailContent.jsx'
import ComposeFormatTools from '../components/ComposeFormatTools.jsx'
import { ComposeEditorProvider } from '../context/ComposeEditorContext.jsx'
import MailAuthBanner from '../components/MailAuthBanner.jsx'
import ListUnsubscribeBanner from '../components/ListUnsubscribeBanner.jsx'
import MailHeadersPanel from '../components/MailHeadersPanel.jsx'
// The non-mail sections and the settings overlay are each mounted only when the
// user opens them, so they are split out of the dashboard bundle.
const ContactsSection = lazy(() => import('../components/ContactsSection.jsx'))
const CalendarSection = lazy(() => import('../components/CalendarSection.jsx'))
const TodoSection = lazy(() => import('../components/TodoSection.jsx'))
import {
    buildDraftSavePayload,
    getComposeTitle,
    isComposeDraftDirty,
    isComposeDraftModified,
    normalizeComposeDraft,
    parseComposeBody,
    parseComposeRecipients,
    closeLinkedDraftEditors,
} from '../utils/compose.js'
import { queueComposeSend } from '../utils/composeSend.js'
import { persistDraftRecovery } from '../utils/draftRecovery.js'
import { createTask } from '../utils/todoApi.js'
import { createEvent } from '../utils/calendarApi.js'
import { mailToTask, mailToEvent } from '../utils/mailToItem.js'
import { getActiveComboMap, matchShortcut } from '../utils/keyboardShortcuts.js'
import {
    getComposeSettings,
    buildNewMailFields,
    buildReplyPlainBody,
    autoCcRecipients,
} from '../utils/composeSettings.js'
import { buildThreads } from '../utils/threading.js'
import { getUIPreferences } from '../utils/uiPreferences.js'
import ExternalLinkPrompt from '../components/ExternalLinkPrompt.jsx'
import {
    copyTextToClipboard,
    getLinkClickBehavior,
    getUrlDomain,
    installIframeLinkInterceptor,
    loadMailImages,
    openExternalUrl,
    sanitizeMailHtml,
    setDomainLinkBehavior,
    setLinkClickBehavior,
} from '../utils/externalLinks.js'
import { getMailSanitizeOptions } from '../utils/mailRenderOptions.js'
import {
    buildHeaderFallback,
    buildHeadersFileName,
    fullMessageFromRawBytes,
    mailHeadersKey,
} from '../utils/mailHeaders.js'
import { clearAccountSession } from '../utils/accountStorage.js'
import { subscribeMailto, requestNewCompose } from '../utils/mailtoInbox.js'
import { subscribeNavigate, requestNewEvent, requestNewTask } from '../utils/crossLinks.js'
import { subscribeEml } from '../utils/emlInbox.js'
import { currentPlatform, notifyMailSync, notifyNewMail, notifyReminder, setUnreadBadge, subscribeNotificationOpen, dismissNotificationForMail } from '../utils/notifications.js'
import { getGeneralSettings } from '../utils/generalSettings.js'
import { dedupeMailboxes, mailboxIdentity, mailKey, mailQuery, sameMail, queueMailActions } from '../utils/mailIdentity.js'
import { getNotificationSettings, isWithinQuietHours, shouldNotifyForMail } from '../utils/notificationSettings.js'
import { loadSnoozedMail, removeSnoozedMail, saveSnoozedMail } from '../utils/snoozedMail.js'
import {
    isDefaultMailClient,
    setAsDefaultMailClient,
    hasShownDefaultPrompt,
    markDefaultPromptShown,
} from '../utils/defaultMailClient.js'
import { saveWindowPreferences, markAuthenticationComplete, shouldUseFullscreen, restoreSavedWindowGeometry } from '../utils/windowPreferences.js'
import {
    buildExportBaseName,
    buildFallbackEmlContent,
    buildFallbackMsgContent,
    buildMailHtmlDocument,
    buildMailPlainText,
    buildSimplePdfBytes,
    getMailSenderLabel,
    escapeHtml,
    htmlToPlainText,
} from '../utils/mailExportHelpers.js'
import './DashboardPage.css'
const SettingsPage = lazy(() => import('./SettingsPage.jsx'))
import { invoke } from '@tauri-apps/api/core'

const EMPTY_OBJECT = Object.freeze({})
const TOOLBAR_STYLE_DEFAULT = 'icon_text_small'
const TOOLBAR_STYLE_OPTIONS = new Set([
    'icon_small',
    'icon_large',
    'text_small',
    'icon_text_small',
    'icon_text_large_vertical',
])

function normalizeToolbarStyle(value) {
    const normalized = (value || '').toString().trim().toLowerCase()
    return TOOLBAR_STYLE_OPTIONS.has(normalized) ? normalized : TOOLBAR_STYLE_DEFAULT
}

// Requests a close of the window this view runs in. The Rust side turns the
// request into hide-to-background (see src-tauri/src/lib.rs), so the app keeps
// syncing mail; outside Tauri this is a no-op.
async function requestWindowClose() {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        await getCurrentWindow().close()
    } catch {
        // Tauri API unavailable — nothing to close.
    }
}

function resizeIframeToContent(iframe) {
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

function MarkOpenThreadMessageRead({ mail, mailId, delaySeconds, markSeen }) {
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

function ResizableHtmlIframe({ html, title, onLinkClick, accountId }) {
    const { t } = useTranslation()
    const ref = useRef(null)

    useEffect(() => {
        const iframe = ref.current
        if (!iframe) return
        let disposeLinks = null

        const handleResize = () => resizeIframeToContent(iframe)
        const attachImageListeners = () => {
            try {
                const doc = iframe.contentDocument
                const images = Array.from(doc?.images || [])
                images.forEach((img) => {
                    if (!img) return
                    if (img.complete && img.naturalWidth > 0) return
                    img.addEventListener('load', handleResize, { once: true })
                    img.addEventListener('error', handleResize, { once: true })
                })
            } catch {
                // ignore
            }
        }

        iframe.onload = () => {
            handleResize()
            attachImageListeners()
            if (disposeLinks) disposeLinks()
            disposeLinks = installIframeLinkInterceptor(iframe, onLinkClick)
            window.setTimeout(handleResize, 50)
            window.setTimeout(handleResize, 250)
        }

        iframe.srcdoc = sanitizeMailHtml(html, getMailSanitizeOptions(accountId, t)) || ''
        window.setTimeout(handleResize, 50)
        return () => {
            if (iframe) iframe.onload = null
            if (disposeLinks) disposeLinks()
        }
    }, [html, onLinkClick, accountId, t])

    return <iframe ref={ref} title={title} sandbox="allow-same-origin" />
}

const SubmenuBar = ({ children, submenuScrollRef, submenuMoreRef, submenuVisibleCount, setSubmenuVisibleCount }) => {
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
                    <button className="db-submenu-more-btn" onClick={() => setIsMoreOpen(prev => !prev)}>
                        <img src="/img/icons/three-point.svg" className="svg-icon-inline" />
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

function LayoutFrame({ region, bar, children }) {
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
    'INBOX': { icon: <img src="/img/icons/inbox.svg" alt="" className="svg-icon-inline" />, label: 'Inbox' },
    'Inbox': { icon: <img src="/img/icons/inbox.svg" alt="" className="svg-icon-inline" />, label: 'Inbox' },
    'Starred': { icon: <img src="/img/icons/star.svg" alt="" className="svg-icon-inline" />, label: 'Starred' },
    'Snoozed': { icon: <img src="/img/icons/clock.svg" alt="" className="svg-icon-inline" />, label: 'Snoozed' },
    'Sent': { icon: <img src="/img/icons/sentbox.svg" alt="" className="svg-icon-inline" />, label: 'Sent Items' },
    'Sent Items': { icon: <img src="/img/icons/sentbox.svg" alt="" className="svg-icon-inline" />, label: 'Sent Items' },
    'Drafts': { icon: <img src="/img/icons/draft.svg" alt="" className="svg-icon-inline" />, label: 'Drafts' },
    'Archive': { icon: <img src="/img/icons/archive.svg" alt="" className="svg-icon-inline" />, label: 'Archive' },
    'Trash': { icon: <img src="/img/icons/recycle-bin.svg" alt="" className="svg-icon-inline" />, label: 'Trash' },
    'Spam': { icon: <img src="/img/icons/spambox.svg" alt="" className="svg-icon-inline" />, label: 'Spam' },
    'Junk': { icon: <img src="/img/icons/spambox.svg" alt="" className="svg-icon-inline" />, label: 'Spam' },
    'All Mail': { icon: <img src="/img/icons/all-mails.svg" alt="" className="svg-icon-inline" />, label: 'All Mail' },
    '[Gmail]/All Mail': { icon: <img src="/img/icons/all-mails.svg" alt="" className="svg-icon-inline" />, label: 'All Mail' },
}

// IMAP SPECIAL-USE role -> icon + canonical label. Recognising folders by
// their server-provided role (instead of guessing from the name) lets us show
// Gmail's special folders correctly regardless of the account's language.
const ROLE_MAP = {
    inbox: { icon: <img src="/img/icons/inbox.svg" alt="" className="svg-icon-inline" />, label: 'Inbox' },
    drafts: { icon: <img src="/img/icons/draft.svg" alt="" className="svg-icon-inline" />, label: 'Drafts' },
    sent: { icon: <img src="/img/icons/sentbox.svg" alt="" className="svg-icon-inline" />, label: 'Sent Items' },
    all: { icon: <img src="/img/icons/all-mails.svg" alt="" className="svg-icon-inline" />, label: 'All Mail' },
    archive: { icon: <img src="/img/icons/archive.svg" alt="" className="svg-icon-inline" />, label: 'Archive' },
    junk: { icon: <img src="/img/icons/spambox.svg" alt="" className="svg-icon-inline" />, label: 'Spam' },
    trash: { icon: <img src="/img/icons/trash-bin.svg" alt="" className="svg-icon-inline" />, label: 'Trash' },
    flagged: { icon: <img src="/img/icons/label.svg" alt="" className="svg-icon-inline" />, label: 'Starred' },
    important: { icon: <img src="/img/icons/label.svg" alt="" className="svg-icon-inline" />, label: 'Important' },
}

// Sidebar ordering for special folders, keyed by role. Lower sorts first.
const ROLE_SIDEBAR_PRIORITY = {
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

function folderInfo(name, role, translate) {
    const localize = (info) => translate ? { ...info, label: translate(info.label) } : info
    if (role && ROLE_MAP[role]) {
        return localize(ROLE_MAP[role])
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
        return { icon: <img src="/img/icons/label.svg" alt="" className="svg-icon-inline" />, label: leaf }
    }
    const knownFolder = FOLDER_MAP[clean] || FOLDER_MAP[name]
    return knownFolder ? localize(knownFolder) : { icon: <img src="/img/icons/folder.svg" alt="" className="svg-icon-inline" />, label: leaf }
}

function formatBytes(bytes) {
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

function attachmentUrl(accountId, uid, attachmentId, mailbox, online, uidValidity) {
    const path = online
        ? `/api/mail/${accountId}/content/${encodeURIComponent(uid)}/attachments/${attachmentId}`
        : `/api/offline/${accountId}/local-content/${encodeURIComponent(uid)}/attachments/${attachmentId}`
    return `${path}?${mailQuery(mailbox, uidValidity)}`
}

function CollapsedTab({ label, title, onClick }) {
    return (
        <button type="button" className="db-collapsed-tab" title={title} onClick={onClick}>
            <span className="db-collapsed-tab__label">{label}</span>
        </button>
    )
}

const MAIL_FILTER_OPTIONS = [
    { key: 'all', label: 'All', icon: <img src="/img/icons/all-mails.svg" alt="" className="svg-icon-inline" /> },
    { key: 'unread', label: 'Unread', icon: <img src="/img/icons/unreaed.svg" alt="" className="svg-icon-inline" /> },
    { key: 'suspectedSpam', label: 'Suspected spam', icon: <img src="/img/icons/spambox.svg" alt="" className="svg-icon-inline" /> },
    { key: 'toMe', label: 'To me', icon: <img src="/img/icons/arrow-no-tail.svg" alt="" className="svg-icon-inline" /> },
]

const MAIL_SORT_OPTIONS = [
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

function normalizeMailText(value) {
    return (value || '').toString().trim().toLocaleLowerCase()
}

function createComposeSessionId() {
    return `compose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function getMailType(mail) {
    return normalizeMailText(mail?.content_type) || 'unknown'
}

function getMailCategory(mail) {
    const explicitCategory = normalizeMailText(mail?.category)
    if (explicitCategory) return explicitCategory

    const mailType = getMailType(mail)
    if (mailType.startsWith('multipart/')) return 'multipart'
    if (mailType.startsWith('text/')) return 'text'
    if (mailType.startsWith('image/')) return 'image'
    if (mailType.startsWith('application/')) return 'application'
    return mailType
}

function getSortDirectionLabel(sortBy, direction) {
    return MAIL_SORT_DIRECTION_LABELS[sortBy]?.[direction] || 'Newest on top'
}

function isLabelMailbox(value) {
    return /^(Labels|Etiketler|\[Labels\])(\/|$)/i.test((value || '').trim())
}

function isMailboxSectionRoot(value) {
    return ['Folders', 'Labels', 'Etiketler', '[Labels]'].includes((value || '').trim())
}

function isMoveTargetMailbox(value) {
    const mailbox = (value || '').trim()
    if (!mailbox || isMailboxSectionRoot(mailbox)) return false
    return !isLabelMailbox(mailbox)
}

async function fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail, signal) {
    const query = `${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`
    const options = { cache: 'no-store', signal }
    let response = await apiFetch(`/api/offline/${accountId}/local-content/${query}`, options)
    if (!response.ok && canUseRemoteMail) {
        response = await apiFetch(`/api/mail/${accountId}/content/${query}`, options)
    }
    return response.ok ? response.json() : null
}

const MAIL_IDS_DRAG_MIME = 'application/x-guvercin-mail-ids'

function parseDraggedMailIds(dataTransfer) {
    try {
        const { ids } = JSON.parse(dataTransfer.getData(MAIL_IDS_DRAG_MIME))
        return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === 'string'))] : []
    } catch {
        return []
    }
}

const LABEL_NAMESPACE_ROOTS = ['Labels', 'Etiketler', '[Labels]']

function stripLabelMailboxNamespace(value) {
    return (value || '')
        .trim()
        .replace(/^(Labels|Etiketler)\//i, '')
        .replace(/^\[Labels\]\//i, '')
}

function getMailLabels(mail) {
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

function toggleMailLabelState(mail, labelKey, shouldAdd) {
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

function createDefaultAdvancedSearchDraft() {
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

function buildAdvancedSearchPayload(draft) {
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

function isValidImapLabelKeyword(value) {
    const trimmed = (value || '').trim()
    if (!trimmed) return false
    return !trimmed.split('').some((char) => (
        /\s/.test(char) || ['(', ')', '{', '%', '*', '"', '\\', ']'].includes(char)
    ))
}

function isCurrentLabelMailbox(mailbox, labelKey) {
    const normalizedMailbox = stripLabelMailboxNamespace(mailbox).toLowerCase()
    const normalizedLabel = (labelKey || '').trim().toLowerCase()
    return normalizedMailbox !== '' && normalizedMailbox === normalizedLabel
}

function getMailboxNamespacePrefix(mailboxes, namespaceRoots) {
    const root = namespaceRoots.find((candidate) => (
        Array.isArray(mailboxes)
        && mailboxes.some((mailbox) => mailbox === candidate || mailbox.startsWith(`${candidate}/`))
    ))
    return root ? `${root}/` : ''
}

function applyMailboxNamespace(name, prefix) {
    const trimmed = (name || '').trim().replace(/^\/+|\/+$/g, '')
    if (!trimmed) return ''
    if (!prefix || trimmed.startsWith(prefix)) return trimmed
    return `${prefix}${trimmed}`
}

async function saveBlobWithPicker(blob, options) {
    const { suggestedName, types } = options

    if ('__TAURI_INTERNALS__' in window) {
        const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()))
        const saved = await invoke('save_export_file_to_path', { suggestedName, bytes })
        if (!saved) throw new DOMException('Save cancelled', 'AbortError')
        return
    }

    if (typeof window.showSaveFilePicker === 'function') {
        try {
            const handle = await window.showSaveFilePicker({ suggestedName, types })
            const writable = await handle.createWritable()
            await writable.write(blob)
            await writable.close()
            return
        } catch (error) {
            if (error?.name === 'AbortError') throw error
        }
    }

    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = suggestedName
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function printMailHtml(html) {
    return new Promise((resolve, reject) => {
        const frame = document.createElement('iframe')
        frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
        frame.style.position = 'fixed'
        frame.style.right = '0'
        frame.style.bottom = '0'
        frame.style.width = '0'
        frame.style.height = '0'
        frame.style.border = '0'

        const cleanup = () => {
            window.setTimeout(() => frame.remove(), 1000)
        }

        frame.onload = async () => {
            await loadMailImages(frame.contentDocument)
            const targetWindow = frame.contentWindow
            if (!targetWindow) {
                cleanup()
                reject(new Error('Print view could not be created.'))
                return
            }

            let settled = false
            const settle = () => {
                if (settled) return
                settled = true
                cleanup()
                resolve()
            }

            const handleAfterPrint = () => {
                targetWindow.removeEventListener('afterprint', handleAfterPrint)
                settle()
            }

            targetWindow.addEventListener('afterprint', handleAfterPrint)
            window.setTimeout(() => {
                try {
                    targetWindow.focus()
                    targetWindow.print()
                    window.setTimeout(settle, 1500)
                } catch (error) {
                    targetWindow.removeEventListener('afterprint', handleAfterPrint)
                    cleanup()
                    reject(error)
                }
            }, 120)
        }

        document.body.appendChild(frame)
        frame.srcdoc = sanitizeMailHtml(html, { forPrint: true })
    })
}

async function buildVisualPdfBytesFromHtml(html, { accountId } = {}) {
    const pageWidthPt = 595.28
    const pageHeightPt = 841.89
    const marginPt = 20
    const printableWidthPt = pageWidthPt - marginPt * 2
    const printableHeightPt = pageHeightPt - marginPt * 2

    const frame = document.createElement('iframe')
    frame.style.position = 'fixed'
    frame.style.left = '-10000px'
    frame.style.top = '0'
    frame.style.width = '1024px'
    frame.style.height = '1000px'
    frame.style.border = '0'
    frame.style.background = 'white'
    frame.setAttribute('aria-hidden', 'true')
    frame.setAttribute('sandbox', 'allow-same-origin')

    const cleanup = () => {
        window.setTimeout(() => frame.remove(), 200)
    }

    const awaitLoad = () => new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('HTML render timed out.')), 20000)
        frame.onload = () => {
            window.clearTimeout(timer)
            resolve()
        }
    })

    document.body.appendChild(frame)
    frame.srcdoc = sanitizeMailHtml(html, { accountId, forPrint: true })
    await awaitLoad()

    const doc = frame.contentDocument
    if (!doc) {
        cleanup()
        throw new Error('HTML render failed.')
    }

    await loadMailImages(doc)
    const images = Array.from(doc.images || [])
    const awaitImages = async () => {
        const start = Date.now()
        await Promise.all(images.map((img) => new Promise((resolve) => {
            if (!img) return resolve()
            if (img.complete || !img.hasAttribute('src')) return resolve()
            const done = () => {
                img.removeEventListener('load', done)
                img.removeEventListener('error', done)
                resolve()
            }
            img.addEventListener('load', done)
            img.addEventListener('error', done)
        })))
        // extra small wait for layout
        const elapsed = Date.now() - start
        if (elapsed < 150) {
            await new Promise((r) => window.setTimeout(r, 150 - elapsed))
        }
    }

    await awaitImages()

    try {
        const [{ default: html2canvas }, { PDFDocument }] = await Promise.all([
            import('html2canvas'),
            import('pdf-lib'),
        ])

        const body = doc.body
        const rect = body.getBoundingClientRect()
        const width = Math.max(1, Math.ceil(rect.width || doc.documentElement.scrollWidth || 1024))
        const height = Math.max(1, Math.ceil(doc.documentElement.scrollHeight || body.scrollHeight || 1000))
        frame.style.width = `${width}px`
        frame.style.height = `${Math.min(height, 1200)}px`

        const canvas = await html2canvas(body, {
            backgroundColor: '#ffffff',
            scale: 2,
            useCORS: true,
            allowTaint: false,
            windowWidth: width,
            windowHeight: height,
            scrollX: 0,
            scrollY: 0,
        })

        const ptPerPx = printableWidthPt / canvas.width
        const sliceHeightPx = Math.max(1, Math.floor(printableHeightPt / ptPerPx))

        const pdf = await PDFDocument.create()

        const toJpegBytes = (canvasEl) => {
            const dataUrl = canvasEl.toDataURL('image/jpeg', 0.92)
            const base64 = dataUrl.split(',')[1] || ''
            const binary = atob(base64)
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
            return bytes
        }

        for (let y = 0; y < canvas.height; y += sliceHeightPx) {
            const slice = document.createElement('canvas')
            slice.width = canvas.width
            slice.height = Math.min(sliceHeightPx, canvas.height - y)
            const ctx = slice.getContext('2d')
            ctx.drawImage(canvas, 0, y, canvas.width, slice.height, 0, 0, canvas.width, slice.height)

            const jpegBytes = toJpegBytes(slice)
            const jpg = await pdf.embedJpg(jpegBytes)
            const page = pdf.addPage([pageWidthPt, pageHeightPt])
            const drawHeightPt = slice.height * ptPerPx
            page.drawImage(jpg, {
                x: marginPt,
                y: pageHeightPt - marginPt - drawHeightPt,
                width: printableWidthPt,
                height: drawHeightPt,
            })
        }

        const out = await pdf.save()
        cleanup()
        return out
    } catch (error) {
        cleanup()
        throw error
    }
}

function useSnoozedMail(accountId, t) {
    const snoozeKey = `snoozed_mail_${accountId}`
    const [snoozeState, setSnoozeState] = useState(null)
    const snoozedMessages = useMemo(
        () => (snoozeState?.key === snoozeKey ? snoozeState.entries : []),
        [snoozeKey, snoozeState])
    const [snoozeClock, setSnoozeClock] = useState(null)
    // Applies a change to this account's list, whatever it currently holds.
    const updateEntries = useCallback((change) => {
        setSnoozeState((state) => ({ key: snoozeKey, entries: change(state?.key === snoozeKey ? state.entries : []) }))
        setSnoozeClock({ key: snoozeKey, now: Date.now() })
    }, [snoozeKey])
    useEffect(() => {
        if (!accountId) return
        let cancelled = false
        let retry
        const load = async () => {
            try {
                const entries = await loadSnoozedMail(accountId)
                // A snooze added while loading takes precedence.
                if (!cancelled) updateEntries((current) => [
                    ...entries.filter((entry) => !current.some(({ key }) => key === entry.key)), ...current,
                ])
            } catch (error) {
                console.error('Failed to load snoozed messages:', error)
                if (!cancelled) retry = window.setTimeout(load, 5000)
            }
        }
        void load()
        return () => {
            cancelled = true
            window.clearTimeout(retry)
        }
    }, [accountId, updateEntries])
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
    const addSnooze = async (entry) => {
        try {
            await saveSnoozedMail(accountId, entry)
        } catch {
            window.alert(t('Could not save the snooze.'))
            return false
        }
        updateEntries((current) => [...current.filter(({ key }) => key !== entry.key), entry])
        return true
    }
    const endSnooze = async (key) => {
        try {
            await removeSnoozedMail(accountId, key)
        } catch {
            window.alert(t('Could not save the snooze.'))
            return
        }
        updateEntries((current) => current.filter((entry) => entry.key !== key))
    }
    return { activeSnoozes, addSnooze, endSnooze }
}

const DashboardPage = () => {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const location = useLocation()
    const { themeMode, themeName, setThemeMode, setThemeName } = useTheme()
    const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
    const {
        networkOnline,
        backendReachable,
        imapReachable,
        smtpReachable,
        remoteMailAvailable,
        queueDepth,
        retryableFailures,
        stoppedActions,
        syncState,
        lastSyncAt,
        lastError,
        keyringBlocked,
        transfer,
        refreshStatus,
        flushQueue,
    } = useOfflineSync()
    const keyringHelp = keyringBlocked && t(currentPlatform() === 'linux'
        ? 'Start or unlock your system keyring (Secret Service) to open your encrypted mail.'
        : 'Unlock your system keyring to open your encrypted mail.')
    const syncSummary = keyringHelp || (!networkOnline
        ? t('Offline. Check your internet connection.')
        : /auth|credential|token|password/i.test(lastError || '')
            ? t('Sign in to your account again.')
            : !backendReachable || !imapReachable
                ? t('Mail server connection unavailable. Check account settings or reconnect.')
                : syncState === 'syncing'
                    ? t('{{count}} messages are syncing.', { count: queueDepth || 1 })
                    : queueDepth > 0
                        ? t('{{count}} messages are waiting to sync.', { count: queueDepth })
                        : stoppedActions > 0
                            ? t('Some mail actions could not be synchronized.')
                            : t('Messages are up to date.'))

    const [activeSection, setActiveSection] = useState('mail')
    const [quickReplyRequested, setQuickReplyRequested] = useState(false)
    // Shared search box for the non-mail workspaces (Contacts / Calendar / Todo).
    // The main navbar search drives this so it searches whatever page you're on.
    const [sectionSearch, setSectionSearch] = useState('')
    const [compactSearchOpen, setCompactSearchOpen] = useState(false)
    const compactSearchButton = useRef(null)
    const [appLayout, setAppLayout] = useState({
        top: ['tools', 'main', 'tabs'],
        bottom: [],
        left: ['apps', 'mailboxes', 'maillist'],
        right: []
    })
    const [accountId, setAccountId] = useState(null)
    const { activeSnoozes, addSnooze, endSnooze } = useSnoozedMail(accountId, t)
    const mailDownload = useRef(null)
    const downloadingMail = Boolean(transfer?.receiving)
    useEffect(() => {
        const previous = mailDownload.current
        mailDownload.current = backendReachable ? { accountId, downloadingMail } : null
        if (!accountId || !backendReachable || previous?.accountId !== accountId ||
            previous.downloadingMail === downloadingMail || !getGeneralSettings().showSyncNotifications) return
        const preferences = getNotificationSettings(accountId)
        if (preferences.enabled && !isWithinQuietHours(preferences)) {
            void notifyMailSync(t(downloadingMail ? 'Mailbox download started' : 'Mailbox download ended'))
        }
    }, [accountId, backendReachable, downloadingMail, t])
    const [accountForm, setAccountForm] = useState({})
    const [outboxOpen, setOutboxOpen] = useState(false)
    const [outboxResult, setOutboxResult] = useState(null)
    const outboxEntries = outboxResult?.accountId === accountId ? outboxResult.entries : null
    const [outboxError, setOutboxError] = useState(false)
    const outboxDialogRef = useRef(null)
    const [email, setEmail] = useState('')

    const [connected, setConnected] = useState(false)
    const [connecting, setConnecting] = useState(false)
    const [folders, setFolders] = useState([])
    const [labels, setLabels] = useState([])
    // Mailbox name -> IMAP SPECIAL-USE role, and the set of non-selectable
    // container mailboxes (e.g. "[Gmail]") we flatten out of the tree.
    const [mailboxRoles, setMailboxRoles] = useState({})
    const [noselectMailboxes, setNoselectMailboxes] = useState([])
    const [mailboxCounts, setMailboxCounts] = useState({})
    const [selectedFolder, setSelectedFolder] = useState('INBOX')
    const [searchText, setSearchText] = useState('')
    const [listMode, setListMode] = useState('mailbox')
    const [activeSearch, setActiveSearch] = useState(null)
    const [isAdvancedSearchOpen, setIsAdvancedSearchOpen] = useState(false)
    const [advancedSearchDraft, setAdvancedSearchDraft] = useState(() => createDefaultAdvancedSearchDraft())
    const [mails, setMails] = useState([])
    const [selectedMail, updateSelectedMail] = useState(null)
    const [mailContent, setMailContent] = useState(null)
    const [loadingMails, setLoadingMails] = useState(false)
    const [loadingContent, setLoadingContent] = useState(false)
    const [currentPage, setCurrentPage] = useState(1)
    const [perPage, setPerPage] = useState(50)
    const [inlineComposeSession, setInlineComposeSession] = useState(null)
    const [tabs, setTabs] = useState([])
    useEffect(() => {
        if (!accountId || typeof BroadcastChannel !== 'function') return
        const channel = new BroadcastChannel(`guvercin-compose-${accountId}`)
        channel.onmessage = ({ data }) => {
            if (data?.type !== 'draft' || !data.fromLinkedEditor || !data.draft?.syncId) return
            const apply = (session) => session?.draft?.syncId === data.draft.syncId
                ? { ...session, draft: normalizeComposeDraft({ ...data.draft, composeSurface: session.draft.composeSurface }) }
                : session
            setInlineComposeSession(apply)
            setTabs((previous) => previous.map((tab) => tab.kind === 'compose' ? apply(tab) : tab))
        }
        return () => channel.close()
    }, [accountId])

    const [activeTabId, setActiveTabId] = useState(null)
    const [tabContents, setTabContents] = useState({})

    const [accountMenuOpen, setAccountMenuOpen] = useState(false)
    // Notification center: recent new-mail arrivals surfaced by the poller.
    const [notifications, setNotifications] = useState([])
    const [notifOpen, setNotifOpen] = useState(false)
    const [settingsPageOpen, setSettingsPageOpen] = useState(false)
    const { threadViewEnabled, markAsReadDelaySeconds } = getUIPreferences(accountId)
    const [toolbarStyle, setToolbarStyle] = useState(() => normalizeToolbarStyle(localStorage.getItem('toolbar_style')))
    const [isMailFullscreen, setIsMailFullscreen] = useState(false)
    const [appMenuVisible, setAppMenuVisible] = useState(true)
    const [isSyncing, setIsSyncing] = useState(false)
    const [actionNotices, setActionNotices] = useState([])

    const previewRequestRef = useRef(null)
    const setSelectedMail = useCallback((mail) => {
        if (typeof mail !== 'function') {
            previewRequestRef.current?.abort()
            setLoadingContent(false)
        }
        updateSelectedMail(mail)
    }, [])

    useEffect(() => () => previewRequestRef.current?.abort(), [accountId])

    const accountIdRef = useRef(accountId)
    const selectedFolderRef = useRef(selectedFolder)
    const listModeRef = useRef(listMode)
    const backendReachableRef = useRef(false)
    const mailsRef = useRef(mails)
    const mailLoadRequestIdRef = useRef(0)
    const cacheListRequestIdRef = useRef(0)
    const loadedMailboxRef = useRef(null)
    const searchNetworkOnlineRef = useRef(networkOnline)
    const searchRequestRef = useRef(null)
    const activeSearchRef = useRef(activeSearch)

    useEffect(() => {
        activeSearchRef.current = activeSearch
    }, [activeSearch])

    useEffect(() => {
        accountIdRef.current = accountId
    }, [accountId])

    useEffect(() => {
        selectedFolderRef.current = selectedFolder
    }, [selectedFolder])

    useEffect(() => {
        listModeRef.current = listMode
    }, [listMode])

    useEffect(() => {
        backendReachableRef.current = backendReachable
    }, [backendReachable])

    useEffect(() => {
        mailsRef.current = mails
    }, [mails])

    const accountButtonRef = useRef(null)
    const accountMenuRef = useRef(null)
    const accountWrapperRef = useRef(null)
    const notifWrapperRef = useRef(null)
    const iframeRef = useRef(null)
    const mailIframeLinkCleanupRef = useRef(null)

    const [externalLinkPromptUrl, setExternalLinkPromptUrl] = useState(null)

    const handleExternalLink = useCallback(async (url) => {
        const behavior = await getLinkClickBehavior(url)
        if (behavior === 'open') {
            await openExternalUrl(url)
            return
        }
        if (behavior === 'copy') {
            await copyTextToClipboard(url)
            return
        }
        setExternalLinkPromptUrl(url)
    }, [])

    const closeExternalLinkPrompt = useCallback(() => setExternalLinkPromptUrl(null), [])

    const onExternalLinkPromptSelect = useCallback(async (action, remember, rememberDomain) => {
        const url = externalLinkPromptUrl
        setExternalLinkPromptUrl(null)
        if (!url) return
        if (action === 'open') {
            await openExternalUrl(url)
        } else if (action === 'copy') {
            await copyTextToClipboard(url)
        }
        
        if (action === 'open' || action === 'copy') {
            if (remember) {
              await setLinkClickBehavior(action)
            } else if (rememberDomain) {
              const domain = getUrlDomain(url)
              if (domain) {
                await setDomainLinkBehavior(domain, action)
              }
            }
        }
    }, [externalLinkPromptUrl])
    const autoRefreshInFlightRef = useRef(false)
    // New-mail notification tracking: the INBOX mail ids seen on the previous
    // poll, and whether we've completed the first (baseline) poll yet.
    const knownInboxIdsRef = useRef(null)
    const notifPollInFlightRef = useRef(false)
    // Always points at the latest openMail so the notification-click subscriber
    // (registered once) doesn't call a stale closure.
    const openMailRef = useRef(null)
    const nextMailWindowId = useRef(0)
    const nextTabId = useRef(0)
    const nextNoticeIdRef = useRef(0)
    const pendingNoticeActionsRef = useRef(new Map())
    const lastConnectAttemptAtRef = useRef(0)
    const lastMailboxBeforeSearchRef = useRef(null)
    const canUseRemoteMail = backendReachable && networkOnline && (remoteMailAvailable || connected)
    const totalCount = Array.isArray(mails) ? mails.length : 0
    const perPageNum = Math.max(1, Number.parseInt(perPage, 10) || 50)
    const maxPage = Math.max(1, Math.ceil(totalCount / perPageNum))
    const searchMailboxOptions = useMemo(
        () => dedupeMailboxes(folders).filter((mailbox) => !isMailboxSectionRoot(mailbox)),
        [folders],
    )

    useEffect(() => {
        if (location.state?.openSettings) {
            setSettingsPageOpen(true)
            navigate(location.pathname, { replace: true, state: {} })
        }
    }, [location.pathname, location.state, navigate])

    // Track window size/position changes and save to localStorage
    useEffect(() => {
        // Fullscreen belongs after login, not on the login screen: on first
        // launch we maximize once the dashboard mounts. Capture the flag before
        // marking auth complete, since markAuthenticationComplete() clears it.
        const firstLaunch = shouldUseFullscreen()
        let disposed = false
        let timeoutId = null
        let cleanup = null

        const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

        if (isTauri()) {
            (async () => {
                try {
                    const { getCurrentWindow } = await import('@tauri-apps/api/window')
                    if (disposed) return
                    const win = getCurrentWindow()
                    markAuthenticationComplete()

                    if (firstLaunch) {
                        try { await win.maximize() } catch { /* ignore */ }
                    } else {
                        try { await restoreSavedWindowGeometry(win) } catch { /* keep current geometry */ }
                    }
                    if (disposed) return

                    const saveWindowState = async () => {
                        if (timeoutId) clearTimeout(timeoutId)
                        timeoutId = setTimeout(async () => {
                            try {
                                const size = await win.innerSize()
                                const pos = await win.outerPosition()
                                if (!disposed && size && pos) {
                                    saveWindowPreferences(
                                        size.width,
                                        size.height,
                                        pos.x,
                                        pos.y
                                    )
                                }
                            } catch {
                                // ignore errors saving preferences
                            }
                        }, 500) // debounce by 500ms
                    }
                    
                    // Listen to standard window resize events
                    window.addEventListener('resize', saveWindowState)
                    cleanup = () => window.removeEventListener('resize', saveWindowState)
                } catch {
                    // Tauri API not available
                }
            })()
        }
        
        return () => {
            disposed = true
            if (timeoutId) clearTimeout(timeoutId)
            if (cleanup) cleanup()
        }
    }, [])

    useEffect(() => {
        if (!accountMenuOpen) return
        const onPointerDown = (e) => {
            if (accountWrapperRef.current?.contains(e.target)) return
            setAccountMenuOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('touchstart', onPointerDown, { passive: true })
        return () => {
            document.removeEventListener('mousedown', onPointerDown)
            document.removeEventListener('touchstart', onPointerDown)
        }
    }, [accountMenuOpen])

    useEffect(() => {
        if (!notifOpen) return
        const onPointerDown = (e) => {
            if (notifWrapperRef.current?.contains(e.target)) return
            setNotifOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('touchstart', onPointerDown, { passive: true })
        return () => {
            document.removeEventListener('mousedown', onPointerDown)
            document.removeEventListener('touchstart', onPointerDown)
        }
    }, [notifOpen])

    useEffect(() => {
        if (!accountMenuOpen) return
        const onKey = (e) => {
            if (e.key === 'Escape') setAccountMenuOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [accountMenuOpen])

    /* ─── Global (navigation/search/app) keyboard shortcuts ────────── */
    // Mail- and compose-scoped shortcuts are dispatched inside MailSection; the
    // navigation, search and app-level ones live here where their state exists.
    const globalShortcutActionsRef = useRef({})
    globalShortcutActionsRef.current = {
        search: () => {
            setActiveSection('mail')
            requestAnimationFrame(() => {
                const input = document.querySelector('.db-search input')
                if (input) input.focus()
                else setIsAdvancedSearchOpen(true)
            })
        },
        advanced_search: () => {
            setActiveSection('mail')
            setIsAdvancedSearchOpen(true)
        },
        go_mail: () => setActiveSection('mail'),
        go_calendar: () => setActiveSection('calendar'),
        go_contacts: () => setActiveSection('contacts'),
        go_todo: () => setActiveSection('todo'),
        open_settings: () => navigate('/settings'),
    }

    const [globalShortcutComboMap, setGlobalShortcutComboMap] = useState(() => getActiveComboMap())
    useEffect(() => {
        const reload = () => setGlobalShortcutComboMap(getActiveComboMap())
        window.addEventListener('guvercin-shortcuts-changed', reload)
        return () => window.removeEventListener('guvercin-shortcuts-changed', reload)
    }, [])

    // Cross-feature navigation: let Contacts/Mail hand work to Calendar/Todo by
    // switching the active workspace (the target section then drains its own
    // prefill queue). See utils/crossLinks.js. This has to live here, next to
    // the activeSection state — subscribing from MailSection threw a
    // ReferenceError because setActiveSection is not in that scope.
    useEffect(() => {
        const unsubscribe = subscribeNavigate((section) => {
            if (['mail', 'calendar', 'contacts', 'todo'].includes(section)) {
                setActiveSection(section)
            }
        })
        return unsubscribe
    }, [])

    // Clear the workspace search when moving between sections so a query typed
    // on one page doesn't leak into the next.
    useEffect(() => {
        setSectionSearch('')
        setCompactSearchOpen(false)
    }, [activeSection])

    useEffect(() => {
        const onCommandPaletteKeyDown = (event) => {
            if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
                event.preventDefault()
                setCommandPaletteOpen((open) => !open)
            }
        }
        window.addEventListener('keydown', onCommandPaletteKeyDown)
        return () => window.removeEventListener('keydown', onCommandPaletteKeyDown)
    }, [])

    const resolveFolderTarget = useCallback((kind, fallbackName) => {
        const roleForKind = kind === 'Inbox'
            ? 'inbox'
            : kind === 'Sent'
                ? 'sent'
                : kind === 'Drafts'
                    ? 'drafts'
                    : kind === 'Trash'
                        ? 'trash'
                        : kind === 'Spam'
                            ? 'spam'
                            : null
        if (roleForKind) {
            const byRole = folders.find((folder) => mailboxRoles[folder] === roleForKind)
            if (byRole) return byRole
        }
        const byLabel = folders.find((folder) => folderInfo(folder).label === kind)
        return byLabel || fallbackName
    }, [folders, mailboxRoles])

    const commandPaletteActions = useMemo(() => {
        const goToFolder = (kind, fallbackName) => {
            setSettingsPageOpen(false)
            setActiveSection('mail')
            setSelectedFolder(resolveFolderTarget(kind, fallbackName))
        }

        const isDark = themeMode === 'dark' || (
            themeMode === 'system'
            && typeof document !== 'undefined'
            && document.documentElement?.dataset?.theme === 'dark'
        )

        return [
            {
                id: 'compose',
                label: t('Compose new email'),
                category: t('Mail'),
                keywords: ['new', 'write', 'message', 'email', 'compose'],
                icon: '✎',
                onSelect: () => {
                    setSettingsPageOpen(false)
                    setActiveSection('mail')
                    requestNewCompose()
                },
            },
            {
                id: 'search-mail',
                label: t('Search mail'),
                category: t('Mail'),
                keywords: ['find', 'query', 'filter', 'search'],
                icon: '⌕',
                onSelect: () => {
                    setSettingsPageOpen(false)
                    setActiveSection('mail')
                    requestAnimationFrame(() => {
                        const input = document.querySelector('.db-search input')
                        if (input) input.focus()
                        else setIsAdvancedSearchOpen(true)
                    })
                },
            },
            {
                id: 'folder-inbox',
                label: t('Go to Inbox'),
                category: t('Folders'),
                keywords: ['inbox', 'folder', 'mailbox'],
                icon: '📥',
                onSelect: () => goToFolder('Inbox', 'INBOX'),
            },
            {
                id: 'folder-sent',
                label: t('Go to Sent'),
                category: t('Folders'),
                keywords: ['sent', 'outbox', 'folder', 'mailbox'],
                icon: '📤',
                onSelect: () => goToFolder('Sent', 'Sent'),
            },
            {
                id: 'folder-drafts',
                label: t('Go to Drafts'),
                category: t('Folders'),
                keywords: ['drafts', 'folder', 'mailbox'],
                icon: '📝',
                onSelect: () => goToFolder('Drafts', 'Drafts'),
            },
            {
                id: 'folder-trash',
                label: t('Go to Trash'),
                category: t('Folders'),
                keywords: ['trash', 'deleted', 'bin', 'folder', 'mailbox'],
                icon: '🗑',
                onSelect: () => goToFolder('Trash', 'Trash'),
            },
            {
                id: 'folder-spam',
                label: t('Go to Spam'),
                category: t('Folders'),
                keywords: ['spam', 'junk', 'folder', 'mailbox'],
                icon: '⚠',
                onSelect: () => goToFolder('Spam', 'Spam'),
            },
            {
                id: 'section-mail',
                label: t('Switch to Mail'),
                category: t('Sections'),
                keywords: ['mail', 'email', 'inbox', 'section'],
                icon: '✉',
                onSelect: () => {
                    setSettingsPageOpen(false)
                    setActiveSection('mail')
                },
            },
            {
                id: 'section-contacts',
                label: t('Switch to Contacts'),
                category: t('Sections'),
                keywords: ['contacts', 'people', 'address book', 'section'],
                icon: '👤',
                onSelect: () => {
                    setSettingsPageOpen(false)
                    setActiveSection('contacts')
                },
            },
            {
                id: 'section-calendar',
                label: t('Switch to Calendar'),
                category: t('Sections'),
                keywords: ['calendar', 'events', 'schedule', 'section'],
                icon: '📅',
                onSelect: () => {
                    setSettingsPageOpen(false)
                    setActiveSection('calendar')
                },
            },
            {
                id: 'section-tasks',
                label: t('Switch to Tasks'),
                category: t('Sections'),
                keywords: ['tasks', 'todo', 'to-do', 'section'],
                icon: '☑',
                onSelect: () => {
                    setSettingsPageOpen(false)
                    setActiveSection('todo')
                },
            },
            {
                id: 'section-settings',
                label: t('Open Settings'),
                category: t('Sections'),
                keywords: ['settings', 'preferences', 'options', 'config'],
                icon: '⚙',
                onSelect: () => setSettingsPageOpen(true),
            },
            {
                id: 'toggle-theme',
                label: isDark ? t('Switch to Light theme') : t('Switch to Dark theme'),
                category: t('Appearance'),
                keywords: ['theme', 'dark', 'light', 'mode', 'toggle'],
                icon: isDark ? '☀' : '☾',
                onSelect: () => {
                    const nextMode = isDark ? 'light' : 'dark'
                    void setThemeMode(nextMode).catch((err) => {
                        console.warn('[DashboardPage] Failed to toggle theme mode:', err)
                    })
                    if (themeName === 'light' || themeName === 'dark') {
                        void setThemeName(nextMode).catch((err) => {
                            console.warn('[DashboardPage] Failed to toggle theme name:', err)
                        })
                    }
                },
            },
            {
                id: 'refresh-sync',
                label: t('Refresh / Sync'),
                category: t('Sync'),
                keywords: ['refresh', 'sync', 'reload', 'fetch', 'check mail'],
                icon: '↻',
                onSelect: () => {
                    if (!accountId) return
                    void flushQueue(accountId)
                },
            },
        ]
    }, [
        accountId,
        flushQueue,
        resolveFolderTarget,
        setThemeMode,
        setThemeName,
        t,
        themeMode,
        themeName,
    ])

    useEffect(() => {
        const onKeyDown = (event) => {
            if (event.defaultPrevented || commandPaletteOpen || settingsPageOpen || isAdvancedSearchOpen || externalLinkPromptUrl) return
            const actionId = matchShortcut(event, globalShortcutComboMap)
            if (!actionId) return
            const action = globalShortcutActionsRef.current[actionId]
            if (!action) return
            event.preventDefault()
            action()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [globalShortcutComboMap, commandPaletteOpen, settingsPageOpen, isAdvancedSearchOpen, externalLinkPromptUrl])

    useEffect(() => {
        const syncToolbarStyle = () => {
            setToolbarStyle(normalizeToolbarStyle(localStorage.getItem('toolbar_style')))
        }
        window.addEventListener('guvercin-toolbar-style-changed', syncToolbarStyle)
        return () => window.removeEventListener('guvercin-toolbar-style-changed', syncToolbarStyle)
    }, [])

    const fetchMailboxCounts = useCallback(async () => {
        if (!accountId || !backendReachable) return
        try {
            const res = await apiFetch(`/api/offline/${accountId}/mailbox-counts`, { cache: 'no-store' })
            if (!res.ok) return
            const data = await res.json()
            if (accountIdRef.current !== accountId) return
            if (data.counts && typeof data.counts === 'object') {
                setMailboxCounts(data.counts)
            }
        } catch {
            /* keep previous */
        }
    }, [accountId, backendReachable])

    const mailboxCountDisplayMode = useMemo(() => {
        const m = (accountForm.mailbox_count_display || 'both').toString().toLowerCase()
        return ['unread_only', 'total_only', 'both', 'none'].includes(m) ? m : 'both'
    }, [accountForm.mailbox_count_display])

    useEffect(() => {
        const loadLayout = () => {
            const l = localStorage.getItem('layout')
            if (l) {
                try {
                    setAppLayout(JSON.parse(l))
                } catch (e) {
                    console.debug('[DashboardPage] Failed to parse cached layout:', e)
                }
            }
        }
        loadLayout()
        window.addEventListener('guvercin-layout-changed', loadLayout)
        return () => window.removeEventListener('guvercin-layout-changed', loadLayout)
    }, [])

    useEffect(() => {
        const storedId = localStorage.getItem('current_account_id')
        if (storedId) {
            setAccountId(storedId)
            fetchAccount(storedId)
            refreshStatus(storedId)
        } else {
            navigate('/login')
        }
    }, [navigate, refreshStatus])

    useEffect(() => {
        setMailboxCounts({})
    }, [accountId])

    const fetchAccount = async (id) => {
        try {
            const res = await apiFetch('/api/auth/accounts', { cache: 'no-store' })
            const data = await res.json()
            const accounts = Array.isArray(data?.accounts) ? data.accounts : []
            const acc = accounts.find((a) => a.account_id?.toString() === id.toString())
            if (acc) {
                setAccountForm(acc)
                setEmail(acc.email_address || '')
                const nextToolbarStyle = normalizeToolbarStyle(acc.toolbar_style || acc.toolbarStyle || localStorage.getItem('toolbar_style'))
                setToolbarStyle(nextToolbarStyle)
                localStorage.setItem('toolbar_style', nextToolbarStyle)
                if (acc.layout) {
                    try {
                        const parsed = JSON.parse(acc.layout)
                        setAppLayout(parsed)
                        localStorage.setItem('layout', acc.layout)
                    } catch (e) {
                        console.debug('[DashboardPage] Failed to parse account layout:', e)
                    }
                }
            }
        } catch (err) {
            console.warn('[DashboardPage] Failed to load account layout settings:', err)
        }
    }

    const accountLabel = accountForm.display_name || accountForm.email_address || 'User'
    const accountEmailLabel = accountForm.email_address || ''

    const layoutRegions = useMemo(() => {
        const fallback = {
            top: ['main', 'tabs'],
            bottom: ['tools'],
            left: ['apps', 'mailboxes', 'maillist'],
            right: []
        }
        const source = appLayout || fallback
        const map = {
            main: 'top',
            tabs: 'top',
            tools: 'bottom',
            apps: 'left',
            mailboxes: 'left',
            maillist: 'left'
        }
        const zones = ['top', 'bottom', 'left', 'right']
        zones.forEach((zone) => {
            const items = Array.isArray(source[zone]) ? source[zone] : []
            items.forEach((item) => {
                map[item] = zone
            })
        })
        return map
    }, [appLayout])

    const mainBarRegion = layoutRegions.main || 'top'
    const appsBarRegion = layoutRegions.apps || 'left'
    const isMainBarVertical = mainBarRegion === 'left' || mainBarRegion === 'right'

    const handleAccountButtonClick = () => setAccountMenuOpen(!accountMenuOpen)
    const closeAccountMenu = () => setAccountMenuOpen(false)
    const handleLogout = () => {
        closeAccountMenu()
        clearAccountSession()
        navigate('/account-select', { replace: true })
    }
    const handleExitApp = async () => {
        try {
            const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
            await getCurrentWebviewWindow().close()
        } catch (e) {
            console.error('Failed to exit app:', e)
            window.close()
        }
    }

    const ensureImapConnected = useCallback(async (options = {}) => {
        const { force = false, throttleMs = 15_000 } = options
        if (!backendReachable || !networkOnline || !accountId) return false
        if (connected) return true
        if (connecting) return false
        const now = Date.now()
        if (!force && throttleMs > 0 && now - lastConnectAttemptAtRef.current < throttleMs) {
            return false
        }
        lastConnectAttemptAtRef.current = now
        setConnecting(true)
        try {
            const res = await apiFetch(`/api/mail/${accountId}/connect-stored`, { method: 'POST' })
            if (res.ok) {
                setConnected(true)
                refreshStatus(accountId)
                return true
            }
            return false
        } catch {
            return false
        } finally {
            setConnecting(false)
        }
    }, [accountId, backendReachable, connected, connecting, networkOnline, refreshStatus])

    const foldersLoadedRef = useRef(null)

    const loadFolders = useCallback(async () => {
        if (!accountId) return
        try {
            // First load from local cache (always available, no backendReachable required)
            let localRes = await apiFetch(`/api/offline/${accountId}/local-mailboxes`, { cache: 'no-store' })
            if (localRes.ok) {
                const data = await localRes.json()
                if (accountIdRef.current !== accountId) return
                const normalized = normalizeMailboxResponse(data)
                setFolders(prev => (JSON.stringify(prev) === JSON.stringify(normalized.allMailboxes) ? prev : normalized.allMailboxes))
                setLabels(prev => (JSON.stringify(prev) === JSON.stringify(normalized.labels) ? prev : normalized.labels))
                // The offline cache usually lacks SPECIAL-USE metadata; only
                // overwrite when it actually carries it so we don't lose roles.
                if (Object.keys(normalized.roles).length > 0) setMailboxRoles(normalized.roles)
                if (normalized.noselect.length > 0) setNoselectMailboxes(normalized.noselect)
            }

            // Then try remote if online and backend is reachable
            if (networkOnline && backendReachable) {
                const ok = remoteMailAvailable || (await ensureImapConnected())
                if (ok && accountIdRef.current === accountId) {
                    const remoteRes = await apiFetch(`/api/mail/${accountId}/mailboxes`, { cache: 'no-store' })
                    if (remoteRes.ok) {
                        const data = await remoteRes.json()
                        if (accountIdRef.current !== accountId) return
                        const normalized = normalizeMailboxResponse(data)
                        setFolders(prev => (JSON.stringify(prev) === JSON.stringify(normalized.allMailboxes) ? prev : normalized.allMailboxes))
                        setLabels(prev => (JSON.stringify(prev) === JSON.stringify(normalized.labels) ? prev : normalized.labels))
                        // The live IMAP response is authoritative for roles.
                        setMailboxRoles(prev => (JSON.stringify(prev) === JSON.stringify(normalized.roles) ? prev : normalized.roles))
                        setNoselectMailboxes(prev => (JSON.stringify(prev) === JSON.stringify(normalized.noselect) ? prev : normalized.noselect))
                    }
                }
            }
            void fetchMailboxCounts()
        } catch (err) {
            console.error('Error loading folders:', err)
        }
    }, [accountId, backendReachable, remoteMailAvailable, ensureImapConnected, networkOnline, fetchMailboxCounts])

    const cancelScheduledSend = async (entryId) => {
        if (!await confirmDialog(t('Cancel this scheduled message?'))) return
        try {
            const response = await apiFetch(`/api/offline/${accountId}/outbox/${entryId}/cancel`, { method: 'POST' })
            if (!response.ok) throw new Error(t('Could not cancel the scheduled message.'))
            setOutboxResult((current) => current?.accountId === accountId
                ? { ...current, entries: current.entries.filter((entry) => entry.id !== entryId) }
                : current)
            await refreshStatus(accountId)
        } catch (error) {
            window.alert(error.message)
        }
    }

    const retryOfflineActions = async () => {
        try {
            const response = await apiFetch(`/api/offline/${accountId}/retry-actions`, { method: 'POST' })
            if (!response.ok) throw new Error(t('Could not retry mail actions.'))
            if (accountIdRef.current !== accountId) return
            await flushQueue(accountId)
        } catch (error) {
            window.alert(error.message)
        }
    }

    useEffect(() => {
        const dialog = outboxDialogRef.current
        if (!outboxOpen || !accountId || !dialog) return
        dialog.showModal()
        const controller = new AbortController()
        const refresh = async () => {
            try {
                const response = await apiFetch(`/api/offline/${accountId}/outbox`, {
                    cache: 'no-store',
                    signal: controller.signal,
                })
                if (!response.ok) throw new Error()
                const entries = await response.json()
                if (!controller.signal.aborted) {
                    setOutboxResult({ accountId, entries })
                    setOutboxError(false)
                }
            } catch {
                if (!controller.signal.aborted) setOutboxError(true)
            }
        }
        void refresh()
        const timer = window.setInterval(refresh, 5000)
        return () => {
            controller.abort()
            window.clearInterval(timer)
            dialog.close()
        }
    }, [accountId, outboxOpen])

    const handleReconnectImap = useCallback(async () => {
        if (!accountId || !backendReachable || !networkOnline || connecting) return
        const ok = await ensureImapConnected({ force: true, throttleMs: 0 })
        await refreshStatus(accountId)
        if (ok) {
            loadFolders()
        }
    }, [accountId, backendReachable, connecting, ensureImapConnected, loadFolders, networkOnline, refreshStatus])

    const loadMailsFromCache = useCallback(async (folder) => {
        if (listModeRef.current === 'search') return 0
        if (!accountId) return 0
        const mailbox = (folder || '').toString()
        if (!mailbox || mailboxIdentity(mailbox) !== mailboxIdentity(selectedFolderRef.current)) return 0
        const requestId = ++cacheListRequestIdRef.current
        try {
            const pageSize = 250
            const allMails = []
            const loaded = loadedMailboxRef.current
            const revisionQuery = loaded?.accountId === accountId && loaded.mailbox === mailbox
                ? `&revision=${loaded.revision}`
                : ''
            let revision
            let nextPage = 1

            while (true) {
                const res = await apiFetch(
                    `/api/offline/${accountId}/local-list?mailbox=${encodeURIComponent(mailbox)}&page=${nextPage}&per_page=${pageSize}${nextPage === 1 ? revisionQuery : ''}`,
                    { cache: 'no-store' },
                )
                if (requestId !== cacheListRequestIdRef.current) return 0
                if (res.status === 304) return loaded?.count || 0
                if (!res.ok) return 0

                const data = await res.json()
                if (nextPage === 1) revision = data.revision
                // A concurrent update can shift page boundaries. The next
                // poll retries from page 1 if this snapshot was invalidated.
                else if (revision !== data.revision) return loaded?.count || 0
                const chunk = Array.isArray(data.mails) ? data.mails : []
                const chunkWithMailbox = chunk.map(m => ({ ...m, mailbox }))
                allMails.push(...chunkWithMailbox)
                
                if (chunk.length < pageSize || (Number.isInteger(data.total_count) && allMails.length >= data.total_count)) break
                nextPage++
            }
            
            const currentAccountId = accountIdRef.current
            const currentSelectedFolder = selectedFolderRef.current

            if (
                requestId === cacheListRequestIdRef.current
                && currentAccountId === accountId
                && listModeRef.current !== 'search'
                && currentSelectedFolder
                && mailboxIdentity(currentSelectedFolder) === mailboxIdentity(mailbox)
            ) {
                loadedMailboxRef.current = { accountId, mailbox, revision, count: allMails.length }
                setMails(allMails)
            }

            return allMails.length
        } catch (err) {
            console.error('Error loading mails from cache:', err)
            return 0
        }
    }, [accountId])

    const syncMailsFromRemote = useCallback(async (targetFolder, page = 1, perPageArg, forceAll = false) => {
        const folder = targetFolder || selectedFolder
        const per = perPageArg || perPage
        if (!accountId || !remoteMailAvailable || !folder || listMode === 'search') return false
        try {
            const params = new URLSearchParams({ mailbox: folder, page: String(page), per_page: String(per) })
            if (forceAll) params.set('force_all', 'true')
            const res = await apiFetch(`/api/offline/${accountId}/sync-mailbox?${params.toString()}`, { method: 'POST' })
            return res.ok
        } catch (err) {
            console.error('Error syncing mails from remote:', err)
            return false
        }
    }, [accountId, remoteMailAvailable, listMode, selectedFolder, perPage])

    const loadMails = useCallback(async (options = {}) => {
        const { forceRemote = false, allowCache = true, background = false, skipRemoteSync = false } = options
        // Cache is always available (local SQLite). Only remote operations need backendReachable.
        if (!accountId) return
        if (listModeRef.current === 'search') return

        const currentMails = Array.isArray(mailsRef.current) ? mailsRef.current : []
        const currentMailbox = currentMails?.[0]?.mailbox
        const selectedMailbox = selectedFolder
        const mailboxMismatch = (
            currentMailbox
            && selectedMailbox
            && mailboxIdentity(currentMailbox) !== mailboxIdentity(selectedMailbox)
        )
        const shouldShowLoading = !background && (currentMails.length === 0 || mailboxMismatch)
        const requestId = shouldShowLoading ? (mailLoadRequestIdRef.current + 1) : mailLoadRequestIdRef.current
        if (shouldShowLoading) {
            mailLoadRequestIdRef.current = requestId
            setLoadingMails(true)
        }
        
        try {
            let cachedCount = 0
            if (allowCache) {
                cachedCount = await loadMailsFromCache(selectedFolder)
                if (shouldShowLoading && cachedCount > 0 && mailLoadRequestIdRef.current === requestId) {
                    setLoadingMails(false)
                }
            }

            // Remote preview-sync: fetch ALL IMAP pages and insert previews into local_mail_cache.
            // This is intentionally fired in the background (void) because it can be slow for
            // large mailboxes. The 3 s during-sync poller and the transfer-complete hook refresh
            // the displayed list as pages land in the DB.
            // skipRemoteSync=true is used by auto-refresh and during-sync pollers so they only
            // read from cache without hammering IMAP every 15 s.
            if (!skipRemoteSync && backendReachable && (forceRemote || remoteMailAvailable)) {
                const SYNC_PAGE_SIZE = 250
                void syncMailsFromRemote(selectedFolder, 1, SYNC_PAGE_SIZE).then((ok) => {
                    if (ok) {
                        void loadMailsFromCache(selectedFolder)
                        void fetchMailboxCounts()
                    }
                })
            }
        } finally {
            if (shouldShowLoading && mailLoadRequestIdRef.current === requestId) {
                setLoadingMails(false)
            }
        }
    }, [accountId, backendReachable, remoteMailAvailable, selectedFolder, loadMailsFromCache, syncMailsFromRemote, fetchMailboxCounts])

    useEffect(() => {
        // Load from cache immediately when account is set; remote sync happens inside loadMails
        if (!accountId || listMode === 'search') return
        loadMails({ allowCache: true, forceRemote: false })
    }, [accountId, backendReachable, listMode, selectedFolder, loadMails])

    const prevRemoteMailAvailableRef = useRef(false)
    useEffect(() => {
        const prev = prevRemoteMailAvailableRef.current
        prevRemoteMailAvailableRef.current = remoteMailAvailable
        if (!prev && remoteMailAvailable && activeSection === 'mail' && backendReachable) {
            loadFolders()
        }
    }, [activeSection, backendReachable, remoteMailAvailable, loadFolders])

    useEffect(() => {
        // Load folders from cache immediately; remote fetch happens inside loadFolders
        const currentRefKey = `${accountId}-${activeSection}`
        if (accountId && activeSection === 'mail') {
            if (foldersLoadedRef.current === currentRefKey) return
            foldersLoadedRef.current = currentRefKey
            loadFolders()
        }
    }, [accountId, activeSection, loadFolders])

    // When a background sync transfer completes, immediately reload the mail list from cache
    // so newly downloaded emails appear without waiting for the 15s auto-refresh timer.
    const prevTransferRef = useRef(null)
    useEffect(() => {
        const prev = prevTransferRef.current
        prevTransferRef.current = transfer
        const justFinished = prev && !transfer
        if (justFinished && activeSection === 'mail' && accountId && listMode !== 'search') {
            void loadMailsFromCache(selectedFolder)
            void fetchMailboxCounts()
        }
    }, [transfer, activeSection, accountId, listMode, loadMailsFromCache, selectedFolder, fetchMailboxCounts])

    // Check the mailbox revision while a background sync is downloading.
    useEffect(() => {
        if (!accountId || activeSection !== 'mail' || listMode === 'search') return
        if (!transfer || !selectedFolder) return

        let cancelled = false
        const DURING_SYNC_INTERVAL_MS = 3_000

        const tick = async () => {
            if (cancelled) return
            await loadMailsFromCache(selectedFolder)
        }

        const timer = window.setInterval(tick, DURING_SYNC_INTERVAL_MS)
        return () => {
            cancelled = true
            window.clearInterval(timer)
        }
    }, [transfer, accountId, activeSection, listMode, loadMailsFromCache, selectedFolder])

    useEffect(() => {
        if (!Array.isArray(folders) || folders.length === 0) return
        const hasSelected = folders.some((entry) => {
            if (typeof entry === 'string') return entry === selectedFolder
            if (entry && typeof entry === 'object') return entry.name === selectedFolder
            return false
        })
        if (hasSelected) return

        const first = folders[0]
        const fallback = typeof first === 'string'
            ? first
            : (first && typeof first === 'object' ? first.name : '')
        if (fallback) setSelectedFolder(fallback)
    }, [folders, selectedFolder])

    useEffect(() => {
        if (activeSection !== 'mail' || !backendReachable || listMode === 'search') return
        setCurrentPage(1)
    }, [activeSection, backendReachable, listMode, selectedFolder])

    useEffect(() => {
        if (!accountId || activeSection !== 'mail' || !backendReachable || listMode === 'search') return
        if (!selectedFolder) return

        const MAIL_AUTO_REFRESH_INTERVAL_MS = 15_000
        let cancelled = false

        const tick = async () => {
            if (cancelled) return
            if (autoRefreshInFlightRef.current) return
            autoRefreshInFlightRef.current = true
            try {
                await loadMailsFromCache(selectedFolder)
                if (!cancelled) await fetchMailboxCounts()
            } finally {
                autoRefreshInFlightRef.current = false
            }
        }

        const timer = window.setInterval(tick, MAIL_AUTO_REFRESH_INTERVAL_MS)
        return () => {
            cancelled = true
            window.clearInterval(timer)
        }
    }, [
        accountId,
        activeSection,
        backendReachable,
        fetchMailboxCounts,
        listMode,
        loadMailsFromCache,
        selectedFolder,
    ])

    // Background new-mail notifications. Runs independently of the selected
    // folder so mail arriving in INBOX is announced even when the user is in
    // another section or the window is hidden in the tray. The first poll for
    // each account establishes a silent baseline so pre-existing unread mail
    // doesn't trigger a burst of notifications on launch.
    useEffect(() => {
        if (!accountId) return
        knownInboxIdsRef.current = null

        let cancelled = false
        const NOTIF_POLL_INTERVAL_MS = 20_000

        const tick = async () => {
            if (cancelled || notifPollInFlightRef.current) return
            if (!backendReachableRef.current) return
            notifPollInFlightRef.current = true
            try {
                if (cancelled) return

                const res = await apiFetch(
                    `/api/offline/${accountId}/local-list?mailbox=INBOX&page=1&per_page=50`,
                    { cache: 'no-store' },
                )
                if (!res.ok) return
                const data = await res.json()
                const mails = Array.isArray(data.mails) ? data.mails : []
                if (cancelled) return

                const currentIds = new Set(mails.map((m) => m.id))
                const prevIds = knownInboxIdsRef.current

                if (prevIds === null) {
                    knownInboxIdsRef.current = currentIds
                    return
                }

                const notifPrefs = getNotificationSettings(accountId)
                const fresh = []
                for (const m of mails) {
                    if (m.seen === true) continue
                    if (prevIds.has(m.id)) continue
                    const entry = { ...m, mailbox: 'INBOX', receivedAt: Date.now() }
                    fresh.push(entry)
                    if (shouldNotifyForMail(notifPrefs, entry)) {
                        notifyNewMail(entry, {
                            showPreview: notifPrefs.showPreview,
                            sound: notifPrefs.soundMode !== 'none',
                        })
                    }
                }
                if (fresh.length > 0) {
                    // Newest first; keep a bounded history in the notification center.
                    setNotifications((prev) => [...fresh.reverse(), ...prev].slice(0, 30))
                }
                knownInboxIdsRef.current = currentIds
            } catch (err) {
                console.error('New-mail notification poll failed:', err)
            } finally {
                notifPollInFlightRef.current = false
            }
        }

        void tick()
        const timer = window.setInterval(tick, NOTIF_POLL_INTERVAL_MS)
        return () => {
            cancelled = true
            window.clearInterval(timer)
        }
    }, [accountId, backendReachable])

    // Keep the OS unread badge (macOS dock / Linux launcher) and tray tooltip in
    // sync with the total INBOX unread count across all configured accounts.
    useEffect(() => {
        const badgeMode = getNotificationSettings(accountId).badgeMode
        if (badgeMode === 'off') {
            setUnreadBadge(0)
            return undefined
        }
        const extractCount = (countsMap, field) => {
            const counts = countsMap || {}
            const inboxKey = Object.keys(counts).find((k) => k.toLowerCase() === 'inbox')
            if (inboxKey) return Number(counts[inboxKey]?.[field]) || 0
            let sum = 0
            for (const v of Object.values(counts)) sum += Number(v?.[field]) || 0
            return sum
        }

        const field = badgeMode === 'total' ? 'total' : 'unread'
        const activeCount = extractCount(mailboxCounts, field)
        setUnreadBadge(activeCount)

        if (!backendReachable) return undefined
        let cancelled = false
        ;(async () => {
            try {
                const res = await apiFetch('/api/auth/accounts', { cache: 'no-store' })
                if (!res.ok || cancelled) return
                const data = await res.json()
                const accounts = Array.isArray(data?.accounts) ? data.accounts : []
                const otherAccounts = accounts.filter((acc) => String(acc?.account_id) !== String(accountId))
                if (otherAccounts.length === 0 || cancelled) return

                const results = await Promise.allSettled(
                    otherAccounts.map(async (acc) => {
                        const accMode = getNotificationSettings(acc.account_id).badgeMode
                        if (accMode === 'off') return 0
                        const accField = accMode === 'total' ? 'total' : 'unread'
                        const countRes = await apiFetch(`/api/offline/${acc.account_id}/mailbox-counts`, { cache: 'no-store' })
                        if (!countRes.ok) return 0
                        const countData = await countRes.json()
                        return extractCount(countData?.counts || countData, accField)
                    }),
                )
                if (cancelled) return
                const otherTotal = results.reduce(
                    (sum, result) => sum + (result.status === 'fulfilled' ? result.value : 0),
                    0,
                )
                setUnreadBadge(activeCount + otherTotal)
            } catch (err) {
                console.debug('[DashboardPage] Could not aggregate multi-account unread badge:', err)
            }
        })()

        return () => {
            cancelled = true
        }
    }, [mailboxCounts, accountId, backendReachable])

    const exitSearchMode = useCallback(() => {
        searchRequestRef.current?.abort()
        searchRequestRef.current = null
        listModeRef.current = 'mailbox'
        setLoadingMails(false)
        setListMode('mailbox')
        setActiveSearch(null)
        setSearchText('')
        loadedMailboxRef.current = null
        setMails([])
        setSelectedMail(null)
        setMailContent(null)
        setCurrentPage(1)
        lastMailboxBeforeSearchRef.current = null
    }, [setSelectedMail])

    useEffect(() => {
        exitSearchMode()
        return () => searchRequestRef.current?.abort()
    }, [accountId, exitSearchMode])

    const clearAdvancedSearch = useCallback(() => {
        const backFolder = lastMailboxBeforeSearchRef.current || selectedFolder || 'INBOX'
        exitSearchMode()
        setSelectedFolder(backFolder)
    }, [exitSearchMode, selectedFolder])

    useEffect(() => {
        if (searchNetworkOnlineRef.current === networkOnline) return
        searchNetworkOnlineRef.current = networkOnline
        if (searchRequestRef.current) clearAdvancedSearch()
    }, [clearAdvancedSearch, networkOnline])

    const handleSelectFolder = useCallback((folder) => {
        const nextFolder = (folder || '').toString()
        if (!nextFolder) return
        if (listModeRef.current === 'search') {
            exitSearchMode()
        }
        if (nextFolder !== selectedFolderRef.current) {
            cacheListRequestIdRef.current += 1
            selectedFolderRef.current = nextFolder
            setSelectedMail(null)
            setMailContent(null)
        }
        setSelectedFolder(nextFolder)
    }, [exitSearchMode, setSelectedMail])

    // Tray menu actions (New Mail / Settings) and mail-notification clicks.
    // Handled here in DashboardPage so they work from any section: "New Mail"
    // routes through the compose queue (drained by the mail UI whenever it
    // mounts), "Settings" opens the overlay, and a notification click opens the mail.
    useEffect(() => {
        let active = true
        let unlistenNewMail = () => {}
        let unlistenSettings = () => {}
        let unlistenWorkspace = () => {}
        let unlistenQuickReply = () => {}

        ;(async () => {
            try {
                const { listen } = await import('@tauri-apps/api/event')
                const u1 = await listen('tray://new-mail', () => {
                    setActiveSection('mail')
                    requestNewCompose()
                })
                const u2 = await listen('tray://settings', () => {
                    setSettingsPageOpen(true)
                })
                const u3 = await listen('tray://workspace', ({ payload }) => {
                    if (payload === 'calendar' || payload === 'todo') setActiveSection(payload)
                })
                const u4 = await listen('tray://quick-reply', () => {
                    setActiveSection('mail')
                    setSettingsPageOpen(false)
                    setQuickReplyRequested(true)
                })
                if (active) {
                    unlistenQuickReply = u4
                    unlistenWorkspace = u3
                    unlistenNewMail = u1
                    unlistenSettings = u2
                } else {
                    u1(); u2(); u3(); u4()
                }
            } catch {
                // Not running inside Tauri; tray events are unavailable.
            }
        })()

        const unsubscribeOpen = subscribeNotificationOpen((event) => {
            if (!event) return
            // Back-compat: a bare mail object (no `kind`) is treated as mail.
            const kind = event.kind || 'mail'
            if (kind === 'calendar') { setActiveSection('calendar'); return }
            if (kind === 'todo') { setActiveSection('todo'); return }
            if (kind === 'snooze') { setActiveSection('mail'); return }
            const mail = event.kind ? event.payload : event
            if (!mail) return
            setActiveSection('mail')
            handleSelectFolder(mail.mailbox || 'INBOX')
            openMailRef.current?.({ ...mail, mailbox: mail.mailbox || 'INBOX' })
        })

        return () => {
            active = false
            unlistenNewMail()
            unlistenSettings()
            unlistenWorkspace()
            unlistenQuickReply()
            unsubscribeOpen()
        }
    }, [handleSelectFolder])


    const executeAdvancedSearch = useCallback(async (options = {}) => {
        const { draftOverride, draft = advancedSearchDraft } = options
        if (!accountId || !backendReachable) return

        const criteria = { ...draft, ...draftOverride }
        const payload = buildAdvancedSearchPayload(criteria)

        if (listModeRef.current !== 'search') {
            lastMailboxBeforeSearchRef.current = selectedFolder || 'INBOX'
        }

        searchRequestRef.current?.abort()
        const controller = new AbortController()
        searchRequestRef.current = controller
        const { signal } = controller
        mailLoadRequestIdRef.current += 1
        cacheListRequestIdRef.current += 1
        listModeRef.current = 'search'

        setActiveSection('mail')
        setCurrentPage(1)
        setListMode('search')
        setActiveSearch({ criteria, totalCount: null })
        setIsAdvancedSearchOpen(false)
        setSelectedMail(null)
        setMailContent(null)
        setMails([])
        setLoadingMails(true)

        const startedAt = Date.now()
        let source = 'offline'
        let endpoint = `/api/offline/${accountId}/search-advanced`

        try {
            if (networkOnline) {
                const ok = canUseRemoteMail || (await ensureImapConnected({ force: true }))
                if (ok) {
                    source = 'remote'
                    endpoint = `/api/mail/${accountId}/search-advanced`
                }
            }

            if (signal.aborted) return

            const search = (path) => apiFetch(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                cache: 'no-store',
                signal,
            })
            const needsCachedSearch = /(?:^|\s)text:/i.test(payload.keywords || '')
                || [payload.from, payload.to, payload.cc, payload.subject, payload.keywords]
                    .some((term) => /[iIİıŞşÇçĞğÖöÜü]/.test(term || ''))
            const cachedResults = source === 'remote' && needsCachedSearch
                ? search(`/api/offline/${accountId}/search-advanced`)
                    .then((response) => response.ok ? response.json() : null).catch(() => null)
                : null
            let res = await search(endpoint)
            if (!res.ok && source === 'remote' && !signal.aborted) {
                source = 'offline'
                res = await search(`/api/offline/${accountId}/search-advanced`)
            }

            if (!res.ok) {
                const errBody = await res.json().catch(() => null)
                throw new Error(errBody?.error || errBody?.message || t('Search failed.'))
            }

            const data = await res.json()
            if (signal.aborted) return
            const cached = source === 'remote' && cachedResults ? await cachedResults : null
            if (signal.aborted) return
            const items = Array.isArray(data?.mails) ? data.mails : []
            if (Array.isArray(cached?.mails) && cached.mails.length) {
                const keys = new Set(items.map((mail) => mailKey(mail, selectedFolder)))
                for (const mail of cached.mails) {
                    const key = mailKey(mail, selectedFolder)
                    if (keys.has(key)) continue
                    keys.add(key)
                    items.push(mail)
                }
                source = 'hybrid'
            }
            const normalized = items
                .map((mail) => (
                    mail && typeof mail === 'object'
                        ? { ...mail, mailbox: mail.mailbox || selectedFolder || 'INBOX' }
                        : null
                ))
                .filter(Boolean)

            setMails(normalized)
            setActiveSearch({
                criteria,
                totalCount: source !== 'hybrid' && typeof data?.total_count === 'number' ? data.total_count : normalized.length,
                source,
                startedAt,
            })
        } catch (error) {
            if (signal.aborted) return
            console.error('Advanced search failed:', error)
            setActiveSearch({ criteria, source, startedAt, failed: true })
        } finally {
            if (searchRequestRef.current === controller && !signal.aborted) {
                searchRequestRef.current = null
                setLoadingMails(false)
            }
        }
    }, [
        t,
        accountId,
        advancedSearchDraft,
        backendReachable,
        canUseRemoteMail,
        ensureImapConnected,
        networkOnline,
        selectedFolder,
        setSelectedMail,
    ])



    const searchBySender = (address) => {
        const from = address?.trim()
        if (!from || !backendReachable) return
        const draft = { ...createDefaultAdvancedSearchDraft(), from }
        setAdvancedSearchDraft(draft)
        setSearchText('')
        setActiveTabId(null)
        void executeAdvancedSearch({ draft })
    }

    const prefetchInlineAssets = useCallback(
        async (uid, mailbox, uidValidity) => {
            if (!accountId || !backendReachable || !networkOnline) return null
            try {
                const res = await apiFetch(
                    `/api/offline/${accountId}/local-content/${encodeURIComponent(uid)}/prefetch-inline?${mailQuery(mailbox, uidValidity)}`,
                    { method: 'POST', cache: 'no-store' },
                )
                if (!res.ok) return null
                const data = await res.json().catch(() => null)
                return data?.html_body || null
            } catch {
                return null
            }
        },
        [accountId, backendReachable, networkOnline],
    )

    const openMail = async (mail) => {
        const mailbox = mail.mailbox || selectedFolder || 'INBOX'
        const message = { ...mail, mailbox }
        setIsMailFullscreen(false)
        setSelectedMail(message)
        setMailContent(null)
        setLoadingContent(true)
        const controller = new AbortController()
        previewRequestRef.current = controller
        const { signal } = controller
        try {
            const data = await fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail, signal)
            if (!data || signal.aborted) return
            setMailContent(data)

            void prefetchInlineAssets(mail.id, mailbox, mail.uid_validity).then((html) => {
                if (html && !signal.aborted) {
                    setMailContent((prev) => (prev ? { ...prev, html_body: html } : prev))
                }
            })
        } catch (error) {
            if (!signal.aborted) console.error('Failed to load message:', error)
        } finally {
            if (!signal.aborted) setLoadingContent(false)
        }
    }
    openMailRef.current = openMail

    const queueAction = useCallback(async (actionType, targetUid, payload = {}, targetFolderOverride = null, uidValidity) => {
        if (!accountId || !backendReachable) throw new Error(t('Mail service is unavailable.'))
        const mailbox = targetFolderOverride || selectedFolder || 'INBOX'
        const response = await apiFetch(`/api/offline/${accountId}/actions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action_type: actionType,
                target_uid: targetUid || null,
                target_folder: mailbox,
                uid_validity: uidValidity,
                payload,
            }),
        })
        if (!response.ok) {
            const errorBody = await response.json().catch(() => null)
            throw new Error(errorBody?.error || errorBody?.message || t('Could not queue {{count}} message actions.', { count: 1 }))
        }
        const responseBody = await response.json().catch(() => null)
        refreshStatus(accountId)
        if (networkOnline) {
            flushQueue(accountId)
        }
        return responseBody
    }, [t, accountId, backendReachable, flushQueue, networkOnline, refreshStatus, selectedFolder])

    const dismissActionNotice = useCallback((noticeId) => {
        setActionNotices((prev) => prev.filter((notice) => notice.id !== noticeId))
    }, [])

    const enqueueUndoableAction = useCallback(({ label, apply, undo, commit, variant = 'default', commitLabel = 'Apply now', undoLabel = 'Undo', durationMs = 10_000 }) => {
        nextNoticeIdRef.current += 1
        const id = nextNoticeIdRef.current

        apply()
        setActionNotices((prev) => [...prev, { id, label, durationMs, variant, commitLabel, undoLabel }])

        const timeoutId = window.setTimeout(async () => {
            const pending = pendingNoticeActionsRef.current.get(id)
            if (!pending) return
            pendingNoticeActionsRef.current.delete(id)
            try {
                await pending.commit()
            } finally {
                dismissActionNotice(id)
            }
        }, durationMs)

        pendingNoticeActionsRef.current.set(id, { timeoutId, undo, commit })
    }, [dismissActionNotice])

    const undoActionNotice = useCallback((noticeId) => {
        const pending = pendingNoticeActionsRef.current.get(noticeId)
        if (!pending) return
        window.clearTimeout(pending.timeoutId)
        pendingNoticeActionsRef.current.delete(noticeId)
        pending.undo?.()
        dismissActionNotice(noticeId)
    }, [dismissActionNotice])

    const commitActionNotice = useCallback(async (noticeId) => {
        const pending = pendingNoticeActionsRef.current.get(noticeId)
        if (!pending) return
        window.clearTimeout(pending.timeoutId)
        pendingNoticeActionsRef.current.delete(noticeId)
        try {
            await pending.commit?.()
        } finally {
            dismissActionNotice(noticeId)
        }
    }, [dismissActionNotice])

    const removeMailsOptimistic = (keys, destination) => {
        const affected = new Set(keys.filter((key) => key && (!destination || JSON.parse(key)[0] !== destination)))
        if (affected.size === 0) return
        const sourceFolder = selectedFolder || 'INBOX'
        const sourceMode = listMode
        const sourceSearch = activeSearch
        const inSourceView = () => (
            accountIdRef.current === accountId &&
            selectedFolderRef.current === sourceFolder &&
            listModeRef.current === sourceMode &&
            (sourceMode !== 'search' || activeSearchRef.current === sourceSearch)
        )
        const affectedMails = mails.filter((mail) => affected.has(mailKey(mail, sourceFolder)))
        const restoreRows = (restoreKeys) => {
            if (!inSourceView()) return
            const restoring = new Set(restoreKeys)
            setMails((prev) => {
                const identityWithoutGeneration = (mail) => mailKey({ ...mail, uid_validity: 0 }, sourceFolder)
                const existing = new Set(prev.map(identityWithoutGeneration))
                return [...prev, ...affectedMails.filter((mail) => (
                    restoring.has(mailKey(mail, sourceFolder)) && !existing.has(identityWithoutGeneration(mail))
                ))]
            })
        }
        const count = affected.size
        enqueueUndoableAction({
            label: destination
                ? t('Moved {{count}} messages to {{folder}}', { count, folder: folderInfo(destination, undefined, t).label })
                : t('Deleted {{count}} messages', { count }),
            apply: () => {
                setMails((prev) => prev.filter((mail) => !affected.has(mailKey(mail, sourceFolder))))
                if (selectedMail && affected.has(mailKey(selectedMail, sourceFolder))) {
                    setSelectedMail(null)
                    setMailContent(null)
                }
            },
            undo: () => restoreRows(affected),
            commit: async () => {
                const failed = await queueMailActions([...affected], queueAction, destination ? 'move' : 'delete', destination ? { destination } : {})
                if (failed.length > 0) {
                    restoreRows(failed)
                    window.alert(t('Could not queue {{count}} message actions.', { count: failed.length }))
                }
            },
        })
    }

    const deleteMailsOptimistic = (keys) => removeMailsOptimistic(keys)
    const moveMailsOptimistic = (keys, destination) => {
        if (destination) removeMailsOptimistic(keys, destination)
    }

    const setMailsSeenState = useCallback(async (keys, seen, uidValidity) => {
        const action = (type, uid, payload, mailbox, generation) =>
            queueAction(type, uid, payload, mailbox, uidValidity ?? generation)
        const failed = await queueMailActions(keys, action, seen ? 'mark_read' : 'mark_unread')
        if (accountIdRef.current !== accountId) return
        const successful = new Set(keys.filter((key) => !failed.includes(key)))
        const update = (mail) => successful.has(mailKey(mail, selectedFolder)) ? { ...mail, seen } : mail
        setMails((prev) => prev.map(update))
        setSelectedMail(update)
        setTabs((prev) => prev.map((tab) => tab.kind === 'mail' ? { ...tab, mail: update(tab.mail) } : tab))
        if (seen) {
            setNotifications((prev) => prev.filter((mail) => !successful.has(mailKey(mail))))
            for (const key of successful) {
                const [mailbox, uid] = JSON.parse(key)
                if (mailbox === 'INBOX') dismissNotificationForMail(uid)
            }
        }
        if (failed.length > 0) window.alert(t('Could not queue {{count}} message actions.', { count: failed.length }))
    }, [accountId, queueAction, selectedFolder, setSelectedMail, t])

    const setMailStar = useCallback(async (mail, flagged) => {
        const key = mailKey(mail, selectedFolder)
        const failed = await queueMailActions([key], queueAction, flagged ? 'star' : 'unstar')
        if (accountIdRef.current !== accountId) return
        if (failed.length) {
            window.alert(t('Could not queue {{count}} message actions.', { count: failed.length }))
            return
        }
        const update = (candidate) => mailKey(candidate, selectedFolder) === key
            ? { ...candidate, flagged }
            : candidate
        setMails((previous) => previous.map(update))
        setSelectedMail(update)
        setTabs((previous) => previous.map((tab) => tab.kind === 'mail' ? { ...tab, mail: update(tab.mail) } : tab))
    }, [accountId, queueAction, selectedFolder, setSelectedMail, t])

    const readingTab = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : null
    const readingMail = activeTabId ? readingTab?.mail : selectedMail
    const readingKey = mailKey(readingMail, selectedFolder)
    const readingContent = activeTabId ? tabContents[activeTabId] : mailContent
    const readingIdentity = readingKey && readingContent
        ? JSON.stringify([accountId, activeTabId, readingKey])
        : ''
    const readingSeen = readingMail?.seen === true
    const readingValidity = readingMail?.uid_validity ?? 0
    const readingVisible = activeSection === 'mail' && !settingsPageOpen
        && (Boolean(activeTabId) || !inlineComposeSession)
    const readingVisit = useRef(null)

    useEffect(() => {
        if (!readingIdentity) {
            readingVisit.current = null
            return
        }
        if (readingVisit.current?.identity !== readingIdentity) {
            readingVisit.current = { identity: readingIdentity, handled: false }
        }
        const visit = readingVisit.current
        if (readingSeen) visit.handled = true
        // Older cached messages can be read before a sync verifies their IMAP identity.
        if (visit.handled || !readingVisible || !(readingValidity > 0)) return
        const timer = window.setTimeout(() => {
            visit.handled = true
            void setMailsSeenState([readingKey], true, readingValidity)
        }, markAsReadDelaySeconds * 1000)
        return () => window.clearTimeout(timer)
    }, [markAsReadDelaySeconds, readingIdentity, readingKey, readingSeen, readingValidity, readingVisible, setMailsSeenState])

    const createMailbox = async (name) => {
        const mailboxName = name.trim()
        if (!mailboxName || !accountId || !backendReachable) return false
        if (folders.includes(mailboxName)) return true

        try {
            if (networkOnline) {
                const ok = canUseRemoteMail || (await ensureImapConnected({ force: true }))
                if (ok) {
                    const res = await apiFetch(`/api/mail/${accountId}/mailboxes`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ name: mailboxName }),
                    })
                    if (!res.ok) return false
                }
            }

            setFolders((prev) => (prev.includes(mailboxName) ? prev : [...prev, mailboxName]))
            await loadFolders()
            return true
        } catch {
            return false
        }
    }

    const sendComposedMail = async (composed) => {
        try {
            const ok = await queueComposeSend({
                draft: composed,
                accountEmail: email || accountEmailLabel,
                queueAction,
                confirm: async (normalized, context = {}) => {
                    if (context?.type === 'forward_many') {
                        const forwardCount = Number(context?.count) || 0
                        if (forwardCount <= 1) return true
                        const forwardPreview = (normalized?.forwardTargets || [])
                            .slice(0, 8)
                            .map((target) => `- ${(target?.from || '').trim() || t('Unknown')} :: ${(target?.subject || '').trim() || t('(No Subject)')}`)
                            .join('\n')
                        const forwardSuffix = forwardCount > 8 ? `\n${t('…and {{count}} more', { count: forwardCount - 8 })}` : ''
                        return confirmDialog(`${t('Send {{count}} separate forwards?', { count: forwardCount })}\n\n${forwardPreview}${forwardSuffix}`)
                    }

                    const count = Array.isArray(normalized?.bulkReplyTargets) ? normalized.bulkReplyTargets.length : 0
                    if (count <= 0) return true
                    const preview = normalized.bulkReplyTargets
                        .slice(0, 8)
                        .map((target) => `- ${target.address || t('Unknown')} :: ${target.subject || t('(No Subject)')}`)
                        .join('\n')
                    const suffix = count > 8 ? `\n${t('…and {{count}} more', { count: count - 8 })}` : ''
                    return confirmDialog(`${t('Send {{count}} separate replies?', { count })}\n\n${preview}${suffix}`)
                },
            })
            if (ok) closeLinkedDraftEditors(accountId, composed.syncId)
            return ok
        } catch (error) {
            console.error('Failed to queue send action:', error)
            window.alert(error?.message || t('Failed to send email.'))
            return false
        }
    }

    const saveComposeDraft = useCallback(async (composed) => {
        const payload = buildDraftSavePayload(composed, email || accountEmailLabel)
        const response = await queueAction('save_draft', payload.draft_id, payload, composed.draftMailbox || 'Drafts', composed.draftUidValidity)
        await loadFolders()
        if (mailboxRoles[selectedFolder] === 'drafts' || folderInfo(selectedFolder || '').label === 'Drafts') {
            await loadMailsFromCache(selectedFolder || 'Drafts', 1, perPage)
        }
        return response?.draft_id ? {
            draftId: response.draft_id,
            draftMailbox: response.draft_mailbox,
            draftUidValidity: response.draft_uid_validity,
        } : null
    }, [accountEmailLabel, email, loadFolders, loadMailsFromCache, mailboxRoles, perPage, queueAction, selectedFolder])

    const openUnifiedMessage = async (mail) => {
        try {
            nextMailWindowId.current += 1
            await invoke('open_mail_window', {
                label: `mail-${nextMailWindowId.current}`,
                mailDataJson: JSON.stringify({
                    mail,
                    accountId: mail.accountId,
                    accountEmail: mail.accountEmail,
                    mailbox: mail.mailbox || 'INBOX',
                    preferOffline: true,
                }),
            })
        } catch (error) {
            window.alert(error.message || t('Could not open the message.'))
        }
    }

    const detachMailToWindow = async () => {
        if (!selectedMail) return
        try {
            nextMailWindowId.current += 1
            const mailWindowLabel = `mail-${nextMailWindowId.current}`
            const mailbox = selectedMail?.mailbox || selectedFolder || 'INBOX'
            const mailData = {
                mail: selectedMail,
                mailContent: mailContent,
                accountId: accountId,
                accountEmail: accountEmailLabel || email,
                mailbox: mailbox,
                preferOffline: !canUseRemoteMail,
            }

            await invoke('open_mail_window', {
                label: mailWindowLabel,
                mailDataJson: JSON.stringify(mailData),
            })
            setSelectedMail(null)
            setMailContent(null)
        } catch (e) {
            console.error('Failed to open mail window:', e)
        }
    }

    const detachMailToWindowFromList = async (e, mail) => {
        e.stopPropagation()
        try {

            const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
            const content = await fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail)

            nextMailWindowId.current += 1
            const mailWindowLabel = `mail-${nextMailWindowId.current}`
            const mailData = {
                mail: mail,
                mailContent: content,
                accountId: accountId,
                accountEmail: accountEmailLabel || email,
                mailbox: mailbox,
                preferOffline: !canUseRemoteMail,
            }

            await invoke('open_mail_window', {
                label: mailWindowLabel,
                mailDataJson: JSON.stringify(mailData),
            })

            if (sameMail(selectedMail, mail, selectedFolder)) {
                setSelectedMail(null)
                setMailContent(null)
            }
        } catch (error) {
            console.error('Failed to open mail window from list:', error)
        }
    }

    const toggleMailFullscreen = () => {
        setIsMailFullscreen((prev) => {
            const next = !prev
            if (next) {
                setSelectedMail(null)
            }
            return next
        })
    }

    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented || settingsPageOpen || externalLinkPromptUrl) return
            if (isAdvancedSearchOpen) {
                e.preventDefault()
                setIsAdvancedSearchOpen(false)
            } else if (isMailFullscreen) {
                e.preventDefault()
                setIsMailFullscreen(false)
            }
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [isMailFullscreen, settingsPageOpen, isAdvancedSearchOpen, externalLinkPromptUrl])

    const getShortTime = (dateValue) => {
        if (!dateValue) return ''
        const dt = new Date(dateValue)
        if (Number.isNaN(dt.getTime())) return ''
        const now = new Date()
        const sameDay = dt.getFullYear() === now.getFullYear()
            && dt.getMonth() === now.getMonth()
            && dt.getDate() === now.getDate()
        const hour12 = systemHour12Preference()
        const timeOptions = { hour: '2-digit', minute: '2-digit' }
        if (typeof hour12 === 'boolean') timeOptions.hour12 = hour12
        const timeStr = new Intl.DateTimeFormat(undefined, timeOptions).format(dt)
        if (sameDay) {
            return timeStr
        }
        const dateStr = new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit' }).format(dt)
        return `${dateStr} ${timeStr}`
    }

    const formatTransfer = (p) => {
        if (!p) return null
        const mailbox = p.mailbox ? ` (${p.mailbox})` : ''
        const detail = p.detail ? ` - ${p.detail}` : ''
        if (Number.isFinite(p.total) && Number.isFinite(p.done)) {
            const left = Number.isFinite(p.remaining) ? `, ${p.remaining} left` : ''
            return `${p.direction}: ${p.resource}${mailbox} ${p.done}/${p.total}${left}${detail}`
        }
        if (Number.isFinite(p.done)) {
            return `${p.direction}: ${p.resource}${mailbox} ${p.done}${detail}`
        }
        return `${p.direction}: ${p.resource}${mailbox}${detail}`
    }

    useEffect(() => {
        if (!iframeRef.current || !mailContent?.html_body) return
        const iframe = iframeRef.current
        try {
            const doc = iframe.contentDocument
            doc.open()
            doc.write(sanitizeMailHtml(mailContent.html_body, getMailSanitizeOptions(accountId, t)))
            doc.close()
            resizeIframeToContent(iframe)
            window.setTimeout(() => resizeIframeToContent(iframe), 50)
            window.setTimeout(() => resizeIframeToContent(iframe), 250)
            if (mailIframeLinkCleanupRef.current) mailIframeLinkCleanupRef.current()
            mailIframeLinkCleanupRef.current = installIframeLinkInterceptor(iframe, (href) => {
                handleExternalLink(href)
            })
            const images = Array.from(doc?.images || [])
            images.forEach((img) => {
                if (!img) return
                if (img.complete && img.naturalWidth > 0) return
                img.addEventListener('load', () => resizeIframeToContent(iframe), { once: true })
                img.addEventListener('error', () => resizeIframeToContent(iframe), { once: true })
            })
        } catch {
            // ignore
        }
        return () => {
            if (mailIframeLinkCleanupRef.current) {
                mailIframeLinkCleanupRef.current()
                mailIframeLinkCleanupRef.current = null
            }
        }
    }, [iframeRef, mailContent, handleExternalLink, activeSection, accountId, t])

    useEffect(() => {
        if (mailContent?.html_body) return
        if (mailIframeLinkCleanupRef.current) {
            mailIframeLinkCleanupRef.current()
            mailIframeLinkCleanupRef.current = null
        }
    }, [mailContent])

    // The navbar search follows the active workspace: mail search on the Mail
    // page, otherwise a live filter over the current page's own content.
    // The placeholder stays "Search..." everywhere so the bar looks the same.
    const isMailSection = activeSection === 'mail'

    const mainBarNode = (
            <div className={`db-navbar db-navbar--${mainBarRegion}`}>
                <button
                    className="db-logo-btn"
                    style={{
                        padding: 0,
                        height: '40px',
                        background: 'transparent',
                        minWidth: 0,
                        border: 'none'
                    }}
                >
                    {/* Two variants of the same mark: the yellow-on-transparent
                        one reads well on the dark navbar, while the light theme's
                        navbar is itself yellow, so it needs the gray-bodied
                        variant. CSS picks one per theme. */}
                    <img
                        src="/img/logo/guvercin-notext-nobackground-light.svg"
                        alt="guvercin"
                        className="db-logo-img db-logo-img--light"
                    />
                    <img
                        src="/img/logo/guvercin-notext-nobackground.svg"
                        alt=""
                        aria-hidden="true"
                        className="db-logo-img db-logo-img--dark"
                    />
                </button>
                {!isMailSection ? (
                    // Non-mail workspaces: a live filter over the current page's content.
                    isMainBarVertical ? (
                        <div className="db-section-search">
                            <button
                                ref={compactSearchButton}
                                type="button"
                                className="db-search-compact-btn"
                                onClick={() => setCompactSearchOpen((open) => !open)}
                                title={t('Search')}
                                aria-label={t('Search')}
                                aria-expanded={compactSearchOpen}
                            >
                                <img src="/img/icons/search.svg" alt="" className="svg-icon-inline" />
                            </button>
                            {compactSearchOpen && (
                                <div className="db-search db-section-search__input">
                                    <input type="search" autoFocus aria-label={t('Search')}
                                        placeholder={t('Search')} value={sectionSearch}
                                        onChange={(event) => setSectionSearch(event.target.value)}
                                        onKeyDown={(event) => {
                                            if (event.key !== 'Escape') return
                                            event.preventDefault()
                                            event.stopPropagation()
                                            setCompactSearchOpen(false)
                                            compactSearchButton.current?.focus()
                                        }} />
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="db-search">
                            <input
                                type="search"
                                placeholder={t('Search')}
                                aria-label={t('Search')}
                                value={sectionSearch}
                                onChange={(e) => setSectionSearch(e.target.value)}
                            />
                        </div>
                    )
                ) : isMainBarVertical ? (
                    <button
                        type="button"
                        className="db-search-compact-btn"
                        onClick={() => setIsAdvancedSearchOpen(true)}
                        title={t('Advanced search')}
                        aria-label={t('Advanced search')}
                    >
                        <img src="/img/icons/search.svg" className="svg-icon-inline" />
                    </button>
                ) : (
                    <div className="db-search">
                        <input
                            type="text"
                            placeholder={t('Search...')}
                            value={searchText}
                            onChange={(e) => setSearchText(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key !== 'Enter') return
                                const trimmed = searchText.trim()
                                if (!trimmed) {
                                    setIsAdvancedSearchOpen(true)
                                    return
                                }
                                executeAdvancedSearch({ draft: { ...createDefaultAdvancedSearchDraft(), keywords: trimmed } })
                            }}
                        />
                        <button
                            type="button"
                            className="db-search-filters-btn"
                            onClick={() => setIsAdvancedSearchOpen(true)}
                            title={t('Advanced search')}
                        >
                            <img src="/img/icons/more-choice.svg" className="svg-icon-inline" />
                        </button>
                        <button
                            type="button"
                            className="db-search-btn"
                            onClick={() => {
                                const trimmed = searchText.trim()
                                if (!trimmed) {
                                    setIsAdvancedSearchOpen(true)
                                    return
                                }
                                executeAdvancedSearch({ draft: { ...createDefaultAdvancedSearchDraft(), keywords: trimmed } })
                            }}
                            aria-label={t('Search')}
                            title={t('Search')}
                        >
                            <img src="/img/icons/search.svg" className="svg-icon-inline" />
                        </button>
                    </div>
                )}
                <div className="db-navbar-right">
                    <div className="db-navbar-right__top">
                        <Clock stacked={isMainBarVertical} />
                        <div className={`db-sync-indicator ${syncState === 'syncing' ? 'is-syncing' : ''}`}>
                            <button type="button" className="db-icon-btn db-sync-indicator__btn" aria-label={t('Sync and network status: {{status}}', { status: syncSummary })}>
                                {networkOnline && canUseRemoteMail ? <img src="/img/icons/online.svg" className="svg-icon-inline" /> : (networkOnline ? <img src="/img/icons/online-but-problem.svg" className="svg-icon-inline" /> : <img src="/img/icons/offline.svg" className="svg-icon-inline" />)}
                                <span
                                    className={`db-sync-indicator__dot ${canUseRemoteMail ? 'live' : 'offline'} ${syncState === 'syncing' ? 'syncing' : ''}`}
                                    aria-hidden="true"
                                />
                            </button>
                            <div className="db-sync-popover" role="tooltip">
                                <div className="db-sync-popover__title">{syncSummary}</div>
                                <div className="db-sync-popover__row" role="status" aria-live="polite">{t('Network details')}</div>
                                <div className="db-sync-popover__row">{t('Internet')}: {networkOnline ? t('Online') : t('Offline')}</div>
                                <div className="db-sync-popover__row">{t('Mode')}: {canUseRemoteMail ? t('Live') : t('Offline cache')}</div>
                                <div className="db-sync-popover__row">{t('Sync')}: {t(syncState)}</div>
                                <div className="db-sync-popover__row">{t('Queue')}: {queueDepth}</div>
                                <div className="db-sync-popover__row">{t('Backend')}: {backendReachable ? t('Reachable') : t('Unavailable')}</div>
                                <div className="db-sync-popover__row">IMAP: {imapReachable ? t('Reachable') : t('Unavailable')}</div>
                                <div className="db-sync-popover__row">SMTP: {smtpReachable ? t('Configured') : t('Not configured')}</div>
                                <button
                                    type="button"
                                    className="db-sync-popover__action"
                                    onClick={handleReconnectImap}
                                    disabled={!networkOnline || !backendReachable || connecting}
                                >
                                    {connecting ? t('Reconnecting...') : t('Reconnect')}
                                </button>
                                {lastSyncAt && <div className="db-sync-popover__row">{t('Last sync:')} {lastSyncAt}</div>}
                                {formatTransfer(transfer?.receiving) && <div className="db-sync-popover__row">{formatTransfer(transfer.receiving)}</div>}
                                {formatTransfer(transfer?.sending) && <div className="db-sync-popover__row">{formatTransfer(transfer.sending)}</div>}
                                {stoppedActions > 0 && (
                                    <div className="db-sync-popover__row">{t('Failed mail actions')}: {stoppedActions}</div>
                                )}
                                {retryableFailures > 0 && (
                                    <button
                                        type="button"
                                        className="db-sync-popover__action"
                                        onClick={retryOfflineActions}
                                        disabled={!networkOnline || !backendReachable}
                                    >
                                        {t('Retry mail actions')}
                                    </button>
                                )}
                                <button type="button" className="db-sync-popover__action" onClick={() => {
                                    setOutboxResult(null)
                                    setOutboxError(false)
                                    setOutboxOpen(true)
                                }}>{t('Outbox')}</button>
                                {lastError && <div className="db-sync-popover__error">{t('Error:')} {lastError}</div>}
                            </div>
                        </div>
                        <div className="db-notif-wrapper" ref={notifWrapperRef} style={{ position: 'relative' }}>
                            <button
                                type="button"
                                className="db-icon-btn"
                                title={t('Notifications')}
                                aria-label={t('Notifications')}
                                onClick={() => setNotifOpen((v) => !v)}
                            >
                                <img src="/img/icons/notification.svg" className="svg-icon-inline" />
                                {notifications.length > 0 && (
                                    <span
                                        aria-hidden="true"
                                        style={{
                                            position: 'absolute', top: 2, right: 2,
                                            minWidth: 16, height: 16, padding: '0 4px',
                                            borderRadius: 8, background: '#e5484d', color: '#fff',
                                            fontSize: 10, lineHeight: '16px', textAlign: 'center',
                                            fontWeight: 600, boxSizing: 'border-box',
                                        }}
                                    >
                                        {notifications.length > 99 ? '99+' : notifications.length}
                                    </span>
                                )}
                            </button>
                            {notifOpen && (
                                <div
                                    className="db-notif-popover"
                                    role="menu"
                                    onWheel={(e) => e.stopPropagation()}
                                    style={{
                                        position: 'absolute', top: 'calc(100% + 6px)', right: 0,
                                        width: 320, maxHeight: 420, overflowY: 'auto', zIndex: 1000,
                                        background: 'var(--surface, #fff)', color: 'var(--text, #111)',
                                        border: '1px solid var(--border, rgba(0,0,0,0.12))',
                                        borderRadius: 10, boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
                                        padding: 8,
                                    }}
                                >
                                    <div style={{
                                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                        padding: '4px 8px 8px', borderBottom: '1px solid var(--border, rgba(0,0,0,0.08))',
                                    }}>
                                        <strong style={{ fontSize: 13 }}>{t('Notifications')}</strong>
                                        {notifications.length > 0 && (
                                            <button
                                                type="button"
                                                onClick={() => setNotifications([])}
                                                style={{
                                                    background: 'none', border: 'none', cursor: 'pointer',
                                                    color: 'var(--text-muted, #666)', fontSize: 12,
                                                }}
                                            >
                                                {t('Clear all')}
                                            </button>
                                        )}
                                    </div>
                                    {notifications.length === 0 ? (
                                        <div style={{ padding: '18px 8px', textAlign: 'center', color: 'var(--text-muted, #888)', fontSize: 13 }}>
                                            {t('No new notifications')}
                                        </div>
                                    ) : (
                                        notifications.map((n) => (
                                            <div
                                                key={`${n.mailbox}:${n.id}`}
                                                style={{
                                                    display: 'flex', alignItems: 'center', gap: 4,
                                                    borderRadius: 6,
                                                }}
                                                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover, rgba(0,0,0,0.05))' }}
                                                onMouseLeave={(e) => { e.currentTarget.style.background = 'none' }}
                                            >
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    onClick={() => {
                                                        setNotifOpen(false)
                                                        setNotifications((prev) => prev.filter((x) => x.id !== n.id))
                                                        setActiveSection('mail')
                                                        handleSelectFolder(n.mailbox || 'INBOX')
                                                        openMailRef.current?.({ ...n, mailbox: n.mailbox || 'INBOX' })
                                                    }}
                                                    style={{
                                                        flex: 1, minWidth: 0, textAlign: 'left',
                                                        background: 'none', border: 'none', cursor: 'pointer',
                                                        padding: '8px', borderRadius: 6,
                                                    }}
                                                >
                                                    <div style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                                        {(n.name || n.address || t('New message'))}
                                                    </div>
                                                    <div style={{ fontSize: 12, color: 'var(--text-muted, #666)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                                        {n.subject || t('(no subject)')}
                                                    </div>
                                                </button>
                                                <button
                                                    type="button"
                                                    aria-label={t('Dismiss')}
                                                    title={t('Dismiss')}
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        setNotifications((prev) => prev.filter((x) => x.id !== n.id))
                                                    }}
                                                    style={{
                                                        flex: '0 0 auto', width: 24, height: 24, marginRight: 4,
                                                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                                                        background: 'none', border: 'none', cursor: 'pointer',
                                                        color: 'var(--text-muted, #888)', fontSize: 16, lineHeight: 1,
                                                        borderRadius: 4,
                                                    }}
                                                >
                                                    ×
                                                </button>
                                            </div>
                                        ))
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                    <div className="db-navbar-right__bottom">
                        <div className="db-account-wrapper" ref={accountWrapperRef}>
                            <button className="db-account-btn" ref={accountButtonRef} onClick={handleAccountButtonClick}>
                                <Avatar
                                    email={accountEmailLabel}
                                    name={accountLabel}
                                    accountId={accountId}
                                    size={32}
                                />
                            </button>
                            {accountMenuOpen && (
                                <div
                                    className="account-popover"
                                    ref={accountMenuRef}
                                    onWheel={(e) => e.stopPropagation()}
                                >
                                    <div className="account-popover__header">
                                        <div className="account-popover__avatar-row">
                                            <div className="account-popover__avatar">
                                                <Avatar
                                                    email={accountEmailLabel}
                                                    name={accountLabel}
                                                    accountId={accountId}
                                                    size={64}
                                                />
                                            </div>
                                        </div>
                                        <div className="account-popover__name">{accountLabel}</div>
                                        <div className="account-popover__email">{accountEmailLabel}</div>
                                    </div>
                                    <div className="account-popover__actions">
                                        <button type="button" className="account-popover__action-item" onClick={() => { closeAccountMenu(); setSettingsPageOpen(true); }}>
                                            <img src="/img/icons/settings.svg" className="svg-icon-inline account-popover__action-icon" alt="" />
                                            <span>{t('Settings')}</span>
                                        </button>
                                        <button type="button" className="account-popover__action-item" onClick={handleLogout}>
                                            <img src="/img/icons/logout.svg" className="svg-icon-inline account-popover__action-icon" alt="" />
                                            <span>{t('Logout')}</span>
                                        </button>
                                        <button type="button" className="account-popover__action-item account-popover__action-item--danger" onClick={handleExitApp}>
                                            <img src="/img/icons/close.svg" className="svg-icon-inline account-popover__action-icon" alt="" />
                                            <span>{t('Exit')}</span>
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </div>
    )

    const appsBarNode = (
                <div className={`db-sidebar${appMenuVisible ? '' : ' db-sidebar--hidden'}`}>
                    {[
                        { key: 'mail', icon: <img src="/img/icons/mail.svg" alt={t('Mail')} className="svg-icon-inline" />, label: t('Mail') },
                        { key: 'unified', icon: <img src="/img/icons/all-mails.svg" alt="" className="svg-icon-inline" />, label: t('Unified inbox') },
                        { key: 'calendar', icon: <img src="/img/icons/calendar.svg" alt={t('Calendar')} className="svg-icon-inline" />, label: t('Calendar') },
                        { key: 'contacts', icon: <img src="/img/icons/contacts.svg" alt={t('Contacts')} className="svg-icon-inline" />, label: t('Contacts') },
                        { key: 'todo', icon: <img src="/img/icons/todo.svg" alt={t('Todo')} className="svg-icon-inline" />, label: t('Todo') }
                    ].map((item) => (
                        <button
                            key={item.key}
                            className={`db-sidebar-btn ${activeSection === item.key ? 'active' : ''}`}
                            title={item.label}
                            aria-label={item.label}
                            aria-pressed={activeSection === item.key}
                            onClick={() => setActiveSection(item.key)}
                        >
                            {item.icon}
                        </button>
                    ))}
                </div>
    )

    const dashboardContent = activeSection === 'mail' ? (
                            <MailSection
                                quickReplyRequested={quickReplyRequested}
                                setQuickReplyRequested={setQuickReplyRequested}
                                injectedMainBar={mainBarNode}
                                injectedAppsBar={appsBarNode}
                                appLayout={appLayout}
                                onExternalLink={handleExternalLink}
                                shortcutsBlocked={commandPaletteOpen || settingsPageOpen || isAdvancedSearchOpen || !!externalLinkPromptUrl}
                                accountId={accountId}
                                accountEmail={accountEmailLabel}
                                activeSnoozes={activeSnoozes}
                                addSnooze={addSnooze}
                                endSnooze={endSnooze}
                                backendReachable={backendReachable}
                                keyringBlocked={keyringBlocked}
                                networkOnline={networkOnline}
                                listMode={listMode}
                                threadViewEnabled={threadViewEnabled}
                                activeSearch={activeSearch}
                                onClearSearch={clearAdvancedSearch}
                                onSearchBySender={searchBySender}
                                onSelectFolder={handleSelectFolder}
                                ensureImapConnected={ensureImapConnected}
                                folders={folders}
                                labels={labels}
                                mailboxRoles={mailboxRoles}
                                noselectMailboxes={noselectMailboxes}
                                selectedFolder={selectedFolder}
                                setSelectedFolder={setSelectedFolder}
                                mails={mails}
                                setMails={setMails}
                                selectedMail={selectedMail}
                                setSelectedMail={setSelectedMail}
	                                mailContent={mailContent}
	                                setMailContent={setMailContent}
	                                loadingMails={loadingMails}
	                                loadingContent={loadingContent}
	                                setLoadingContent={setLoadingContent}
	                                connecting={connecting}
	                                loadMails={loadMails}
	                                loadMailsFromCache={loadMailsFromCache}
	                                syncMailsFromRemote={syncMailsFromRemote}
                                prefetchInlineAssets={prefetchInlineAssets}
                                isSyncing={isSyncing}
                                setIsSyncing={setIsSyncing}
                                openMail={openMail}
                                detachMailToWindow={detachMailToWindow}
                                detachMailToWindowFromList={detachMailToWindowFromList}
                                iframeRef={iframeRef}
                                getShortTime={getShortTime}
                                currentPage={currentPage}
                                setCurrentPage={setCurrentPage}
                                maxPage={maxPage}
                                perPage={perPage}
                                setPerPage={setPerPage}
                                isMailFullscreen={isMailFullscreen}
                                toggleMailFullscreen={toggleMailFullscreen}
                                deleteMailsOptimistic={deleteMailsOptimistic}
                                moveMailsOptimistic={moveMailsOptimistic}
                                setMailsSeenState={setMailsSeenState}
                                setMailStar={setMailStar}
                                markAsReadDelaySeconds={markAsReadDelaySeconds}
                                queueAction={queueAction}
                                createMailbox={createMailbox}
                                canUseRemoteMail={canUseRemoteMail}
                                remoteMailAvailable={remoteMailAvailable}
                                inlineComposeSession={inlineComposeSession}
                                setInlineComposeSession={setInlineComposeSession}
                                sendComposedMail={sendComposedMail}
                                saveComposeDraft={saveComposeDraft}
                                enqueueUndoableAction={enqueueUndoableAction}
                                tabs={tabs}
                                setTabs={setTabs}
                                activeTabId={activeTabId}
                                setActiveTabId={setActiveTabId}
                                tabContents={tabContents}
                                setTabContents={setTabContents}
                                nextTabId={nextTabId}
                                accountForm={accountForm}
                                mailboxCounts={mailboxCounts}
                                mailboxCountDisplayMode={mailboxCountDisplayMode}
                                appMenuVisible={appMenuVisible}
                                setAppMenuVisible={setAppMenuVisible}
                                toolbarStyle={toolbarStyle}
                            />
    ) : (
        <LayoutFrame region={mainBarRegion} bar={mainBarNode}>
            <LayoutFrame region={appsBarRegion} bar={appsBarNode}>
                <div className={`db-main-container${(activeSection === 'contacts' || activeSection === 'calendar' || activeSection === 'todo') ? ' db-main-container--flush' : ''}`}>
                    <div className="db-content-area">
                        <div className="db-section-area">
                            <Suspense fallback={null}>
                                {activeSection === 'unified' && <UnifiedInbox onOpen={openUnifiedMessage}
                                    online={networkOnline && backendReachable} searchQuery={sectionSearch} />}
                                {activeSection === 'calendar' && <CalendarSection accountId={accountId} toolbarStyle={toolbarStyle} searchQuery={sectionSearch} />}
                                {activeSection === 'contacts' && <ContactsSection accountId={accountId} toolbarStyle={toolbarStyle} searchQuery={sectionSearch} />}
                                {activeSection === 'todo' && <TodoSection accountId={accountId} toolbarStyle={toolbarStyle} searchQuery={sectionSearch} />}
                            </Suspense>
                        </div>
                    </div>
                </div>
            </LayoutFrame>
        </LayoutFrame>
    )

    return (
        <div className="dashboard-page">
            <ExternalLinkPrompt
                open={!!externalLinkPromptUrl}
                url={externalLinkPromptUrl || ''}
                onCancel={closeExternalLinkPrompt}
                onSelect={onExternalLinkPromptSelect}
            />
            {keyringHelp && (
                <div className="db-keyring-alert" role="alert">{keyringHelp}</div>
            )}
            {dashboardContent}
            {outboxOpen && (
                <dialog ref={outboxDialogRef} className="db-compose-exit-panel" aria-label={t('Outbox')}
                    onCancel={(event) => { event.preventDefault(); setOutboxOpen(false) }}>
                    <div className="db-compose-exit-panel__header">
                        <div className="db-compose-exit-panel__title">{t('Outbox')}</div>
                    </div>
                    <div className="db-compose-exit-panel__body">
                        {outboxError && <p role="alert">{t('Could not load the outbox.')}</p>}
                        {!outboxError && !outboxEntries && <p role="status">{t('Loading…')}</p>}
                        {!outboxError && outboxEntries?.length === 0 && <p>{t('The outbox is empty.')}</p>}
                        {!!outboxEntries?.length && (
                            <ul style={{ maxHeight: '50vh', overflow: 'auto' }}>
                                {outboxEntries.map((entry) => (
                                    <li key={entry.id}>
                                        <strong>{entry.subject || t('(no subject)')}</strong>
                                        {entry.recipients && <div>{entry.recipients}</div>}
                                        <div>{t(entry.status)} · {t('Attempts')}: {entry.attempt_count}</div>
                                        {entry.scheduled_at && <div>{t('Scheduled time')}: {new Date(entry.scheduled_at).toLocaleString()}</div>}
                                        {entry.next_retry_at && (!entry.scheduled_at || entry.last_error) &&
                                            <div>{t('Next retry')}: {entry.next_retry_at} UTC</div>}
                                        {entry.can_cancel && <button type="button" className="db-advanced-search-btn"
                                            onClick={() => cancelScheduledSend(entry.id)}>{t('Cancel scheduled send')}</button>}
                                        {entry.last_error && <div>{entry.last_error}</div>}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                    <div className="db-compose-exit-panel__actions">
                        {outboxEntries?.some((entry) => entry.retryable) && (
                            <button type="button" className="db-advanced-search-btn" onClick={retryOfflineActions}
                                disabled={!networkOnline || !backendReachable}>{t('Retry mail actions')}</button>
                        )}
                        <button type="button" className="db-advanced-search-btn" onClick={() => setOutboxOpen(false)}>
                            {t('Close')}
                        </button>
                    </div>
                </dialog>
            )}
            {actionNotices.length > 0 && (
                <div className="db-action-notices" aria-live="polite">
                    {actionNotices.map((notice) => (
                        <div key={notice.id} className={`db-action-notice ${notice.variant === 'warning' ? 'db-action-notice--warning' : ''}`}>
                            <div className="db-action-notice__body">
                                <span className="db-action-notice__text">{notice.label}</span>
                                <div className="db-action-notice__actions">
                                    <button
                                        type="button"
                                        className="db-action-notice__icon-btn db-action-notice__icon-btn--confirm"
                                        onClick={() => commitActionNotice(notice.id)}
                                        aria-label={notice.commitLabel || t('Apply now')}
                                        title={notice.commitLabel || t('Apply now')}
                                    >
                                        ✓
                                    </button>
                                    <button
                                        type="button"
                                        className="db-action-notice__icon-btn db-action-notice__icon-btn--cancel"
                                        onClick={() => undoActionNotice(notice.id)}
                                        aria-label={notice.undoLabel || t('Cancel')}
                                        title={notice.undoLabel || t('Cancel')}
                                    >
                                        <img src="/img/icons/close.svg" className="svg-icon-inline" />
                                    </button>
                                </div>
                            </div>
                            <div className="db-action-notice__progress">
                                <span className="db-action-notice__progress-bar" style={{ animationDuration: `${notice.durationMs}ms` }} />
                            </div>
                        </div>
                    ))}
                </div>
            )}
            {isAdvancedSearchOpen && (
                <div className="db-advanced-search-modal" onMouseDown={() => setIsAdvancedSearchOpen(false)}>
                    <div
                        className="db-advanced-search-panel"
                        onMouseDown={(e) => e.stopPropagation()}
                        role="dialog"
                        aria-modal="true"
                        aria-label={t('Advanced search')}
                    >
                        <div className="db-advanced-search-panel__header">
                            <div className="db-advanced-search-panel__title">{t('Advanced search')}</div>
                            <button
                                type="button"
                                className="db-advanced-search-panel__close"
                                onClick={() => setIsAdvancedSearchOpen(false)}
                                aria-label={t('Close')}
                                title={t('Close')}
                            >
                                <img src="/img/icons/close.svg" className="svg-icon-inline" />
                            </button>
                        </div>

                        <div className="db-advanced-search-topbar">
                            <div className="db-search db-search--advanced">
                                <input
                                    type="text"
                                    placeholder={t('Search...')}
                                    value={searchText}
                                    onChange={(e) => setSearchText(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key !== 'Enter') return
                                        const trimmed = searchText.trim()
                                        if (!trimmed) return
                                        executeAdvancedSearch({ draftOverride: { keywords: trimmed } })
                                    }}
                                />
                                <button
                                    type="button"
                                    className="db-search-filters-btn"
                                    onClick={() => setIsAdvancedSearchOpen(true)}
                                    title={t('Advanced search')}
                                >
                                    <img src="/img/icons/more-choice.svg" className="svg-icon-inline" />
                                </button>
                                <button
                                    type="button"
                                    className="db-search-btn"
                                    onClick={() => {
                                        const trimmed = searchText.trim()
                                        if (!trimmed) return
                                        executeAdvancedSearch({ draftOverride: { keywords: trimmed } })
                                    }}
                                    aria-label={t('Search')}
                                    title={t('Search')}
                                >
                                    <img src="/img/icons/search.svg" className="svg-icon-inline" />
                                </button>
                            </div>
                        </div>

                        <div className="db-advanced-search-form">
                            <div className="db-advanced-search-grid">
                                <div className="db-advanced-search-label">{t('Search in')}</div>
                                <div className="db-advanced-search-mailboxes">
                                    <label className="db-advanced-search-mailbox-item">
                                        <input
                                            type="checkbox"
                                            checked={advancedSearchDraft.mailboxes.length === 0}
                                            onChange={(e) => {
                                                const checked = e.target.checked
                                                setAdvancedSearchDraft((prev) => (
                                                    checked
                                                        ? { ...prev, scope: 'all', mailboxes: [] }
                                                        : {
                                                            ...prev,
                                                            scope: 'mailboxes',
                                                            mailboxes: dedupeMailboxes([selectedFolder || 'INBOX']),
                                                        }
                                                ))
                                            }}
                                        />
                                        <span>{t('All folders')}</span>
                                    </label>
                                    <div className="db-advanced-search-mailbox-list">
                                        {searchMailboxOptions.length === 0 ? (
                                            <div className="db-advanced-search-mailbox-empty">{t('No results found.')}</div>
                                        ) : (
                                            searchMailboxOptions.map((mailbox) => {
                                                const checked = advancedSearchDraft.mailboxes
                                                    .some((entry) => mailboxIdentity(entry) === mailboxIdentity(mailbox))
                                                const label = folderInfo(mailbox, undefined, t).label
                                                return (
                                                    <label key={mailbox} className="db-advanced-search-mailbox-item">
                                                        <input
                                                            type="checkbox"
                                                            checked={advancedSearchDraft.scope === 'mailboxes' && checked}
                                                            onChange={(e) => {
                                                                const nextChecked = e.target.checked
                                                                setAdvancedSearchDraft((prev) => {
                                                                    const current = dedupeMailboxes(prev.mailboxes)
                                                                    const exists = current.some((entry) => mailboxIdentity(entry) === mailboxIdentity(mailbox))
                                                                    const next = nextChecked
                                                                        ? (exists ? current : [...current, mailbox])
                                                                        : current.filter((entry) => mailboxIdentity(entry) !== mailboxIdentity(mailbox))
                                                                    const nextMailboxes = dedupeMailboxes(next)
                                                                    const nextScope = nextMailboxes.length > 0 ? 'mailboxes' : 'all'
                                                                    return { ...prev, scope: nextScope, mailboxes: nextMailboxes }
                                                                })
                                                            }}
                                                        />
                                                        <span title={mailbox}>{label}</span>
                                                    </label>
                                                )
                                            })
                                        )}
                                    </div>
                                </div>

                                <div className="db-advanced-search-label">{t('From')}</div>
                                <input
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.from}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, from: e.target.value }))}
                                />

                                <div className="db-advanced-search-label">{t('To')}</div>
                                <input
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.to}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, to: e.target.value }))}
                                />

                                <div className="db-advanced-search-label">{t('Cc')}</div>
                                <input
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.cc}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, cc: e.target.value }))}
                                />

                                <div className="db-advanced-search-label">{t('Subject')}</div>
                                <input
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.subject}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, subject: e.target.value }))}
                                />

                                <div className="db-advanced-search-label">{t('Keywords')}</div>
                                <input
                                    className="db-advanced-search-input"
                                    type="text"
                                    aria-label={t('Keywords')}
                                    placeholder='from:alice AND text:"weekly report"'
                                    value={advancedSearchDraft.keywords}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, keywords: e.target.value }))}
                                />

                                <div className="db-advanced-search-label">{t('Date')}</div>
                                <div className="db-advanced-search-date-row">
                                    <div className="db-advanced-search-date-field">
                                        <span className="db-advanced-search-date-caption">{t('Start')}</span>
                                        <input
                                            className="db-advanced-search-input"
                                            type="date"
                                            value={advancedSearchDraft.dateStart}
                                            onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, dateStart: e.target.value }))}
                                        />
                                    </div>
                                    <div className="db-advanced-search-date-field">
                                        <span className="db-advanced-search-date-caption">{t('End')}</span>
                                        <input
                                            className="db-advanced-search-input"
                                            type="date"
                                            value={advancedSearchDraft.dateEnd}
                                            onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, dateEnd: e.target.value }))}
                                        />
                                    </div>
                                </div>

                                <div className="db-advanced-search-label">{t('Read status')}</div>
                                <select
                                    className="db-advanced-search-select"
                                    value={advancedSearchDraft.readStatus}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, readStatus: e.target.value }))}
                                >
                                    <option value="all">{t('All')}</option>
                                    <option value="read">{t('Read')}</option>
                                    <option value="unread">{t('Unread')}</option>
                                </select>

                                <div className="db-advanced-search-label">{t('Has attachments')}</div>
                                <label className="db-advanced-search-checkbox">
                                    <input
                                        type="checkbox"
                                        checked={advancedSearchDraft.hasAttachments}
                                        onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, hasAttachments: e.target.checked }))}
                                    />
                                    <span>{t('Has attachments')}</span>
                                </label>
                            </div>

                            <div className="db-advanced-search-actions">
                                <button
                                    type="button"
                                    className="db-advanced-search-btn"
                                    onClick={() => executeAdvancedSearch()}
                                >
                                    {t('Search')}
                                </button>
                                <button
                                    type="button"
                                    className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                    onClick={() => setAdvancedSearchDraft(createDefaultAdvancedSearchDraft())}
                                >
                                    {t('Clear filters')}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
            {settingsPageOpen && (
                <Suspense fallback={null}>
                    <SettingsPage
                        onClose={() => setSettingsPageOpen(false)}
                        accountId={accountId}
                        onRefreshAccount={() => fetchAccount(accountId)}
                    />
                </Suspense>
            )}
            <CommandPalette
                isOpen={commandPaletteOpen}
                onClose={() => setCommandPaletteOpen(false)}
                actions={commandPaletteActions}
            />
        </div>
    )
}

function MailSection({
    quickReplyRequested, setQuickReplyRequested,
    injectedMainBar,
    injectedAppsBar,
    appLayout,
    onExternalLink,
    accountId,
    accountEmail,
    activeSnoozes,
    addSnooze,
    endSnooze,
    backendReachable,
    keyringBlocked,
    networkOnline,
    listMode,
    activeSearch,
    threadViewEnabled,
    onClearSearch,
    onSearchBySender,
    onSelectFolder,
	    ensureImapConnected,
	    folders, labels, mailboxRoles = {}, noselectMailboxes = [], selectedFolder, setSelectedFolder, mails, setMails,
    selectedMail, setSelectedMail, mailContent, setMailContent, loadingMails, loadingContent, setLoadingContent,
	    connecting, loadMailsFromCache, syncMailsFromRemote, prefetchInlineAssets, isSyncing, setIsSyncing,
	    openMail, detachMailToWindow, detachMailToWindowFromList, iframeRef, getShortTime,
    currentPage, setCurrentPage, maxPage: _maxPage, perPage, setPerPage,
    isMailFullscreen, toggleMailFullscreen,
    deleteMailsOptimistic, moveMailsOptimistic, setMailsSeenState, setMailStar, queueAction, createMailbox,
    canUseRemoteMail, remoteMailAvailable, inlineComposeSession, setInlineComposeSession, sendComposedMail, saveComposeDraft, enqueueUndoableAction,
    tabs, setTabs, activeTabId, setActiveTabId, tabContents, setTabContents, nextTabId,
    accountForm,
    mailboxCounts,
    mailboxCountDisplayMode,
    appMenuVisible,
    setAppMenuVisible,
    toolbarStyle,
    shortcutsBlocked,
    markAsReadDelaySeconds,
}) {
    const { t } = useTranslation()
    const readingSettings = useMailReadingSettings()
    const hasFolderAccess = folders.length > 0
    const hasMailSource = canUseRemoteMail || hasFolderAccess
    const safeToolbarStyle = normalizeToolbarStyle(toolbarStyle)
    const itemCreationInFlight = useRef(false)
    const [creatingMailItem, setCreatingMailItem] = useState(false)
    const [mailItemNotice, setMailItemNotice] = useState(null)

    useEffect(() => {
        if (!mailItemNotice || mailItemNotice.error) return
        const timer = window.setTimeout(() => setMailItemNotice(null), 6000)
        return () => window.clearTimeout(timer)
    }, [mailItemNotice])

    const [isManualRefreshing, setIsManualRefreshing] = useState(false)
    const [activeRibbonTab, setActiveRibbonTab] = useState('home')
    // Auto-focus the "Format" ribbon tab while composing inline; fall back to
    // "Home" once composing ends so the Format-only submenu never lingers empty.
    const inlineComposeActive = !activeTabId && !!inlineComposeSession
    useEffect(() => {
        if (inlineComposeActive) {
            setActiveRibbonTab('format')
        } else {
            setActiveRibbonTab((prev) => (prev === 'format' ? 'home' : prev))
        }
    }, [inlineComposeActive])
    const [expandedFolders, setExpandedFolders] = useState(['INBOX'])
    const [folderWidth, setFolderWidth] = useState(240)
    const [listWidth, setListWidth] = useState(360)
    const [minListWidth, setMinListWidth] = useState(360)
	    const [expandedThreadIds, setExpandedThreadIds] = useState(() => new Set())
	    const [activeThreadReaderId, setActiveThreadReaderId] = useState(null)
	    const [threadReaderOpenIds, setThreadReaderOpenIds] = useState(() => new Set())
	    const [threadReaderLoadingIds, setThreadReaderLoadingIds] = useState(() => new Set())
	    const [threadReaderContentById, setThreadReaderContentById] = useState(() => ({}))
	    // Guard against rare builds/runtime states where this identifier is missing/undefined.
	    // `typeof` is safe even for undeclared identifiers (avoids ReferenceError in WebKit).
	    const threadReaderContentByIdSafe = (
	        typeof threadReaderContentById === 'undefined' || !threadReaderContentById
	    ) ? EMPTY_OBJECT : threadReaderContentById
	    const [foldersHidden, setFoldersHidden] = useState(false)
	    const [mailsHidden, setMailsHidden] = useState(false)
	    const [layoutMode, setLayoutMode] = useState('full') // 'full' | 'medium' | 'narrow'
	    const [overlayPanel, setOverlayPanel] = useState(null) // null | 'folders' | 'mails'
    // track if user manually closed each panel (so auto-expand doesn't override)
    const userClosedFolders = useRef(false)
    const userClosedMails = useRef(false)
    const [selectMode, setSelectMode] = useState(false)
    const [selectedMailIds, setSelectedMailIds] = useState(() => new Set())
    const [lastSelectedMailId, setLastSelectedMailId] = useState(null)
    const [isSelectionMenuOpen, setIsSelectionMenuOpen] = useState(false)
    const [isFilterMenuOpen, setIsFilterMenuOpen] = useState(false)
    const [isSortMenuOpen, setIsSortMenuOpen] = useState(false)
    const [isMoveMenuOpen, setIsMoveMenuOpen] = useState(false)
    const [isLabelMenuOpen, setIsLabelMenuOpen] = useState(false)
    const [isDownloadAsMenuOpen, setIsDownloadAsMenuOpen] = useState(false)
    const [activeFilter, setActiveFilter] = useState('all')
    const [sortBy, setSortBy] = useState('date')
    const [sortDirection, setSortDirection] = useState('desc')
    const [isPerPageOpen, setIsPerPageOpen] = useState(false)
    const [attachmentsExpanded, setAttachmentsExpanded] = useState(true)
    const [fileActionLoading, setFileActionLoading] = useState('')
    const [importPreview, setImportPreview] = useState(null) // { mail, content, kind, fileName }
    const [importLoading, setImportLoading] = useState(false)
    const [importError, setImportError] = useState('')
    const [layoutCols, setLayoutCols] = useState(1)
    const [movePopoverStyle, setMovePopoverStyle] = useState(null)
    const [labelPopoverStyle, setLabelPopoverStyle] = useState(null)
    const [downloadAsPopoverStyle, setDownloadAsPopoverStyle] = useState(null)
    const [headersPanel, setHeadersPanel] = useState({
        open: false,
        key: '',
        text: '',
        loading: false,
        error: '',
        copied: false,
        mail: null,
        content: null,
    })
    const [mailItemMenu, setMailItemMenu] = useState(null)
    const [folderContextMenu, setFolderContextMenu] = useState(null)
    const folderContextMenuRef = useRef(null)
    const [mailItemMoveMenuStyle, setMailItemMoveMenuStyle] = useState(null)
    const [mailItemLabelMenuStyle, setMailItemLabelMenuStyle] = useState(null)
    const [dragOverTarget, setDragOverTarget] = useState(null)
    const [composeExitPrompt, setComposeExitPrompt] = useState(null)
    const [composeActionBusy, setComposeActionBusy] = useState(false)
    const [blockSenderModal, setBlockSenderModal] = useState(null)
    const [blockSenderApplyExisting, setBlockSenderApplyExisting] = useState(false)
    const [blockSenderSelectedFolder, setBlockSenderSelectedFolder] = useState('')
    const displayCols = isMailFullscreen ? layoutCols : 1
    const perPageValue = Math.max(1, Number.parseInt(perPage, 10) || 50)

    useEffect(() => {
        if (!accountId) return
        setExpandedThreadIds(new Set())
        setActiveThreadReaderId(null)
    }, [accountId])

    const resolveLayoutData = (layout) => {
        const fallback = {
            top: ['main', 'tabs'],
            bottom: ['tools'],
            left: ['apps', 'mailboxes', 'maillist'],
            right: []
        }
        const source = layout && typeof layout === 'object' ? layout : fallback
        const pick = (key) => (Array.isArray(source[key]) ? source[key].filter(Boolean) : [])
        return {
            top: pick('top'),
            bottom: pick('bottom'),
            left: pick('left'),
            right: pick('right'),
        }
    }

    const stripLayout = (layoutData, removeKeys) => {
        const remove = new Set(removeKeys)
        const strip = (items) => items.filter((item) => !remove.has(item))
        return {
            top: strip(layoutData.top || []),
            bottom: strip(layoutData.bottom || []),
            left: strip(layoutData.left || []),
            right: strip(layoutData.right || []),
        }
    }

    const layoutData = useMemo(() => resolveLayoutData(appLayout), [appLayout])
    const layoutRegions = useMemo(() => {
        const source = layoutData
        const map = {
            main: 'top',
            tabs: 'top',
            tools: 'bottom',
            apps: 'left',
            mailboxes: 'left',
            maillist: 'left'
        }
        const zones = ['top', 'bottom', 'left', 'right']
        zones.forEach((zone) => {
            const items = Array.isArray(source[zone]) ? source[zone] : []
            items.forEach((item) => {
                map[item] = zone
            })
        })
        return map
    }, [layoutData])

    const mainBarRegion = layoutRegions.main || 'top'
    const appsBarRegion = layoutRegions.apps || 'left'
    const innerLayoutData = useMemo(() => stripLayout(layoutData, ['main', 'apps']), [layoutData])
    const appMenuLeftPad = appMenuVisible && appsBarRegion === 'left' ? 48 : 0
    const isMailboxesRight = layoutRegions.mailboxes === 'right'
    const isMaillistRight = layoutRegions.maillist === 'right'

    const [snoozeDraft, setSnoozeDraft] = useState(null)
    const snoozeDialog = useRef(null)
    useEffect(() => {
        const dialog = snoozeDialog.current
        if (!dialog || !snoozeDraft) return
        if (!dialog.open) dialog.showModal()
    }, [snoozeDraft])
    const saveSnooze = async (event) => {
        event.preventDefault()
        if (snoozeDraft.accountId !== accountId) {
            setSnoozeDraft(null)
            return
        }
        const until = new Date(snoozeDraft.date).getTime()
        if (!(until > Date.now())) {
            window.alert(t('Choose a future snooze time.'))
            return
        }
        if (!await addSnooze({ key: snoozeDraft.key, subject: snoozeDraft.subject, until })) return
        if (mailKey(selectedMail, selectedFolder) === snoozeDraft.key) {
            setSelectedMail(null)
            setMailContent(null)
        }
        setSnoozeDraft(null)
    }

    const spamStorageKey = `spam_feedback_${accountId}`
    const [spamFeedback, setSpamFeedback] = useState(null)
    const spamExamples = useMemo(() => {
        if (spamFeedback?.key === spamStorageKey) return spamFeedback.examples
        try {
            const values = JSON.parse(localStorage.getItem(spamStorageKey) || '[]')
            return Array.isArray(values) ? values.filter((value) => value && typeof value.key === 'string') : []
        } catch {
            return []
        }
    }, [spamFeedback, spamStorageKey])
    const spamLabels = useMemo(() => new Map(spamExamples.map((entry) => [entry.key, entry])), [spamExamples])
    const spamModel = useMemo(() => buildSpamModel(spamExamples), [spamExamples])
    const trainSpamFilter = async (mail, label) => {
        const key = mailKey(mail, selectedFolder)
        const mailbox = mail.mailbox || selectedFolder || 'INBOX'
        const content = await fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail).catch(() => null)
        const body = content?.plain_body?.trim() || (content?.html_body
            ? new DOMParser().parseFromString(content.html_body, 'text/html').body.textContent
            : '')
        const features = spamFeatures(mail, body || '')
        try {
            const response = await apiFetch(`/api/offline/${accountId}/spam-feedback`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key, spam: label === 'spam', features }),
            })
            if (!response.ok) throw new Error()
            // The existing suspected-spam view also uses the feedback locally.
            const examples = JSON.parse(localStorage.getItem(spamStorageKey) || '[]')
            const next = [...(Array.isArray(examples) ? examples.filter((entry) => entry?.key !== key) : []),
                { key, label, features: features.filter((feature) => !feature.startsWith('body:')) }].slice(-MAX_SPAM_EXAMPLES)
            localStorage.setItem(spamStorageKey, JSON.stringify(next))
            setSpamFeedback({ key: spamStorageKey, examples: next })
        } catch {
            window.alert(t('Could not save spam feedback.'))
        }
    }

    const visibleMails = useMemo(() => {
        const copy = Array.isArray(mails) ? mails.slice() : []
        const accountEmailNormalized = normalizeMailText(accountEmail)
        const dateMs = (m) => {
            const t = Date.parse(m?.date || '')
            return Number.isFinite(t) ? t : 0
        }
        const uidNum = (m) => {
            const n = Number.parseInt(m?.id ?? '', 10)
            return Number.isFinite(n) ? n : 0
        }
        const cmpText = (left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' })
        const applyDirection = (value) => (sortDirection === 'asc' ? value : -value)

        const snoozedKeys = new Set(activeSnoozes.map(({ key }) => key))
        const filtered = copy.filter((mail) => {
            if (listMode !== 'search' && snoozedKeys.has(mailKey(mail, selectedFolder))) return false
            if (activeFilter === 'suspectedSpam') return isLikelySpam(mail, mailKey(mail, selectedFolder), spamLabels, spamModel)
            if (activeFilter === 'unread') return mail.seen !== true
            if (activeFilter === 'toMe') {
                if (!accountEmailNormalized) return false
                return normalizeMailText(mail.recipient_to).includes(accountEmailNormalized)
            }
            return true
        })

        filtered.sort((a, b) => {
            let result = 0

            if (sortBy === 'date') {
                result = dateMs(a) - dateMs(b)
            } else if (sortBy === 'from') {
                result = cmpText(
                    normalizeMailText(a?.name || a?.address),
                    normalizeMailText(b?.name || b?.address),
                )
            } else if (sortBy === 'category') {
                result = cmpText(getMailCategory(a), getMailCategory(b))
            } else if (sortBy === 'size') {
                result = (Number(a?.size) || 0) - (Number(b?.size) || 0)
            } else if (sortBy === 'subject') {
                result = cmpText(normalizeMailText(a?.subject), normalizeMailText(b?.subject))
            } else if (sortBy === 'type') {
                result = cmpText(getMailType(a), getMailType(b))
            }

            result = applyDirection(result)
            if (result !== 0) return result

            const dateFallback = dateMs(b) - dateMs(a)
            if (dateFallback !== 0) return dateFallback
            return uidNum(b) - uidNum(a)
        })
        return filtered
    }, [accountEmail, activeFilter, activeSnoozes, listMode, mails, selectedFolder, sortBy, sortDirection, spamLabels, spamModel])

    const threadedEnabled = threadViewEnabled && listMode !== 'search'
    useEffect(() => {
        if (threadedEnabled) return
        setActiveThreadReaderId(null)
    }, [threadedEnabled])
    const threadData = useMemo(() => {
        if (!threadedEnabled) return { threads: [], threadByMailId: new Map() }
        const threads = buildThreads(visibleMails, { threadOrder: 'asc', mailbox: selectedFolder })
        const threadByMailId = new Map()
        threads.forEach((thread) => {
            ;(thread?.mails || []).forEach((mail) => {
                if (mail?.id != null) threadByMailId.set(mailKey(mail, selectedFolder), thread)
            })
        })
        return { threads, threadByMailId }
    }, [threadedEnabled, visibleMails, selectedFolder])

    const visibleThreads = threadData.threads
    const selectedThread = selectedMail ? threadData.threadByMailId.get(mailKey(selectedMail, selectedFolder)) : null
    const showThreadReader = !!(threadedEnabled && selectedThread && activeThreadReaderId && String(activeThreadReaderId) === String(selectedThread.id))

    useEffect(() => {
        if (!threadedEnabled || !selectedThread?.id) return
        setExpandedThreadIds((prev) => {
            const next = new Set(prev)
            next.add(selectedThread.id)
            return next
        })
    }, [selectedThread?.id, threadedEnabled])

    const itemCount = threadedEnabled ? visibleThreads.length : visibleMails.length
    const filteredMaxPage = Math.max(1, Math.ceil(itemCount / perPageValue))
    const displayPage = Math.min(currentPage, filteredMaxPage)
    const pageStart = (displayPage - 1) * perPageValue
    const pagedVisibleMails = useMemo(
        () => (threadedEnabled ? [] : visibleMails.slice(pageStart, pageStart + perPageValue)),
        [pageStart, perPageValue, threadedEnabled, visibleMails],
    )
    const pagedVisibleThreads = useMemo(
        () => (threadedEnabled ? visibleThreads.slice(pageStart, pageStart + perPageValue) : []),
        [pageStart, perPageValue, threadedEnabled, visibleThreads],
    )
    const selectedGlobalIndex = useMemo(() => {
        if (!selectedMail) return -1
        return visibleMails.findIndex((mail) => sameMail(mail, selectedMail, selectedFolder))
    }, [selectedFolder, selectedMail, visibleMails])

    const selectedPage = selectedGlobalIndex >= 0 ? Math.floor(selectedGlobalIndex / perPageValue) + 1 : 1

    const selectedThreadGlobalIndex = useMemo(() => {
        if (!threadedEnabled || !selectedThread?.id) return -1
        return visibleThreads.findIndex((t) => String(t?.id ?? '') === String(selectedThread.id))
    }, [selectedThread?.id, threadedEnabled, visibleThreads])
    const selectedThreadPage = selectedThreadGlobalIndex >= 0
        ? Math.floor(selectedThreadGlobalIndex / perPageValue) + 1
        : 1

    const fetchMailContentForThreadReader = useCallback(async (mail) => {
        if (!mail || !accountId || !backendReachable) return null
        try {
            const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
            let data = await fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail)
            if (!data) return null
            const html = await prefetchInlineAssets(mail.id, mailbox, mail.uid_validity)
            if (html) data = { ...data, html_body: html }
            return data
        } catch {
            return null
        }
    }, [accountId, backendReachable, canUseRemoteMail, prefetchInlineAssets, selectedFolder])

    const toggleThreadReaderMail = useCallback((mail) => {
        const id = mailKey(mail, selectedFolder)
        if (!id) return
        const wasOpen = threadReaderOpenIds.has(id)
        setThreadReaderOpenIds((prev) => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
	        })
	
	        if (wasOpen) return
	        const alreadyHave = !!threadReaderContentByIdSafe?.[id]
	        const alreadyLoading = threadReaderLoadingIds.has(id)
	        if (alreadyHave || alreadyLoading) return

        setThreadReaderLoadingIds((prev) => {
            const next = new Set(prev)
            next.add(id)
            return next
        })
        fetchMailContentForThreadReader(mail).then((data) => {
            if (data) setThreadReaderContentById((prev) => ({ ...(prev || {}), [id]: data }))
        }).finally(() => {
            setThreadReaderLoadingIds((prev) => {
                const next = new Set(prev)
                next.delete(id)
                return next
	            })
	        })
	    }, [fetchMailContentForThreadReader, selectedFolder, threadReaderContentByIdSafe, threadReaderLoadingIds, threadReaderOpenIds])

    useEffect(() => {
        if (!showThreadReader || !selectedThread?.id) {
            setThreadReaderOpenIds(new Set())
            setThreadReaderLoadingIds(new Set())
            setThreadReaderContentById({})
            return
        }
        setThreadReaderOpenIds(new Set())
        setThreadReaderLoadingIds(new Set())
        setThreadReaderContentById({})
    }, [selectedThread?.id, showThreadReader])

    const selectedMessageKey = mailKey(selectedMail, selectedFolder)
    useEffect(() => {
        if (showThreadReader && selectedMessageKey) {
            setThreadReaderOpenIds(new Set([selectedMessageKey]))
        }
    }, [selectedMessageKey, selectedThread?.id, showThreadReader])

    useEffect(() => {
        if (!threadedEnabled || !showThreadReader || !selectedMessageKey || !mailContent) return
        setThreadReaderContentById((prev) => ({ ...(prev || {}), [selectedMessageKey]: mailContent }))
    }, [mailContent, selectedMessageKey, showThreadReader, threadedEnabled])

    const pagedSelectableMails = useMemo(() => {
        if (!threadedEnabled) return pagedVisibleMails
        const out = []
        pagedVisibleThreads.forEach((thread) => {
            ;(thread?.mails || []).forEach((mail) => {
                if (mail) out.push(mail)
            })
        })
        return out
    }, [pagedVisibleMails, pagedVisibleThreads, threadedEnabled])
    const actionableMails = useMemo(() => {
        if (selectMode && selectedMailIds.size > 0) {
            return mails.filter((mail) => selectedMailIds.has(mailKey(mail, selectedFolder)))
        }
        if (selectedMail) return [selectedMail]
        return []
    }, [mails, selectMode, selectedFolder, selectedMailIds, selectedMail])
    const actionableMailIds = actionableMails.map((mail) => mailKey(mail, selectedFolder))
    const hasAnyActionMail = actionableMails.length > 0
    const canForwardActionMail = hasAnyActionMail
    const canOpenActionMail = actionableMails.length === 1
    const allActionMailsSeen = hasAnyActionMail && actionableMails.every((mail) => mail.seen === true)
    const homeReplyLabel = 'Reply'
    const readToggleLabel = allActionMailsSeen ? 'Unread' : 'Read'
    const moveFolderOptions = useMemo(() => folders.filter(isMoveTargetMailbox), [folders])
    const labelOptions = useMemo(() => {
        const seen = new Set()
        return labels
            .map((mailbox) => {
                const labelKey = stripLabelMailboxNamespace(mailbox)
                return {
                    mailbox,
                    labelKey,
                    labelLabel: folderInfo(mailbox).label,
                }
            })
            .filter((option) => {
                if (!option.labelKey) return false
                const key = option.labelKey.toLowerCase()
                if (seen.has(key)) return false
                seen.add(key)
                return true
            })
            .sort((left, right) => left.labelLabel.localeCompare(right.labelLabel, undefined, { sensitivity: 'base' }))
    }, [labels])
    const labelNamespacePrefix = useMemo(
        () => getMailboxNamespacePrefix(labels, LABEL_NAMESPACE_ROOTS) || 'Labels/',
        [labels],
    )
    const selectionRequiredTitle = hasAnyActionMail ? undefined : 'Select a mail first'
    const forwardSelectionTitle = canForwardActionMail ? undefined : selectionRequiredTitle
    const openActionTitle = canOpenActionMail ? undefined : (hasAnyActionMail ? 'Select a single mail to open' : selectionRequiredTitle)

    // Memoised: six of the callbacks below list it as a dependency, so a fresh
    // identity each render would rebuild all of them every time.
    const formatMailDateLong = useCallback((dateValue) => {
        if (!dateValue) return ''
        const dt = new Date(dateValue)
        if (Number.isNaN(dt.getTime())) return dateValue
        const hour12 = systemHour12Preference()
        const options = {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            timeZoneName: 'short',
        }
        if (typeof hour12 === 'boolean') options.hour12 = hour12

        return new Intl.DateTimeFormat(undefined, options).format(dt)
    }, [])

    const createEmptyComposeDraft = useCallback((draft = {}) => normalizeComposeDraft(draft), [])
    const closeComposeExitPrompt = useCallback(() => {
        setComposeActionBusy(false)
        setComposeExitPrompt(null)
    }, [])

    const prefixSubject = (prefix, subject) => {
        const baseSubject = (subject || t('(No Subject)')).trim()
        return baseSubject.toLowerCase().startsWith(`${prefix.toLowerCase()} `)
            ? baseSubject
            : `${prefix} ${baseSubject}`
    }

    const loadMailContentForDraft = useCallback(async (mail) => {
        if (!mail) return null
        if (sameMail(selectedMail, mail, selectedFolder) && mailContent) return mailContent

        try {
            const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
            return await fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail)
        } catch {
            return null
        }
    }, [accountId, canUseRemoteMail, mailContent, selectedFolder, selectedMail])

    const createMailItem = async (kind, mail, loadedContent) => {
        if (!accountId || !mail || itemCreationInFlight.current) return
        itemCreationInFlight.current = true
        setCreatingMailItem(true)
        setMailItemNotice(null)
        try {
            const content = loadedContent || (!mail.isImported && await loadMailContentForDraft(mail))
            const email = {
                subject: content?.subject || mail.subject,
                from: mail.from || getMailSenderLabel(mail, content),
                date: content?.date || mail.date,
                body: content?.plain_body || mail.body,
                htmlBody: content?.html_body,
                snippet: mail.snippet,
                messageId: content?.message_id || mail.messageId || mail.message_id,
            }
            if (kind === 'task') {
                await createTask(accountId, mailToTask(email, { t }))
            } else {
                await createEvent(accountId, mailToEvent(email, { t }))
            }
            setMailItemNotice({
                accountId,
                message: kind === 'task' ? t('Task created from email.') : t('Event created from email.'),
            })
        } catch (error) {
            setMailItemNotice({
                accountId,
                error: true,
                message: kind === 'task' ? t('Could not create a task from this email.') : t('Could not create an event from this email.'),
                detail: error?.message,
            })
        } finally {
            itemCreationInFlight.current = false
            setCreatingMailItem(false)
        }
    }

    const renderMailItemActions = (mail, content) => {
        if (!accountId || !mail) return null
        return (
            <>
                {[
                    { kind: 'task', label: t('Create Task from Email'), icon: 'todo' },
                    { kind: 'event', label: t('Create Event from Email'), icon: 'calendar' },
                ].map(({ kind, label, icon }) => (
                    <button
                        key={kind}
                        type="button"
                        className="db-mail-action-btn"
                        aria-label={label}
                        title={label}
                        disabled={creatingMailItem}
                        onClick={() => void createMailItem(kind, mail, content)}
                    >
                        <img src={`/img/icons/${icon}.svg`} className="svg-icon-inline" alt="" />
                    </button>
                ))}
            </>
        )
    }

    const fetchReplySeed = useCallback(async (mail) => {
        if (!mail || !accountId) return null
        const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
        const candidates = canUseRemoteMail
            ? [
                `/api/mail/${accountId}/reply-seed/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
                `/api/offline/${accountId}/reply-seed/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
            ]
            : [
                `/api/offline/${accountId}/reply-seed/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
                `/api/mail/${accountId}/reply-seed/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
            ]

        for (const endpoint of candidates) {
            try {
                const res = await apiFetch(endpoint, { cache: 'no-store' })
                if (!res.ok) continue
                return await res.json().catch(() => null)
            } catch {
                /* ignore */
            }
        }
        return null
    }, [accountId, canUseRemoteMail, selectedFolder])

    const hydrateComposeDraftFromSavedMail = useCallback((mail, content) => createEmptyComposeDraft({
        draftId: content?.id || mail?.id,
        draftMailbox: mail?.mailbox || selectedFolder,
        draftUidValidity: mail?.uid_validity,
        scheduledSendAt: content?.draft_send_options?.scheduled_send_at,
        requestReadReceipt: content?.draft_send_options?.request_read_receipt,
        requestDeliveryReceipt: content?.draft_send_options?.request_delivery_receipt,
        source: 'draft',
        composeSurface: 'inline',
        from: content?.from_address || accountEmail || '',
        toRecipients: parseComposeRecipients(mail?.recipient_to || ''),
        ccRecipients: parseComposeRecipients(content?.cc || ''),
        bccRecipients: parseComposeRecipients(content?.bcc || ''),
        subject: content?.subject || mail?.subject || '',
        plainBody: content?.plain_body || '',
        htmlBody: content?.html_body || '',
        format: (content?.html_body || '').trim() ? 'html' : 'plain',
        attachments: Array.isArray(content?.attachments)
            ? content.attachments.map((attachment) => ({
                id: attachment.id,
                name: attachment.filename,
                mimeType: attachment.content_type,
                size: attachment.size,
                base64: attachment.data_base64 || '',
                disposition: attachment.is_inline ? 'inline' : 'attachment',
                contentId: attachment.content_id || undefined,
                source: attachment.is_inline ? 'html-inline' : 'manual',
            }))
            : [],
        showCc: !!(content?.cc || '').trim(),
        showBcc: !!(content?.bcc || '').trim(),
    }), [accountEmail, createEmptyComposeDraft, selectedFolder])

    const closeComposeTab = useCallback((tabId) => {
        setTabs((prev) => prev.filter((tab) => tab.id !== tabId))
        if (activeTabId === tabId) {
            setActiveTabId(null)
        }
    }, [activeTabId, setActiveTabId, setTabs])

    const restoreComposeTarget = useCallback((target, nextDraft) => {
        const normalizedDraft = createEmptyComposeDraft(nextDraft)

        if (target?.type === 'tab') {
            const tabId = target.id || `tab-${Date.now()}`
            setTabs((prev) => {
                const withoutExisting = prev.filter((tab) => tab.id !== tabId)
                return [...withoutExisting, {
                    id: tabId,
                    kind: 'compose',
                    source: target.source || normalizedDraft.source || 'new',
                    baselineDraft: normalizedDraft,
                    draft: { ...normalizedDraft, composeSurface: 'tab' },
                }]
            })
            setActiveTabId(tabId)
            return
        }

        setInlineComposeSession({
            id: target?.id || createComposeSessionId(),
            kind: 'compose',
            source: target?.source || normalizedDraft.source || 'new',
            baselineDraft: normalizedDraft,
            draft: { ...normalizedDraft, composeSurface: 'inline' },
        })
        setActiveTabId(null)
        setSelectedMail(null)
        setMailContent(null)
        if (isMailFullscreen) {
            toggleMailFullscreen()
        }
    }, [createEmptyComposeDraft, isMailFullscreen, setActiveTabId, setInlineComposeSession, setMailContent, setSelectedMail, setTabs, toggleMailFullscreen])

    const closeComposeTarget = useCallback((target) => {
        if (target?.type === 'tab') {
            closeComposeTab(target.id)
            return
        }
        setInlineComposeSession(null)
    }, [closeComposeTab, setInlineComposeSession])

    const updateComposeTabDraft = useCallback((tabId, nextDraft) => {
        setTabs((prev) => prev.map((tab) => (
            tab.id === tabId && tab.kind === 'compose'
                ? {
                    ...tab,
                    draft: normalizeComposeDraft(
                        typeof nextDraft === 'function' ? nextDraft(tab.draft) : nextDraft,
                    ),
                }
                : tab
        )))
    }, [setTabs])

    const openComposeInTab = useCallback(async (sessionOrDraft, fallbackSource = 'new') => {
        const source = sessionOrDraft?.source || fallbackSource
        let recoveredDraft = sessionOrDraft?.draft || sessionOrDraft
        try {
            const key = `compose_recovery_${accountId || 'default'}_tab`
            const recovered = JSON.parse(localStorage.getItem(key) || 'null')
            if (!isComposeDraftDirty(recoveredDraft) && recovered?.draft && Date.now() - Number(recovered.savedAt || 0) < 7 * 86400000) {
                if (await confirmDialog(t('A recovered draft is available. Restore it?'))) recoveredDraft = recovered.draft
                else localStorage.removeItem(key)
            }
        } catch { /* recovery is best effort */ }
        const normalizedDraft = createEmptyComposeDraft(recoveredDraft)
        const draft = { ...normalizedDraft, composeSurface: 'tab' }
        const sourceId = sessionOrDraft?.id || null
        nextTabId.current += 1
        const tabId = `tab-${nextTabId.current}`

        setTabs((prev) => [...prev, { id: tabId, kind: 'compose', source, baselineDraft: normalizedDraft, draft }])
        setActiveTabId(tabId)
        setSelectedMail(null)
        setMailContent(null)

        if (sourceId && inlineComposeSession?.id === sourceId) {
            setInlineComposeSession((current) => current?.id === sourceId ? null : current)
        }
    }, [accountId, createEmptyComposeDraft, inlineComposeSession, nextTabId, setActiveTabId, setInlineComposeSession, setMailContent, setSelectedMail, setTabs, t])

    const openLinkedComposeTab = useCallback(() => {
        if (!inlineComposeSession) return
        const draft = inlineComposeSession.draft
        const syncId = draft.syncId || crypto.randomUUID()
        const existing = tabs.find((tab) => tab.linkedPanel && tab.draft.syncId === syncId)
        if (existing) {
            setActiveTabId(existing.id)
            return
        }
        nextTabId.current += 1
        const tabId = `tab-${nextTabId.current}`
        setInlineComposeSession((current) => current?.id === inlineComposeSession.id
            ? { ...current, draft: { ...current.draft, syncId } } : current)
        setTabs((previous) => [...previous, {
            id: tabId, kind: 'compose', linkedPanel: true, source: inlineComposeSession.source,
            draft: { ...draft, syncId, composeSurface: 'tab' },
        }])
        setActiveTabId(tabId)
    }, [inlineComposeSession, nextTabId, setActiveTabId, setInlineComposeSession, setTabs, tabs])

    const openComposeWindow = useCallback(async (sessionOrDraft, fallbackSource = 'new', linkedEditor = false) => {
        if (!accountId) return false
        try {
            nextComposeWindowId.current += 1
            const label = `compose-${nextComposeWindowId.current}`
            const source = sessionOrDraft?.source || fallbackSource
            const normalizedDraft = createEmptyComposeDraft(sessionOrDraft?.draft || sessionOrDraft)
            const syncId = linkedEditor ? normalizedDraft.syncId || crypto.randomUUID() : normalizedDraft.syncId
            const draft = { ...normalizedDraft, syncId, composeSurface: 'window' }
            if (linkedEditor) {
                if (sessionOrDraft.id === inlineComposeSession?.id) {
                    setInlineComposeSession((current) => current?.id === sessionOrDraft.id
                        ? { ...current, draft: { ...current.draft, syncId } } : current)
                } else {
                    updateComposeTabDraft(sessionOrDraft.id, (current) => ({ ...current, syncId }))
                }
            }

            const composeDataObj = {
                accountId,
                accountEmail,
                source,
                draft,
                baselineDraft: sessionOrDraft?.baselineDraft || normalizedDraft,
                linkedEditor,
            }
            const composeDataJson = JSON.stringify(composeDataObj)

            try {
                localStorage.setItem(`compose_data_${label}`, composeDataJson)
            } catch {
                /* ignore storage quota error */
            }

            await invoke('open_compose_window', {
                label,
                composeDataJson,
            })

            if (linkedEditor) return true
            if (sessionOrDraft?.id && inlineComposeSession?.id === sessionOrDraft.id) {
                setInlineComposeSession(null)
            } else if (sessionOrDraft?.id) {
                const matchingTab = tabs.find((tab) => tab.id === sessionOrDraft.id && tab.kind === 'compose')
                if (matchingTab) {
                    closeComposeTab(sessionOrDraft.id)
                }
            }

            setSelectedMail(null)
            setMailContent(null)
            return true
        } catch (error) {
            console.error('Failed to open compose window:', error)
            return false
        }
    }, [accountEmail, accountId, closeComposeTab, createEmptyComposeDraft, inlineComposeSession, setInlineComposeSession, setMailContent, setSelectedMail, tabs, updateComposeTabDraft])

    const openInlineCompose = useCallback(async ({ source = 'new', draft = {} }, options = {}) => {
        const preserveExisting = options?.preserveExisting !== false
        if (inlineComposeSession && preserveExisting) {
            await openComposeInTab(inlineComposeSession, inlineComposeSession.source)
        }

        let composeDraft = draft
        try {
            const recoveryKey = `compose_recovery_${accountId || 'default'}_inline`
            const recovery = JSON.parse(localStorage.getItem(recoveryKey) || 'null')
            const isBlank = !isComposeDraftDirty(draft)
            if (isBlank && recovery?.draft && Date.now() - Number(recovery.savedAt || 0) < 7 * 86400000) {
                if (await confirmDialog(t('A recovered draft is available. Restore it?'))) composeDraft = recovery.draft
                else localStorage.removeItem(recoveryKey)
            }
        } catch { /* recovery is best effort */ }
        const normalizedDraft = createEmptyComposeDraft(composeDraft)
        setInlineComposeSession({
            id: createComposeSessionId(),
            kind: 'compose',
            source,
            baselineDraft: normalizedDraft,
            draft: { ...normalizedDraft, composeSurface: 'inline' },
        })
        setActiveTabId(null)
        setSelectedMail(null)
        setMailContent(null)
        if (isMailFullscreen) {
            toggleMailFullscreen()
        }
    }, [accountId, createEmptyComposeDraft, inlineComposeSession, isMailFullscreen, openComposeInTab, setActiveTabId, setInlineComposeSession, setMailContent, setSelectedMail, t, toggleMailFullscreen])

    const openImportedMailInCompose = useCallback((content) => {
        if (!content) return
        const attachments = Array.isArray(content?.attachments)
            ? content.attachments.map((attachment) => ({
                id: attachment.id,
                name: attachment.filename,
                mimeType: attachment.content_type,
                size: attachment.size,
                base64: attachment.data_base64 || '',
                disposition: attachment.is_inline ? 'inline' : 'attachment',
                contentId: attachment.content_id || undefined,
                source: attachment.is_inline ? 'html-inline' : 'import',
            }))
            : []
        openInlineCompose({
            source: 'import',
            draft: {
                from: accountEmail || '',
                toRecipients: [],
                ccRecipients: [],
                bccRecipients: [],
                subject: content?.subject || '',
                plainBody: content?.plain_body || '',
                htmlBody: content?.html_body || '',
                format: (content?.html_body || '').trim() ? 'html' : 'plain',
                attachments,
                showCc: false,
                showBcc: false,
            },
        }, { preserveExisting: false })
    }, [accountEmail, openInlineCompose])


    // Handle `mailto:` deep links: open a prefilled compose surface. Drains any
    // links queued before the dashboard mounted (cold start) and receives new
    // ones while running.
    useEffect(() => {
        if (!accountId) return undefined
        const unsubscribe = subscribeMailto((mailtoDraft) => {
            const prefs = getComposeSettings(accountId)
            const ccList = dedupeEmails([
                ...parseComposeRecipients(mailtoDraft.cc || ''),
                ...autoCcRecipients(prefs, accountEmail),
            ])
            const providedBody = mailtoDraft.plainBody || ''
            const newFields = buildNewMailFields(prefs)
            // Keep the mailto-provided body; append the signature (plain only).
            const plainBody = providedBody
                ? `${providedBody}${newFields.plainBody}`
                : newFields.plainBody
            openInlineCompose({
                source: 'new',
                draft: {
                    from: accountEmail || '',
                    to: mailtoDraft.to || '',
                    cc: ccList.join(', '),
                    bcc: mailtoDraft.bcc || '',
                    subject: mailtoDraft.subject || '',
                    attachments: mailtoDraft.attachments,
                    plainBody,
                    showCc: ccList.length > 0,
                    showBcc: Boolean(mailtoDraft.bcc),
                },
            }, { preserveExisting: Boolean(mailtoDraft.attachments?.length) })
        })
        return unsubscribe
    }, [accountId, accountEmail, openInlineCompose])

    // First-launch prompt: offer to make guvercin the default mail app. Shown
    // once ever (tracked in localStorage), and only if we aren't already the
    // default. Uses the native dialog so it works before any UI is drawn.
    useEffect(() => {
        let cancelled = false
        const maybePromptDefault = async () => {
            if (hasShownDefaultPrompt()) return
            const alreadyDefault = await isDefaultMailClient()
            if (cancelled || alreadyDefault) {
                if (alreadyDefault) markDefaultPromptShown()
                return
            }
            try {
                const { ask } = await import('@tauri-apps/plugin-dialog')
                const confirmed = await ask(
                    t('Would you like to make guvercin your default email app?'),
                    { title: t('Default Email App'), kind: 'info', okLabel: t('Yes'), cancelLabel: t('No') },
                )
                markDefaultPromptShown()
                if (confirmed && !cancelled) {
                    const outcome = await setAsDefaultMailClient()
                    // Windows can only register us and open its Default apps
                    // page; say so rather than leaving the user thinking it is
                    // done. Same for a desktop that needs a re-login.
                    if (!outcome.isDefault && outcome.message && !cancelled) {
                        const { message } = await import('@tauri-apps/plugin-dialog')
                        await message(outcome.message, { title: t('Default Email App'), kind: 'info' })
                    }
                }
            } catch (error) {
                console.error('Default mail prompt failed:', error)
            }
        }
        maybePromptDefault()
        return () => {
            cancelled = true
        }
    }, [t])

    const openMailOrDraft = useCallback(async (mail) => {
        if (!mail) return
        const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
        const isDraftMailbox = mailboxRoles[mailbox] === 'drafts' || folderInfo(mailbox).label === 'Drafts'
        if (isDraftMailbox) {
            const content = await loadMailContentForDraft(mail)
            if (!content) {
                window.alert(t('Could not load the saved draft.'))
                return
            }
            await openInlineCompose({
                source: 'draft',
                draft: hydrateComposeDraftFromSavedMail(mail, content),
            })
            return
        }
        await openMail(mail)
    }, [hydrateComposeDraftFromSavedMail, loadMailContentForDraft, mailboxRoles, openInlineCompose, openMail, selectedFolder, t])

    const enqueueDelayedSend = useCallback(({ draft, target, onAfterClose, onUndoRestore, onCommitted }) => {
        let payload
        try {
            payload = parseComposeBody(draft, accountEmail)
        } catch (error) {
            window.alert(error?.message || t('One or more recipient addresses are invalid.'))
            return false
        }
        if (payload.to.length + payload.cc.length + payload.bcc.length === 0) {
            window.alert(t('Please add at least one recipient.'))
            return false
        }
        const undoSeconds = draft.scheduledSendAt ? 0 : getComposeSettings(accountId).undoSendSeconds

        // Undo window disabled: close the surface and send right away.
        if (undoSeconds <= 0) {
            closeComposeTarget(target)
            onAfterClose?.()
            void (async () => {
                try {
                    const sentOk = await sendComposedMail(draft)
                    if (!sentOk) {
                        restoreComposeTarget(target, draft)
                        return
                    }
                    try { localStorage.removeItem(`compose_recovery_${accountId || 'default'}_${target?.type === 'inline' ? 'inline' : 'tab'}`) } catch { /* ignore */ }
                    await onCommitted?.()
                } catch (error) {
                    window.alert(error?.message || t('Failed to send email.'))
                    restoreComposeTarget(target, draft)
                }
            })()
            return true
        }

        enqueueUndoableAction({
            label: t('Mail will be sent in {{count}} seconds.', { count: undoSeconds }),
            variant: 'warning',
            durationMs: undoSeconds * 1000,
            commitLabel: t('Send now'),
            undoLabel: t('Undo'),
            apply: () => {
                closeComposeTarget(target)
                onAfterClose?.()
            },
            undo: () => {
                restoreComposeTarget(target, draft)
                onUndoRestore?.()
            },
            commit: async () => {
                const sentOk = await sendComposedMail(draft)
                if (!sentOk) {
                    restoreComposeTarget(target, draft)
                    return
                }
                try { localStorage.removeItem(`compose_recovery_${accountId || 'default'}_${target?.type === 'inline' ? 'inline' : 'tab'}`) } catch { /* ignore */ }
                await onCommitted?.()
            },
        })
        return true
    }, [accountEmail, accountId, closeComposeTarget, enqueueUndoableAction, restoreComposeTarget, sendComposedMail, t])

    const requestComposeExit = useCallback(({ target, draft, intent = 'discard', pendingMail = null, baselineDraft = null }) => {
        const hasMeaningfulChanges = baselineDraft
            ? isComposeDraftModified(draft, baselineDraft)
            : isComposeDraftDirty(draft)
        if (!hasMeaningfulChanges) {
            closeComposeTarget(target)
            if (intent === 'open_mail' && pendingMail) {
                openMailOrDraft(pendingMail)
            }
            if (intent === 'select_mail' && pendingMail) {
                setSelectedMail(pendingMail)
                setMailContent(null)
                setLoadingContent(false)
            }
            return
        }

        setComposeExitPrompt({
            target,
            draft,
            intent,
            pendingMail,
        })
    }, [closeComposeTarget, openMailOrDraft, setLoadingContent, setMailContent, setSelectedMail])

    const continueComposeExitIntent = useCallback(async (prompt) => {
        if (prompt?.intent === 'open_mail' && prompt.pendingMail) {
            await openMailOrDraft(prompt.pendingMail)
        }
        if (prompt?.intent === 'select_mail' && prompt.pendingMail) {
            setSelectedMail(prompt.pendingMail)
            setMailContent(null)
            setLoadingContent(false)
        }
    }, [openMailOrDraft, setLoadingContent, setMailContent, setSelectedMail])

    const handleComposeExitAction = useCallback(async (action) => {
        if (!composeExitPrompt) return
        if (action === 'cancel') {
            setComposeActionBusy(false)
            closeComposeExitPrompt()
            return
        }

        const prompt = composeExitPrompt
        setComposeActionBusy(true)
        try {
            if (action === 'send') {
                const queued = enqueueDelayedSend({
                    draft: prompt.draft,
                    target: prompt.target,
                    onAfterClose: () => {
                        void continueComposeExitIntent(prompt)
                    },
                })
                if (queued) {
                    closeComposeExitPrompt()
                }
                return
            }

            if (action === 'discard') {
                closeComposeTarget(prompt.target)
                try { localStorage.removeItem(`compose_recovery_${accountId || 'default'}_${prompt.target?.type === 'inline' ? 'inline' : 'tab'}`) } catch { /* ignore */ }
                closeComposeExitPrompt()
                await continueComposeExitIntent(prompt)
                return
            }

            if (action === 'save') {
                await saveComposeDraft(prompt.draft)
                closeComposeTarget(prompt.target)
                try { localStorage.removeItem(`compose_recovery_${accountId || 'default'}_${prompt.target?.type === 'inline' ? 'inline' : 'tab'}`) } catch { /* ignore */ }
                closeComposeExitPrompt()
                await continueComposeExitIntent(prompt)
            }
        } catch (error) {
            console.error('Failed to finish compose exit action:', error)
            window.alert(error?.message || t('Failed to complete compose action.'))
        } finally {
            setComposeActionBusy(false)
        }
    }, [t, accountId, closeComposeExitPrompt, closeComposeTarget, composeExitPrompt, continueComposeExitIntent, enqueueDelayedSend, saveComposeDraft])

    const attemptOpenMail = useCallback(async (mail, threadId = null) => {
        if (!mail) return
        setActiveThreadReaderId(threadId)
        if (!inlineComposeSession) {
            await openMailOrDraft(mail)
            return
        }

        const hasMeaningfulChanges = inlineComposeSession?.baselineDraft
            ? isComposeDraftModified(inlineComposeSession.draft, inlineComposeSession.baselineDraft)
            : isComposeDraftDirty(inlineComposeSession.draft)
        if (!hasMeaningfulChanges) {
            setInlineComposeSession(null)
            await openMailOrDraft(mail)
            return
        }

        setComposeExitPrompt({
            target: {
                type: 'inline',
                id: inlineComposeSession.id,
                source: inlineComposeSession.source,
            },
            draft: inlineComposeSession.draft,
            intent: 'open_mail',
            pendingMail: mail,
        })
    }, [inlineComposeSession, openMailOrDraft, setInlineComposeSession])

    const composeDraft = useCallback((draft, source = 'new') => {
        openInlineCompose({ source, draft })
    }, [openInlineCompose])

    const fetchMailRawBytes = useCallback(async (mail) => {
        if (!mail || !accountId) return null

        const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
        const candidates = canUseRemoteMail
            ? [
                `/api/mail/${accountId}/raw/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
                `/api/offline/${accountId}/local-raw/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
            ]
            : [
                `/api/offline/${accountId}/local-raw/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
                `/api/mail/${accountId}/raw/${encodeURIComponent(mail.id)}?${mailQuery(mailbox, mail.uid_validity)}`,
            ]

        for (const endpoint of candidates) {
            try {
                const response = await apiFetch(endpoint, { cache: 'no-store' })
                if (!response.ok) continue
                return new Uint8Array(await response.arrayBuffer())
            } catch {
                // Try the next raw source.
            }
        }

        return null
    }, [accountId, canUseRemoteMail, selectedFolder])

    const closeHeadersPanel = useCallback(() => {
        setHeadersPanel((prev) => ({ ...prev, open: false, copied: false }))
    }, [])

    const openHeadersPanel = useCallback(async (mail, content = null, mailboxOverride = '') => {
        if (!mail) return
        const mailbox = mailboxOverride || mail?.mailbox || selectedFolder || 'INBOX'
        const key = mailHeadersKey(mail, mailbox)
        const mailWithMailbox = { ...mail, mailbox }

        setHeadersPanel({
            open: true,
            key,
            text: '',
            loading: true,
            error: '',
            copied: false,
            mail: mailWithMailbox,
            content,
        })

        try {
            const rawBytes = mail?.isImported ? null : await fetchMailRawBytes(mailWithMailbox)
            const rawMessage = fullMessageFromRawBytes(rawBytes)
            const text = rawMessage || buildHeaderFallback(mailWithMailbox, content, formatMailDateLong)
            setHeadersPanel((prev) => (
                prev.key === key
                    ? { ...prev, text, loading: false, error: '', mail: mailWithMailbox, content }
                    : prev
            ))
        } catch (error) {
            const fallback = buildHeaderFallback(mailWithMailbox, content, formatMailDateLong)
            setHeadersPanel((prev) => (
                prev.key === key
                    ? {
                        ...prev,
                        text: fallback,
                        loading: false,
                        error: fallback ? '' : (error?.message || t('Message source could not be loaded.')),
                        mail: mailWithMailbox,
                        content,
                    }
                    : prev
            ))
        }
    }, [t, fetchMailRawBytes, formatMailDateLong, selectedFolder])

    const copyHeadersPanelText = useCallback(async () => {
        if (!headersPanel.text) return
        await copyTextToClipboard(headersPanel.text)
        setHeadersPanel((prev) => ({ ...prev, copied: true }))
        window.setTimeout(() => {
            setHeadersPanel((prev) => ({ ...prev, copied: false }))
        }, 1400)
    }, [headersPanel.text])

    const downloadHeadersPanelText = useCallback(async () => {
        if (!headersPanel.text) return
        const fileName = buildHeadersFileName(headersPanel.mail, headersPanel.content)
        await saveBlobWithPicker(
            new Blob([headersPanel.text], { type: 'text/plain;charset=utf-8' }),
            {
                suggestedName: fileName,
                types: [{ description: 'Text file', accept: { 'text/plain': ['.txt'] } }],
            },
        )
    }, [headersPanel.content, headersPanel.mail, headersPanel.text])

    const renderHeadersPanelFor = useCallback((mail, content, mailbox) => {
        const key = mailHeadersKey(mail, mailbox || mail?.mailbox || selectedFolder || 'INBOX')
        if (!headersPanel.open || headersPanel.key !== key) return null
        return (
            <MailHeadersPanel
                text={headersPanel.text}
                loading={headersPanel.loading}
                error={headersPanel.error}
                copied={headersPanel.copied}
                onCopy={copyHeadersPanelText}
                onDownload={downloadHeadersPanelText}
                onClose={closeHeadersPanel}
            />
        )
    }, [
        closeHeadersPanel,
        copyHeadersPanelText,
        downloadHeadersPanelText,
        headersPanel,
        selectedFolder,
    ])

    const dedupeEmails = (values) => {
        const seen = new Set()
        return (values || []).filter((value) => {
            const email = `${value || ''}`.trim()
            const key = email.toLowerCase()
            if (!email || seen.has(key)) return false
            seen.add(key)
            return true
        })
    }

    const buildQuotedMailBlock = (mail, content) => {
        const fromLabel = content?.from_name
            ? `${content.from_name} <${content.from_address}>`
            : (mail.name ? `${mail.name} <${mail.address}>` : mail.address)
        const subject = content?.subject || mail.subject || t('(No Subject)')
        const date = content?.date || mail.date
        const body = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'
        return [
            `${t('From:')} ${fromLabel || t('Unknown')}`,
            `Date: ${formatMailDateLong(date)}`,
            `Subject: ${subject}`,
            '',
            body,
        ].join('\n')
    }

    const runFileAction = useCallback(async (actionKey, action) => {
        if (!selectedMail || fileActionLoading) return
        setFileActionLoading(actionKey)
        try {
            const content = await loadMailContentForDraft(selectedMail)
            await action(selectedMail, content)
        } catch (error) {
            if (error?.name !== 'AbortError') {
                console.error(`File action "${actionKey}" failed:`, error)
                window.alert(error?.message || t('The file action failed.'))
            }
        } finally {
            setFileActionLoading('')
        }
    }, [t, fileActionLoading, loadMailContentForDraft, selectedMail])

    const handleDownloadHtml = useCallback(() => {
        runFileAction('html', async (mail, content) => {
            const html = buildMailHtmlDocument(mail, content, formatMailDateLong)
            const fileName = `${buildExportBaseName(mail, content)}.html`
            await saveBlobWithPicker(
                new Blob([html], { type: 'text/html;charset=utf-8' }),
                {
                    suggestedName: fileName,
                    types: [{ description: 'HTML file', accept: { 'text/html': ['.html'] } }],
                },
            )
        })
    }, [formatMailDateLong, runFileAction])

    const handleDownloadMsg = useCallback(() => {
        runFileAction('msg', async (mail, content) => {
            const rawBytes = await fetchMailRawBytes(mail)
            const fileName = `${buildExportBaseName(mail, content)}.msg`
            const blob = rawBytes
                ? new Blob([rawBytes], { type: 'application/vnd.ms-outlook' })
                : new Blob(
                    [buildFallbackMsgContent(mail, content, formatMailDateLong)],
                    { type: 'application/vnd.ms-outlook;charset=utf-8' },
                )

            await saveBlobWithPicker(blob, {
                suggestedName: fileName,
                types: [{ description: 'MSG file', accept: { 'application/vnd.ms-outlook': ['.msg'] } }],
            })
        })
    }, [fetchMailRawBytes, formatMailDateLong, runFileAction])

    const handleDownloadEml = useCallback(() => {
        runFileAction('eml', async (mail, content) => {
            const rawBytes = await fetchMailRawBytes(mail)
            const fileName = `${buildExportBaseName(mail, content)}.eml`
            const blob = rawBytes
                ? new Blob([rawBytes], { type: 'message/rfc822' })
                : new Blob(
                    [buildFallbackEmlContent(mail, content, formatMailDateLong)],
                    { type: 'message/rfc822;charset=utf-8' },
                )

            await saveBlobWithPicker(blob, {
                suggestedName: fileName,
                types: [{ description: 'EML file', accept: { 'message/rfc822': ['.eml'] } }],
            })
        })
    }, [fetchMailRawBytes, formatMailDateLong, runFileAction])

    const handleDownloadPdf = useCallback(() => {
        runFileAction('pdf', async (mail, content) => {
            const pdfBytes = (content?.html_body || '').trim()
                ? await buildVisualPdfBytesFromHtml(
                    buildMailHtmlDocument(mail, content, formatMailDateLong),
                    { accountId },
                )
                : buildSimplePdfBytes(buildMailPlainText(mail, content, formatMailDateLong))
            const fileName = `${buildExportBaseName(mail, content)}.pdf`
            await saveBlobWithPicker(new Blob([pdfBytes], { type: 'application/pdf' }), {
                suggestedName: fileName,
                types: [{ description: 'PDF file', accept: { 'application/pdf': ['.pdf'] } }],
            })
        })
    }, [accountId, formatMailDateLong, runFileAction])

    const handlePrintMail = useCallback(() => {
        runFileAction('print', async (mail, content) => {
            const html = buildMailHtmlDocument(mail, content, formatMailDateLong)
            await printMailHtml(html)
        })
    }, [formatMailDateLong, runFileAction])

    const triggerBrowserDownload = useCallback((fileName, mimeType, bytes) => {
        const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = fileName || 'download'
        document.body.appendChild(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 250)
    }, [])

    const downloadAttachmentFromBase64 = useCallback((attachment) => {
        const base64 = attachment?.data_base64
        if (!base64) return
        const fileName = attachment?.filename || 'attachment'
        const mimeType = attachment?.content_type || 'application/octet-stream'
        try {
            const binary = atob(base64)
            const bytes = new Uint8Array(binary.length)
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
            triggerBrowserDownload(fileName, mimeType, bytes)
        } catch (error) {
            console.error('Failed to download base64 attachment:', error)
            window.alert(t('Failed to download attachment.'))
        }
    }, [t, triggerBrowserDownload])

    const handleOpenImportPicker = useCallback(() => {
        setImportError('')
        if (!importFileInputRef.current) return
        importFileInputRef.current.click()
    }, [])

    const handleImportFilePicked = useCallback(async (event) => {
        if (!accountId) return
        const input = event?.target
        const file = input?.files?.[0]
        if (input) input.value = ''
        if (!file) return

        const nameLower = `${file.name || ''}`.toLowerCase()
        const kind = nameLower.endsWith('.eml') ? 'eml' : (nameLower.endsWith('.msg') ? 'msg' : '')
        if (!kind) {
            window.alert(t('Please select a .eml or .msg file.'))
            return
        }

        setImportLoading(true)
        setImportError('')
        try {
            const bytes = await file.arrayBuffer()
            const endpoint = `/api/mail/${accountId}/import-preview?kind=${encodeURIComponent(kind)}`
            const res = await apiFetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: bytes,
            })
            if (!res.ok) {
                const text = await res.text().catch(() => '')
                throw new Error(text || t('Import failed.'))
            }
            const data = await res.json()
            setImportPreview({
                mail: data?.mail || null,
                content: data?.content || null,
                kind,
                fileName: file.name || '',
            })
            setSelectedMail(null)
            setMailContent(null)
            setInlineComposeSession(null)
        } catch (error) {
            console.error('Import preview failed:', error)
            const msg = error?.message || t('Import failed.')
            setImportError(msg)
            window.alert(msg)
        } finally {
            setImportLoading(false)
        }
    }, [accountId, setInlineComposeSession, setMailContent, setSelectedMail, t])

    useEffect(() => {
        if (selectedMail || inlineComposeSession) {
            setImportPreview(null)
        }
    }, [inlineComposeSession, selectedMail])

    const buildLabelSelectionStates = useCallback((targetMails) => {
        const mailsToCheck = Array.isArray(targetMails) ? targetMails.filter(Boolean) : []
        if (mailsToCheck.length === 0) return []

        return labelOptions.map((option) => {
            const selectedCount = mailsToCheck.reduce((count, mail) => {
                const hasLabel = getMailLabels(mail).some((label) => label.toLowerCase() === option.labelKey.toLowerCase())
                return count + (hasLabel ? 1 : 0)
            }, 0)

            let state = 'unchecked'
            if (selectedCount === mailsToCheck.length) state = 'checked'
            else if (selectedCount > 0) state = 'indeterminate'

            return {
                ...option,
                state,
            }
        })
    }, [labelOptions])

    const promptForNewLabelKey = useCallback(async () => {
        const name = await promptDialog(t('New label name'))
        if (!name) return null

        const labelKey = name.trim().replace(/^\/+|\/+$/g, '')
        if (!labelKey) return null
        if (!isValidImapLabelKeyword(labelKey)) {
            window.alert(t('Label name contains characters not supported by IMAP keywords.'))
            return null
        }
        return labelKey
    }, [t])

    const createLabel = useCallback(async (relativeName) => {
        const labelKey = (relativeName || '').trim().replace(/^\/+|\/+$/g, '')
        if (!labelKey) return null
        if (!isValidImapLabelKeyword(labelKey)) {
            window.alert(t('Label name contains characters not supported by IMAP keywords.'))
            return null
        }

        const mailboxName = applyMailboxNamespace(labelKey, labelNamespacePrefix)
        const created = await createMailbox(mailboxName)
        return created ? labelKey : null
    }, [createMailbox, labelNamespacePrefix, t])

    const toggleLabelsOptimistic = useCallback(async (keys, labelKey, shouldAdd) => {
        const label = (labelKey || '').trim()
        if (keys.length === 0 || !label) return false
        const failed = await queueMailActions(keys, queueAction, shouldAdd ? 'label_add' : 'label_remove', { label })
        const successful = new Set(keys.filter((key) => !failed.includes(key)))
        const matches = (mail) => successful.has(mailKey(mail, selectedFolder))
        const update = (mail) => matches(mail) ? toggleMailLabelState(mail, label, shouldAdd) : mail
        const prune = !shouldAdd && listMode !== 'search' && isCurrentLabelMailbox(selectedFolder, label)
        setMails((prev) => prune ? prev.filter((mail) => !matches(mail)) : prev.map(update))
        setSelectedMail(update)
        setTabs((prev) => prev.map((tab) => tab.kind === 'mail' ? { ...tab, mail: update(tab.mail) } : tab))
        setMailItemMenu((prev) => prev ? { ...prev, mail: update(prev.mail) } : prev)
        if (prune) {
            setSelectedMailIds((prev) => new Set([...prev].filter((key) => !successful.has(key))))
        }
        if (failed.length > 0) window.alert(t('Could not queue {{count}} message actions.', { count: failed.length }))
        return failed.length === 0
    }, [listMode, queueAction, selectedFolder, setMails, setSelectedMail, setTabs, t])

    const createAndApplyLabel = useCallback(async (mailIds) => {
        const labelKey = await promptForNewLabelKey()
        if (!labelKey) return false
        const createdLabel = await createLabel(labelKey)
        if (!createdLabel) return false
        return toggleLabelsOptimistic(mailIds, createdLabel, true)
    }, [createLabel, promptForNewLabelKey, toggleLabelsOptimistic])

    const renderLabelChecklist = useCallback((targetMails, onToggleLabel, onCreateLabel, options = {}) => {
        const states = buildLabelSelectionStates(targetMails)
        const { className = '', style } = options

        return (
            <div
                className={`db-submenu-popover db-label-popover ${className}`.trim()}
                style={style}
                onWheel={(e) => e.stopPropagation()}
            >
                {states.length === 0 ? (
                    <div className="db-label-popover__empty">{t('No labels yet.')}</div>
                ) : (
                    states.map((option) => (
                        <button
                            key={option.labelKey}
                            type="button"
                            className={`db-label-popover__item ${option.state === 'checked' ? 'checked' : ''} ${option.state === 'indeterminate' ? 'indeterminate' : ''}`}
                            onClick={() => onToggleLabel(option.labelKey, option.state !== 'checked')}
                        >
                            <span className="db-label-popover__check">{option.state === 'checked' ? <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : (option.state === 'indeterminate' ? <img src="/img/icons/choice-unchoosen.svg" className="svg-icon-inline" /> : '')}</span>
                            <span className="db-label-popover__label">{option.labelLabel}</span>
                        </button>
                    ))
                )}
                <div className="db-submenu-popover__divider" />
                <button type="button" className="db-submenu-popover__item" onClick={onCreateLabel}>
                    <img src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Label')}
                </button>
            </div>
        )
    }, [t, buildLabelSelectionStates])

    const closeMailItemMenu = useCallback(() => {
        setMailItemMenu(null)
        setMailItemMoveMenuStyle(null)
        setMailItemLabelMenuStyle(null)
    }, [])

    const closeActionMenus = () => {
        setIsMoveMenuOpen(false)
        setIsLabelMenuOpen(false)
        setIsDownloadAsMenuOpen(false)
        closeMailItemMenu()
    }

    const resetBulkSelection = () => {
        setSelectedMailIds(new Set())
        setSelectMode(false)
        setLastSelectedMailId(null)
    }

    const resolveFolderDestination = (kind) => {
        // Prefer matching by SPECIAL-USE role so move targets are correct even
        // when the folder has a localised name (e.g. Gmail's "Çöp kutusu").
        const roleForKind = {
            Trash: 'trash',
            Spam: 'junk',
            Junk: 'junk',
            Archive: 'archive',
            Sent: 'sent',
            Drafts: 'drafts',
        }[kind]
        if (roleForKind) {
            const byRole = folders.find((folder) => mailboxRoles[folder] === roleForKind)
            if (byRole) return byRole
        }
        const match = folders.find((folder) => folderInfo(folder).label === kind)
        if (match) return match
        return kind
    }

    const perPageRef = useRef(null)
    const selectionMenuRef = useRef(null)
    const filterMenuRef = useRef(null)
    const sortMenuRef = useRef(null)
    const containerRef = useRef(null)
    const submenuScrollRef = useRef(null)
    const moveMenuRef = useRef(null)
    const labelMenuRef = useRef(null)
    const downloadAsMenuRef = useRef(null)
    const submenuMoreRef = useRef(null)
    const [submenuVisibleCount, setSubmenuVisibleCount] = useState(99)
    const importFileInputRef = useRef(null)
    const mailItemMenuRef = useRef(null)
    const isResizingFolder = useRef(false)
    const isResizingList = useRef(false)
    const mailToolbarRef = useRef(null)
    const isDraggingRef = useRef(false)
    const dragPreviewRef = useRef(null)
    const nextComposeWindowId = useRef(0)
    const nextImportedMailWindowId = useRef(0)

    useEffect(() => () => {
        if (dragPreviewRef.current) {
            dragPreviewRef.current.remove()
            dragPreviewRef.current = null
        }
    }, [])

    const createMailDragPreview = useCallback((count) => {
        const node = document.createElement('div')
        node.className = 'db-mail-drag-preview'
        node.textContent = count === 1 ? '1 mail' : `${count} mails`
        node.style.position = 'fixed'
        node.style.top = '-1000px'
        node.style.left = '-1000px'
        node.style.zIndex = '999999'
        node.style.pointerEvents = 'none'

        document.body.appendChild(node)
        return node
    }, [])

    const handleMailDragStart = useCallback((event, mail) => {
        if (!event?.dataTransfer || !mail?.id) return
        const draggedId = mailKey(mail, selectedFolder)
        const ids = (
            selectedMailIds.size > 0 && selectedMailIds.has(draggedId)
                ? Array.from(selectedMailIds)
                : [draggedId]
        )

        isDraggingRef.current = true
        setDragOverTarget(null)

        if (dragPreviewRef.current) {
            dragPreviewRef.current.remove()
            dragPreviewRef.current = null
        }

        try {
            if (typeof event.dataTransfer.setDragImage === 'function') {
                const preview = createMailDragPreview(ids.length)
                dragPreviewRef.current = preview
                event.dataTransfer.setDragImage(preview, 14, 14)
            }
        } catch (err) {
            console.debug('[DashboardPage] Failed to set drag image:', err)
        }

        try {
            event.dataTransfer.effectAllowed = 'copyMove'
        } catch (err) {
            console.debug('[DashboardPage] Failed to set drag effectAllowed:', err)
        }

        try {
            event.dataTransfer.setData(MAIL_IDS_DRAG_MIME, JSON.stringify({ ids }))
        } catch (err) {
            console.debug('[DashboardPage] Failed to set drag data:', err)
        }

    }, [createMailDragPreview, selectedFolder, selectedMailIds])

    const handleMailDragEnd = useCallback(() => {
        isDraggingRef.current = false
        setDragOverTarget(null)
        if (dragPreviewRef.current) {
            dragPreviewRef.current.remove()
            dragPreviewRef.current = null
        }
    }, [])

    const detachImportedMailToWindow = useCallback(async (mail, content) => {
        if (!accountId || !mail || !content) return
        try {
            nextImportedMailWindowId.current += 1
            const mailWindowLabel = `import-mail-${nextImportedMailWindowId.current}`
            const mailbox = mail?.mailbox || selectedFolder || 'Imported'
            const mailData = {
                mail,
                mailContent: content,
                accountId,
                accountEmail,
                mailbox,
                preferOffline: !canUseRemoteMail,
            }
            await invoke('open_mail_window', {
                label: mailWindowLabel,
                mailDataJson: JSON.stringify(mailData),
            })
            setImportPreview(null)
        } catch (error) {
            console.error('Failed to open imported mail window:', error)
        }
    }, [accountEmail, accountId, canUseRemoteMail, selectedFolder])

    const syncPopoverPosition = useCallback((
        menuRef,
        setStyle,
        estimatedWidth = 220,
        gapBelow = 6,
        horizontal = 'default',
    ) => {
        const node = menuRef.current
        if (!node) {
            setStyle(null)
            return
        }

        const rect = node.getBoundingClientRect()
        const pad = 12
        let left
        if (horizontal === 'underAnchor') {
            const w = estimatedWidth
            left = rect.left
            if (left + w > window.innerWidth - pad) {
                left = rect.right - w
            }
            if (left < pad) left = pad
            if (left + w > window.innerWidth - pad) {
                left = Math.max(pad, window.innerWidth - w - pad)
            }
        } else {
            left = Math.min(
                Math.max(pad, rect.left),
                Math.max(pad, window.innerWidth - estimatedWidth - pad),
            )
        }

        setStyle({
            left: `${left}px`,
            top: `${rect.bottom + gapBelow}px`,
        })
    }, [])

    const clampFloatingMenuPosition = useCallback((left, top, estimatedWidth = 220, estimatedHeight = 320) => ({
        left: `${Math.min(
            Math.max(12, left),
            Math.max(12, window.innerWidth - estimatedWidth - 12),
        )}px`,
        top: `${Math.min(
            Math.max(12, top),
            Math.max(12, window.innerHeight - estimatedHeight - 12),
        )}px`,
    }), [])

    const openMailItemMenuAt = useCallback((mail, left, top) => {
        setMailItemMoveMenuStyle(null)
        setMailItemLabelMenuStyle(null)
        setMailItemMenu({
            mail,
            moveMenuOpen: false,
            labelMenuOpen: false,
            style: clampFloatingMenuPosition(left, top, 240, 420),
        })
    }, [clampFloatingMenuPosition])

    const openMailItemMenuFromButton = useCallback((event, mail) => {
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        openMailItemMenuAt(mail, rect.right - 220, rect.top)
    }, [openMailItemMenuAt])

    const openMailItemMenuFromContext = useCallback((event, mail) => {
        event.preventDefault()
        event.stopPropagation()
        openMailItemMenuAt(mail, event.clientX, event.clientY)
    }, [openMailItemMenuAt])

    useLayoutEffect(() => {
        if (!mailItemMenu?.mail || !mailItemMenuRef.current) return
        const raf = window.requestAnimationFrame(() => {
            const node = mailItemMenuRef.current?.querySelector?.('.db-submenu-popover.db-mail-item-menu')
            if (!node) return
            const rect = node.getBoundingClientRect()
            const current = mailItemMenu?.style || {}
            const left = Number.parseFloat(current.left) || rect.left
            const top = Number.parseFloat(current.top) || rect.top
            const width = Math.max(200, Math.ceil(rect.width || 240))
            const height = Math.max(160, Math.ceil(rect.height || 420))
            const nextStyle = clampFloatingMenuPosition(left, top, width, height)
            if (nextStyle.left !== current.left || nextStyle.top !== current.top) {
                setMailItemMenu((prev) => (prev ? { ...prev, style: nextStyle } : prev))
            }
        })
        return () => window.cancelAnimationFrame(raf)
        // mailItemMenu?.style is read but deliberately not a dependency: this
        // effect writes that same style back, so listing it would re-trigger the
        // measurement on every clamp.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [clampFloatingMenuPosition, mailItemMenu?.labelMenuOpen, mailItemMenu?.mail, mailItemMenu?.moveMenuOpen])

    const toggleMailItemMoveMenu = useCallback((event) => {
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        setMailItemMoveMenuStyle(clampFloatingMenuPosition(rect.right + 6, rect.top, 240, 320))
        setMailItemLabelMenuStyle(null)
        setMailItemMenu((prev) => {
            if (!prev) return prev
            return { ...prev, moveMenuOpen: !prev.moveMenuOpen, labelMenuOpen: false }
        })
    }, [clampFloatingMenuPosition])

    const toggleMailItemLabelMenu = useCallback((event) => {
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        setMailItemLabelMenuStyle(clampFloatingMenuPosition(rect.right + 6, rect.top, 260, 320))
        setMailItemMoveMenuStyle(null)
        setMailItemMenu((prev) => {
            if (!prev) return prev
            return { ...prev, moveMenuOpen: false, labelMenuOpen: !prev.labelMenuOpen }
        })
    }, [clampFloatingMenuPosition])

    const recomputeMinListWidth = useCallback(() => {
        const el = mailToolbarRef.current
        if (!el) return

        const rect = el.getBoundingClientRect()
        const style = window.getComputedStyle(el)
        const padRight = parseFloat(style.paddingRight) || 0

        let maxRight = 0
        for (const child of Array.from(el.children)) {
            const cr = child.getBoundingClientRect()
            maxRight = Math.max(maxRight, cr.right - rect.left)
        }

        const needed = Math.ceil(maxRight + padRight + 2)
        setMinListWidth((prev) => (prev === needed ? prev : needed))
        setListWidth((prev) => (prev < needed ? needed : prev))
    }, [])

    const tabIframeRefs = useRef({})
    const pendingTabLoadsRef = useRef(new Set())

    const loadMailTabContent = async (tabId, mail, mailbox) => {
        if (pendingTabLoadsRef.current.has(tabId)) return
        pendingTabLoadsRef.current.add(tabId)
        setTabContents((prev) => {
            const next = { ...prev }
            delete next[tabId]
            return next
        })

        let content = null
        try {
            content = await fetchMessageContent(accountId, mail, mailbox, canUseRemoteMail)
        } catch (error) {
            console.error('Failed to load tab message:', error)
        }
        if (!pendingTabLoadsRef.current.delete(tabId)) return
        setTabContents((prev) => ({ ...prev, [tabId]: content }))
        if (!content) return
        void prefetchInlineAssets(mail.id, mailbox, mail.uid_validity).then((html) => {
            if (!html) return
            setTabContents((prev) => prev[tabId] === content
                ? { ...prev, [tabId]: { ...content, html_body: html } }
                : prev)
        })
    }

    const openMailInTab = async (mail, existingContent) => {
        const mailbox = mail?.mailbox || selectedFolder || 'INBOX'
        const isDraftMailbox = mailboxRoles[mailbox] === 'drafts' || folderInfo(mailbox).label === 'Drafts'
        if (isDraftMailbox) {
            const content = existingContent || await loadMailContentForDraft(mail)
            if (!content) {
                window.alert(t('Could not load the saved draft.'))
                return
            }
            await openComposeInTab({
                source: 'draft',
                draft: hydrateComposeDraftFromSavedMail(mail, content),
            }, 'draft')
            return
        }

        nextTabId.current += 1
        const tabId = `tab-${nextTabId.current}`

        // Create + activate the tab immediately so the user doesn't just see the main view ("anasayfa")
        setTabs((prev) => [...prev, { id: tabId, kind: 'mail', mail: { ...mail, mailbox }, mailbox }])
        setActiveTabId(tabId)
        setSelectedMail(null)
        setMailContent(null)

        if (existingContent) {
            setTabContents((prev) => ({ ...prev, [tabId]: existingContent }))
        } else {
            await loadMailTabContent(tabId, mail, mailbox)
        }
    }

    const openImportedMailInTab = useCallback((mail, content) => {
        if (!mail || !content) return
        nextTabId.current += 1
        const tabId = `tab-${nextTabId.current}`
        const mailbox = mail?.mailbox || 'Imported'
        setTabs((prev) => [...prev, { id: tabId, kind: 'mail', mail: { ...mail, mailbox }, mailbox }])
        setTabContents((prev) => ({ ...prev, [tabId]: content }))
        setActiveTabId(tabId)
        setSelectedMail(null)
        setMailContent(null)
        setInlineComposeSession(null)
        setImportPreview(null)
    }, [nextTabId, setActiveTabId, setInlineComposeSession, setMailContent, setSelectedMail, setTabContents, setTabs])

    // Handle `.eml`/`.msg` files opened via OS file association. Reads the file
    // through the Rust `read_eml_file` command, runs it through the same import
    // parser the manual importer uses, and opens the result in a new tab. Drains
    // any files queued before an account was active (cold start).
    useEffect(() => {
        if (!accountId) return undefined
        const unsubscribe = subscribeEml(async (filePath) => {
            try {
                const base64 = await invoke('read_eml_file', { path: filePath })
                const binary = atob(base64)
                const bytes = new Uint8Array(binary.length)
                for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)

                const kind = filePath.toLowerCase().endsWith('.msg') ? 'msg' : 'eml'
                const endpoint = `/api/mail/${accountId}/import-preview?kind=${encodeURIComponent(kind)}`
                const res = await apiFetch(endpoint, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: bytes,
                })
                if (!res.ok) {
                    const text = await res.text().catch(() => '')
                    throw new Error(text || t('Import failed.'))
                }
                const data = await res.json()
                if (data?.mail && data?.content) {
                    openImportedMailInTab(data.mail, data.content)
                }
            } catch (error) {
                console.error('Failed to open associated mail file:', error)
                const detail = typeof error === 'string' ? error : error?.message
                window.alert(detail ? t('Failed to open the mail file: {{detail}}', { detail: t(detail) }) : t('Failed to open the mail file.'))
            }
        })
        return unsubscribe
    }, [accountId, openImportedMailInTab, t])

    const handleOpenActionMailInTab = async () => {
        if (!canOpenActionMail) return
        const mail = actionableMails[0]
        const existingContent = sameMail(selectedMail, mail, selectedFolder) ? mailContent : null
        await openMailInTab(mail, existingContent)
        closeActionMenus()
    }

    const handleOpenActionMailInWindow = async () => {
        if (!canOpenActionMail) return
        const mail = actionableMails[0]
        await detachMailToWindowFromList({ stopPropagation: () => {} }, mail)
        closeActionMenus()
    }

    const closeTab = (e, tabId) => {
        e.stopPropagation()
        pendingTabLoadsRef.current.delete(tabId)
        const tab = tabs.find((item) => item.id === tabId)
        if (tab?.linkedPanel) {
            closeComposeTab(tabId)
            return
        }
        if (tab?.kind === 'compose') {
            requestComposeExit({
                target: { type: 'tab', id: tabId, source: tab.source },
                draft: tab.draft,
                baselineDraft: tab.baselineDraft,
                intent: 'discard',
            })
            return
        }
        setTabs(prev => {
            const remaining = prev.filter(t => t.id !== tabId)
            return remaining
        })
        setTabContents(prev => { const n = { ...prev }; delete n[tabId]; return n })
        if (activeTabId === tabId) setActiveTabId(null)
    }

    useEffect(() => {
        if (!activeTabId) return
        const ref = tabIframeRefs.current[activeTabId]
        const content = tabContents[activeTabId]
        if (ref && content?.html_body) {
            const doc = ref.contentDocument
            doc.open()
            doc.write(sanitizeMailHtml(content.html_body, getMailSanitizeOptions(accountId, t)))
            doc.close()
            resizeIframeToContent(ref)
            window.setTimeout(() => resizeIframeToContent(ref), 50)
            window.setTimeout(() => resizeIframeToContent(ref), 250)
            const images = Array.from(doc?.images || [])
            images.forEach((img) => {
                if (!img) return
                if (img.complete && img.naturalWidth > 0) return
                img.addEventListener('load', () => resizeIframeToContent(ref), { once: true })
                img.addEventListener('error', () => resizeIframeToContent(ref), { once: true })
            })
            return installIframeLinkInterceptor(ref, onExternalLink)
        }
    }, [activeTabId, tabContents, accountId, onExternalLink, t])

    useEffect(() => {
        const handleClickOutside = (e) => {
            if (perPageRef.current && !perPageRef.current.contains(e.target)) {
                setIsPerPageOpen(false)
            }
            if (selectionMenuRef.current && !selectionMenuRef.current.contains(e.target)) {
                setIsSelectionMenuOpen(false)
            }
            if (filterMenuRef.current && !filterMenuRef.current.contains(e.target)) {
                setIsFilterMenuOpen(false)
            }
            if (sortMenuRef.current && !sortMenuRef.current.contains(e.target)) {
                setIsSortMenuOpen(false)
            }
            if (moveMenuRef.current && !moveMenuRef.current.contains(e.target)) {
                setIsMoveMenuOpen(false)
            }
            if (labelMenuRef.current && !labelMenuRef.current.contains(e.target)) {
                setIsLabelMenuOpen(false)
            }
            if (downloadAsMenuRef.current && !downloadAsMenuRef.current.contains(e.target)) {
                setIsDownloadAsMenuOpen(false)
            }
            if (mailItemMenuRef.current && !mailItemMenuRef.current.contains(e.target)) {
                closeMailItemMenu()
            }
            if (folderContextMenuRef.current && !folderContextMenuRef.current.contains(e.target)) {
                setFolderContextMenu(null)
            }
        }
        document.addEventListener('mousedown', handleClickOutside)
        return () => document.removeEventListener('mousedown', handleClickOutside)
    }, [closeMailItemMenu])

    useEffect(() => {
        const sync = () => {
            if (isMoveMenuOpen) {
                syncPopoverPosition(moveMenuRef, setMovePopoverStyle, 220)
            }
            if (isLabelMenuOpen) {
                syncPopoverPosition(labelMenuRef, setLabelPopoverStyle, 260)
            }
            if (isDownloadAsMenuOpen) {
                syncPopoverPosition(downloadAsMenuRef, setDownloadAsPopoverStyle, 240, 6, 'underAnchor')
            }
        }

        if (!isMoveMenuOpen && !isLabelMenuOpen && !isDownloadAsMenuOpen) {
            setMovePopoverStyle(null)
            setLabelPopoverStyle(null)
            setDownloadAsPopoverStyle(null)
            return
        }

        const frameId = window.requestAnimationFrame(sync)
        const scrollNode = submenuScrollRef.current

        window.addEventListener('resize', sync)
        window.addEventListener('scroll', sync, true)
        scrollNode?.addEventListener('scroll', sync)

        return () => {
            window.cancelAnimationFrame(frameId)
            window.removeEventListener('resize', sync)
            window.removeEventListener('scroll', sync, true)
            scrollNode?.removeEventListener('scroll', sync)
        }
    }, [activeRibbonTab, activeTabId, isDownloadAsMenuOpen, isLabelMenuOpen, isMoveMenuOpen, syncPopoverPosition])

    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !shortcutsBlocked && !isMailFullscreen && !composeExitPrompt) {
                if (folderContextMenu) {
                    setFolderContextMenu(null)
                    return
                }
                if (mailItemMenu) {
                    closeMailItemMenu()
                    return
                }
                if (isFilterMenuOpen) {
                    setIsFilterMenuOpen(false)
                    return
                }
                if (isLabelMenuOpen) {
                    setIsLabelMenuOpen(false)
                    return
                }
                if (isMoveMenuOpen) {
                    setIsMoveMenuOpen(false)
                    return
                }
                if (isSelectionMenuOpen) {
                    setIsSelectionMenuOpen(false)
                    return
                }
                if (isSortMenuOpen) {
                    setIsSortMenuOpen(false)
                    return
                }
                if (selectMode) {
                    setSelectMode(false)
                    setSelectedMailIds(new Set())
                    return
                }
                if (selectedMail) {
                    setMailContent(null)
                    setSelectedMail(null)
                    return
                }
            }  
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [shortcutsBlocked, isMailFullscreen, composeExitPrompt, closeMailItemMenu, isFilterMenuOpen, isLabelMenuOpen, isMoveMenuOpen, isSelectionMenuOpen, isSortMenuOpen, mailItemMenu, selectMode, selectedMail, setMailContent, setSelectedMail])

    useEffect(() => {
        if (!mailItemMenu) return
        const closeOnViewportChange = () => closeMailItemMenu()
        window.addEventListener('resize', closeOnViewportChange)
        window.addEventListener('scroll', closeOnViewportChange, true)
        return () => {
            window.removeEventListener('resize', closeOnViewportChange)
            window.removeEventListener('scroll', closeOnViewportChange, true)
        }
    }, [closeMailItemMenu, mailItemMenu])

    useEffect(() => {
        if (sortBy === 'importance') {
            setSortBy('date')
        }
    }, [sortBy])

    useEffect(() => {
        setCurrentPage(1)
    }, [activeFilter, sortBy, sortDirection, setCurrentPage])

    useEffect(() => {
        if (currentPage > filteredMaxPage) {
            setCurrentPage(filteredMaxPage)
        }
    }, [currentPage, filteredMaxPage, setCurrentPage])

    useEffect(() => {
        if (!selectedMessageKey) return
        if (threadedEnabled && selectedThreadGlobalIndex >= 0) {
            setCurrentPage(selectedThreadPage)
        } else if (!threadedEnabled && selectedGlobalIndex >= 0) {
            setCurrentPage(selectedPage)
        }
    }, [
        selectedGlobalIndex,
        selectedMessageKey,
        selectedPage,
        selectedThreadGlobalIndex,
        selectedThreadPage,
        setCurrentPage,
        threadedEnabled,
    ])

    useEffect(() => {
        const handleMouseMove = (e) => {
            if (isResizingFolder.current) {

                const newWidth = Math.max(160, Math.min(500, e.clientX - appMenuLeftPad))
                setFolderWidth(newWidth)
            } else if (isResizingList.current) {
                const newWidth = Math.max(minListWidth, Math.min(900, e.clientX - appMenuLeftPad - folderWidth))
                setListWidth(newWidth)
            }
        }
        const handleMouseUp = () => {
            isResizingFolder.current = false
            isResizingList.current = false
            document.body.classList.remove('resizing')
        }
        document.addEventListener('mousemove', handleMouseMove)
        document.addEventListener('mouseup', handleMouseUp)
        return () => {
            document.removeEventListener('mousemove', handleMouseMove)
            document.removeEventListener('mouseup', handleMouseUp)
        }
    }, [folderWidth, minListWidth, appMenuLeftPad])

    useEffect(() => {
        const el = mailToolbarRef.current
        if (!el || typeof ResizeObserver === 'undefined') return

        const frame = window.requestAnimationFrame(recomputeMinListWidth)
        const ro = new ResizeObserver(() => {
            window.requestAnimationFrame(recomputeMinListWidth)
        })
        ro.observe(el)
        return () => {
            window.cancelAnimationFrame(frame)
            ro.disconnect()
        }
    }, [recomputeMinListWidth])

    useEffect(() => {
        const frame = window.requestAnimationFrame(recomputeMinListWidth)
        return () => window.cancelAnimationFrame(frame)
    }, [recomputeMinListWidth, isMailFullscreen, displayCols])

    // Auto-close folder overlay in narrow mode when user selects a folder
    useEffect(() => {
        setOverlayPanel(null)
    }, [selectedFolder])

    // Auto-collapse panels based on container width
    useLayoutEffect(() => {
        const el = containerRef.current
        if (!el || typeof ResizeObserver === 'undefined') return

        const MIN_CONTENT = 480 // minimum px for mail content to be comfortably visible
        const SIDEBAR_WIDTH = 48 * 3 // 3 icon bars on left

        const compute = () => {
            const available = el.offsetWidth
            const needsForFull = folderWidth + listWidth + MIN_CONTENT
            const needsForMedium = listWidth + MIN_CONTENT

            if (available >= needsForFull) {
                // Full mode: show everything
                setLayoutMode('full')
                setOverlayPanel(null)
                if (!userClosedFolders.current) setFoldersHidden(false)
                if (!userClosedMails.current) setMailsHidden(false)
            } else if (available >= needsForMedium) {
                // Medium mode: hide folders, show mail list normally
                setLayoutMode('medium')
                setOverlayPanel(null)
                setFoldersHidden(true)
                if (!userClosedMails.current) setMailsHidden(false)
            } else {
                // Narrow mode: hide both, use overlay
                setLayoutMode('narrow')
                setFoldersHidden(true)
                setMailsHidden(true)
            }
        }

        const ro = new ResizeObserver(compute)
        ro.observe(el)
        compute()
        return () => ro.disconnect()
    }, [folderWidth, listWidth])

    const toggleMailSelected = (mailId) => {
        setSelectedMailIds((prev) => {
            const next = new Set(prev)
            if (next.has(mailId)) next.delete(mailId)
            else next.add(mailId)
            if (next.size === 0) {
                setTimeout(() => setSelectMode(false), 0)
            }
            return next
        })
    }

    const handleMailSelectionToggle = (event, mailId) => {
        event.stopPropagation()
        setSelectMode(true)

        if (event.shiftKey && lastSelectedMailId && lastSelectedMailId !== mailId) {
            const currentIndex = pagedSelectableMails.findIndex(mail => mailKey(mail, selectedFolder) === mailId)
            const lastIndex = pagedSelectableMails.findIndex(mail => mailKey(mail, selectedFolder) === lastSelectedMailId)

            if (currentIndex !== -1 && lastIndex !== -1) {
                const startIndex = Math.min(currentIndex, lastIndex)
                const endIndex = Math.max(currentIndex, lastIndex)
                const rangeIds = pagedSelectableMails.slice(startIndex, endIndex + 1).map(mail => mailKey(mail, selectedFolder))

                setSelectedMailIds(prev => {
                    const next = new Set(prev)
                    rangeIds.forEach(id => next.add(id))
                    return next
                })
                setLastSelectedMailId(mailId)
                return
            }
        }

        toggleMailSelected(mailId)
        setLastSelectedMailId(mailId)
    }

    const applyBulkSelection = useCallback((scope) => {
        const nextSelectedIds = visibleMails
            .filter((mail) => {
                if (scope === 'read') return mail.seen === true
                if (scope === 'unread') return mail.seen !== true
                return true
            })
            .map((mail) => mailKey(mail, selectedFolder))

        setSelectedMailIds(new Set(nextSelectedIds))
        setSelectMode(nextSelectedIds.length > 0)
        setLastSelectedMailId(nextSelectedIds.length > 0 ? nextSelectedIds[nextSelectedIds.length - 1] : null)
        setIsSelectionMenuOpen(false)
    }, [selectedFolder, visibleMails])

    const buildTree = useCallback((list, namespaceRoots = []) => {
        const tree = []
        const normalizedNamespaceRoots = namespaceRoots.map((root) => root.toLowerCase())

        list.forEach((path) => {
            const rawParts = path.split('/').filter(Boolean)
            if (rawParts.length === 0) return

            const startsWithNamespace = normalizedNamespaceRoots.includes(rawParts[0].toLowerCase())
            const parts = startsWithNamespace ? rawParts.slice(1) : rawParts
            const rawStartIndex = rawParts.length - parts.length
            if (parts.length === 0) return

            let currentLevel = tree
            parts.forEach((part, index) => {
                const fullPath = rawParts.slice(0, rawStartIndex + index + 1).join('/')
                let existing = currentLevel.find((item) => item.fullPath === fullPath)
                if (!existing) {
                    existing = {
                        name: part,
                        fullPath,
                        children: [],
                    }
                    currentLevel.push(existing)
                }
                currentLevel = existing.children
            })
        })

        const sortFn = (a, b) => {
            let mailboxOrder = []
            let labelOrder = []
            try {
                if (accountForm.mailbox_order) mailboxOrder = JSON.parse(accountForm.mailbox_order)
            } catch {
                mailboxOrder = []
            }
            try {
                if (accountForm.label_order) labelOrder = JSON.parse(accountForm.label_order)
            } catch {
                labelOrder = []
            }

            const isLabel = isLabelMailbox(a.fullPath) || isLabelMailbox(b.fullPath)
            const currentOrder = isLabel ? labelOrder : mailboxOrder

            if (currentOrder.length > 0) {
                const ia = indexInOrderIgnoreCase(currentOrder, a.fullPath)
                const ib = indexInOrderIgnoreCase(currentOrder, b.fullPath)

                if (ia !== -1 && ib !== -1) return ia - ib
                if (ia !== -1) return -1
                if (ib !== -1) return 1
            }

            // Prefer the server-provided role for ordering; fall back to the
            // name-based heuristic for folders without a SPECIAL-USE role.
            const roleA = mailboxRoles[a.fullPath]
            const roleB = mailboxRoles[b.fullPath]
            const pa = (roleA && ROLE_SIDEBAR_PRIORITY[roleA] !== undefined)
                ? ROLE_SIDEBAR_PRIORITY[roleA]
                : defaultMailboxSidebarPriority(a.name)
            const pb = (roleB && ROLE_SIDEBAR_PRIORITY[roleB] !== undefined)
                ? ROLE_SIDEBAR_PRIORITY[roleB]
                : defaultMailboxSidebarPriority(b.name)
            if (pa !== pb) return pa - pb
            return a.name.localeCompare(b.name)
        }

        const sortTree = (nodes) => {
            nodes.sort(sortFn)
            nodes.forEach(node => {
                if (node.children.length > 0) sortTree(node.children)
            })
        }

        sortTree(tree)
        return tree
    }, [accountForm, mailboxRoles])

    const toggleExpand = (e, path) => {
        e.stopPropagation()
        setExpandedFolders(prev =>
            prev.includes(path) ? prev.filter(p => p !== path) : [...prev, path]
        )
    }

    const folderMailboxes = useMemo(
        () => folders.filter((mailbox) => (
            !isLabelMailbox(mailbox)
            && !isMailboxSectionRoot(mailbox)
            && !noselectMailboxes.includes(mailbox)
        )),
        [folders, noselectMailboxes],
    )
    // Treat non-selectable containers (e.g. Gmail's "[Gmail]") as namespace
    // roots so their children are lifted to the top level instead of being
    // buried under an unusable parent, matching how native clients present them.
    const mailboxDisplayKey = `mailbox_display_${accountId}`
    const [mailboxDisplay, setMailboxDisplay] = useState(null)
    const displayPreferences = useMemo(() => {
        if (mailboxDisplay?.key === mailboxDisplayKey) return mailboxDisplay.value
        try {
            return JSON.parse(localStorage.getItem(mailboxDisplayKey) || '{}') || {}
        } catch {
            return {}
        }
    }, [mailboxDisplay, mailboxDisplayKey])
    const hiddenFolders = Array.isArray(displayPreferences.hidden) ? displayPreferences.hidden : []
    const labelColors = displayPreferences.colors || {}
    const updateDisplayPreferences = (patch) => {
        const value = { ...displayPreferences, ...patch }
        try {
            localStorage.setItem(mailboxDisplayKey, JSON.stringify(value))
            setMailboxDisplay({ key: mailboxDisplayKey, value })
        } catch {
            window.alert(t('Could not save mailbox preferences.'))
        }
    }
    const folderIsInside = (path, parent) => path === parent || path.startsWith(`${parent}/`)
    const folderTree = buildTree(
        folderMailboxes.filter((folder) => !hiddenFolders.some((parent) => folderIsInside(folder, parent))),
        ['Folders', ...noselectMailboxes],
    )
    const labelTree = buildTree(labels, LABEL_NAMESPACE_ROOTS)
    const getLabelColor = (label) => {
        const color = labelColors[stripLabelMailboxNamespace(label).toLowerCase()]
        return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined
    }
    const renderMailboxDisplaySettings = () => (
        <details className="db-mailbox-display">
            <summary>{t('Folder visibility and label colors')}</summary>
            {folderMailboxes.filter((folder) => folder.toUpperCase() !== 'INBOX' && mailboxRoles[folder] !== 'inbox').map((folder) => (
                <label key={folder}>
                    <input type="checkbox" checked={!hiddenFolders.includes(folder)} onChange={(event) => {
                        const visible = event.target.checked
                        updateDisplayPreferences({
                            hidden: visible ? hiddenFolders.filter((path) => path !== folder) : [...hiddenFolders, folder],
                        })
                        if (!visible && folderIsInside(selectedFolder, folder)) {
                            if (onSelectFolder) onSelectFolder('INBOX')
                            else setSelectedFolder('INBOX')
                        }
                    }} />
                    {folder}
                </label>
            ))}
            {!!activeSnoozes.length && (
                <div className="db-snoozed-messages">
                    <strong>{t('Snoozed messages')}</strong>
                    {activeSnoozes.map((entry) => (
                        <div key={entry.key}>
                            <span>{entry.subject || t('(no subject)')} · {new Date(entry.until).toLocaleString()}</span>
                            <button type="button" onClick={() => void endSnooze(entry.key)}>
                                {t('End snooze')}
                            </button>
                        </div>
                    ))}
                </div>
            )}
            {labels.map((mailbox) => {
                const label = stripLabelMailboxNamespace(mailbox)
                const key = label.toLowerCase()
                const color = getLabelColor(label)
                return (
                    <div className="db-mailbox-display__color" key={mailbox}>
                        <label>
                            <input type="color" value={color || '#5f72a3'} onChange={(event) => {
                                updateDisplayPreferences({ colors: { ...labelColors, [key]: event.target.value } })
                            }} />
                            {label}
                        </label>
                        {color && <button type="button" onClick={() => {
                            const colors = { ...labelColors }
                            delete colors[key]
                            updateDisplayPreferences({ colors })
                        }}>{t('Reset')}</button>}
                    </div>
                )
            })}
        </details>
    )

    const renderFolderCountBadges = (fullPath) => {
        if (!mailboxCountDisplayMode || mailboxCountDisplayMode === 'none') return null
        const raw = mailboxCounts?.[fullPath]
        if (!raw || typeof raw !== 'object') return null
        const unread = Number(raw.unread) || 0
        const total = Number(raw.total) || 0
        const showUnread = mailboxCountDisplayMode === 'unread_only' || mailboxCountDisplayMode === 'both'
        const showTotal = mailboxCountDisplayMode === 'total_only' || mailboxCountDisplayMode === 'both'
        if (!showUnread && !showTotal) return null
        return (
            <span className="db-folder-counts">
                {showUnread && (
                    <span className="db-folder-count-pill db-folder-count-pill--unread" title={t('Unread')}>
                        {unread}
                    </span>
                )}
                {showTotal && (
                    <span className="db-folder-count-pill db-folder-count-pill--total" title={t('Total')}>
                        {total}
                    </span>
                )}
            </span>
        )
    }

    const renderFolderItem = (node, depth = 0) => {
        const info = folderInfo(node.fullPath, mailboxRoles[node.fullPath], t)
        const isSelected = listMode !== 'search' && selectedFolder === node.fullPath
        const isExpanded = expandedFolders.includes(node.fullPath)
        const hasChildren = node.children.length > 0
        const labelKey = isLabelMailbox(node.fullPath) ? stripLabelMailboxNamespace(node.fullPath) : ''
        const isDroppableLabel = Boolean(labelKey)
        const isDroppableFolder = isMoveTargetMailbox(node.fullPath)
        const isDroppable = isDroppableLabel || isDroppableFolder

        return (
            <div key={node.fullPath} className="db-folder-node">
                <li className={`db-folder-item ${isSelected ? 'selected' : ''}`} style={{ paddingLeft: `${depth * 12}px` }}>
                    <div
                        className={`db-folder-item-content${isDroppable ? ' dnd-target' : ''}${dragOverTarget === node.fullPath ? ' dnd-over' : ''}`}
                        onClick={() => (onSelectFolder ? onSelectFolder(node.fullPath) : setSelectedFolder(node.fullPath))}
                        onContextMenu={(event) => {
                            if (node.isVirtual || isMailboxSectionRoot(node.fullPath)) return
                            event.preventDefault()
                            event.stopPropagation()
                            closeMailItemMenu()
                            setFolderContextMenu({
                                folder: node.fullPath,
                                style: clampFloatingMenuPosition(event.clientX, event.clientY, 210, 120),
                            })
                        }}
                        onDragEnter={isDroppable ? (e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            setDragOverTarget(node.fullPath)
                        } : undefined}
                        onDragOver={isDroppable ? (e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            try {
                                e.dataTransfer.dropEffect = isDroppableLabel ? 'copy' : 'move'
                            } catch (err) {
                                console.debug('[DashboardPage] Failed to set dropEffect:', err)
                            }
                            setDragOverTarget(node.fullPath)
                        } : undefined}
                        onDragLeave={isDroppable ? (e) => {
                            if (e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return
                            setDragOverTarget((prev) => (prev === node.fullPath ? null : prev))
                        } : undefined}
                        onDrop={isDroppable ? async (e) => {
                            e.preventDefault()
                            e.stopPropagation()

                            setDragOverTarget(null)

                            const validKeys = new Set(mails.map((mail) => mailKey(mail, selectedFolder)))
                            const ids = parseDraggedMailIds(e.dataTransfer).filter((key) => validKeys.has(key))
                            if (ids.length === 0) return

                            const isExactSelectionSet = selectedMailIds.size > 0
                                && selectedMailIds.size === ids.length
                                && ids.every((id) => selectedMailIds.has(id))

                            let ok = true
                            try {
                                if (isDroppableLabel) {
                                    ok = await toggleLabelsOptimistic(ids, labelKey, true)
                                } else if (isDroppableFolder) {
                                    await moveMailsOptimistic(ids, node.fullPath)
                                }
                            } catch {
                                ok = false
                            }

                            if (ok && isExactSelectionSet) {
                                resetBulkSelection()
                            }
                        } : undefined}
                    >
                        <div className="db-folder-item-main">
                            {hasChildren ? (
                                <span className={`db-folder-chevron ${isExpanded ? 'expanded' : ''}`} onClick={(e) => toggleExpand(e, node.fullPath)}>
                                    <img src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                </span>
                            ) : (
                                <span className="db-folder-chevron-placeholder" />
                            )}
                            <span className="db-folder-icon">{info.icon}</span>
                            {labelKey && getLabelColor(labelKey) && (
                                <span className="db-label-color-dot" style={{ backgroundColor: getLabelColor(labelKey) }} />
                            )}
                            <span className="db-folder-text">{info.label}</span>
                        </div>
                        {renderFolderCountBadges(node.fullPath)}
                    </div>
                </li>
                {hasChildren && isExpanded && (
                    <div className="db-folder-children">
                        {node.children.map(child => renderFolderItem(child, depth + 1))}
                    </div>
                )}
            </div>
        )
    }

    const renderFolderSection = (title, nodes, withDivider = false) => (
        <div className={`db-folder-section${withDivider ? ' db-folder-section--divided' : ''}`}>
            <div className="db-folder-section__header">
                <span>{title}</span>
                {title === t('Folders') && (
                    <button
                        type="button"
                        className="db-folder-add-btn"
                        onClick={async () => {
                            const name = await promptDialog(t('New folder name'))
                            if (!name) return
                            const mailboxName = applyMailboxNamespace(name, getMailboxNamespacePrefix(folders, ['Folders']))
                            await createMailbox(mailboxName)
                        }}
                        title={t('New folder')}
                    >
                        <img src="/img/icons/plus.svg" className="svg-icon-inline" />
                    </button>
                )}
                {(title === t('Labels') || title === 'Labels') && (
                    <button
                        type="button"
                        className="db-folder-add-btn"
                        onClick={async () => {
                            const labelKey = await promptForNewLabelKey()
                            if (!labelKey) return
                            await createLabel(labelKey)
                        }}
                        title={t('New label')}
                    >
                        <img src="/img/icons/plus.svg" className="svg-icon-inline" />
                    </button>
                )}
            </div>
            {nodes.map((node) => renderFolderItem(node))}
        </div>
    )

    const handleNewMail = async () => {
        const prefs = getComposeSettings(accountId)
        const selfEmail = accountEmail
        const ccSelf = autoCcRecipients(prefs, selfEmail)
        await openInlineCompose({
            source: 'new',
            draft: createEmptyComposeDraft({
                from: accountEmail || '',
                ...buildNewMailFields(prefs),
                ccRecipients: ccSelf,
                showCc: ccSelf.length > 0,
            }),
        })
    }

    const handleDeleteAction = async () => {
        if (!hasAnyActionMail) return
        await deleteMailsOptimistic(actionableMailIds)
        closeActionMenus()
        resetBulkSelection()
    }

    const handleMoveAction = async (destination) => {
        if (!hasAnyActionMail || !destination) return
        await moveMailsOptimistic(actionableMailIds, destination)
        closeActionMenus()
        resetBulkSelection()
    }

    const handleArchiveAction = async () => {
        if (!hasAnyActionMail) return
        await handleMoveAction(resolveFolderDestination('Archive'))
    }

    const handleBlockSenderAction = async (mail, actionType) => {
        if (!mail) return
        const mailsToProcess = Array.isArray(mail) ? mail : [mail]
        const sender = mailsToProcess[0]?.address?.trim()
        if (!sender) return
        const belongsToSender = (item) => item?.address?.trim().toLowerCase() === sender.toLowerCase()
        
        let targetFolder = null
        if (actionType === 'Spam') targetFolder = resolveFolderDestination('Spam')
        else if (actionType === 'Trash') targetFolder = resolveFolderDestination('Trash')
        else if (actionType === 'Archive') targetFolder = resolveFolderDestination('Archive')
        else if (actionType === 'Folder') {
            if (!blockSenderSelectedFolder) {
                alert('Please select a folder')
                return
            }
            targetFolder = blockSenderSelectedFolder
        }

        const action = actionType === 'Delete' ? 'delete' : 'move'

        try {
            const res = await apiFetch(`/api/offline/${accountId}/blocked-senders`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sender,
                    action_type: action,
                    target_folder: targetFolder,
                    apply_to_existing: blockSenderApplyExisting
                })
            })

            if (!res.ok) throw new Error(t('Failed to block sender'))

            if (blockSenderApplyExisting) {
                setMails((prev) => prev.filter((item) => !belongsToSender(item)))
                if (belongsToSender(selectedMail)) {
                    setSelectedMail(null)
                    setMailContent(null)
                }
            } else {
                const keys = mailsToProcess.filter(belongsToSender).map((item) => mailKey(item, selectedFolder))
                if (action === 'delete') deleteMailsOptimistic(keys)
                else moveMailsOptimistic(keys, targetFolder)
            }
            setBlockSenderApplyExisting(false)
            setBlockSenderSelectedFolder('')
            setBlockSenderModal(null)
        } catch (error) {
            console.error('Failed to block sender:', error)
            alert('Failed to block sender')
        }
    }

    const handleMoveToTrashAction = async () => {
        if (!hasAnyActionMail) return
        await handleMoveAction(resolveFolderDestination('Trash'))
    }

    const handleReadToggleAction = async () => {
        if (!hasAnyActionMail) return
        await setMailsSeenState(actionableMailIds, !allActionMailsSeen)
    }

    const handleLabelToggleAction = async (labelKey, shouldAdd) => {
        if (!hasAnyActionMail) return
        await toggleLabelsOptimistic(actionableMailIds, labelKey, shouldAdd)
    }

    const handleCreateLabelAction = async () => {
        if (!hasAnyActionMail) return
        await createAndApplyLabel(actionableMailIds)
    }

    const handleCreateFolderAndMove = async () => {
        if (!hasAnyActionMail) return
        const name = await promptDialog(t('New folder name'))
        if (!name) return
        const mailboxName = applyMailboxNamespace(name, getMailboxNamespacePrefix(folders, ['Folders']))
        const created = await createMailbox(mailboxName)
        if (created) {
            await handleMoveAction(mailboxName)
        }
    }

    const composeReplyDraft = async (mailList, replyMode = 'reply') => {
        const replyMails = Array.from(new Set((mailList || []).filter(Boolean)))
        if (replyMails.length === 0) return

        if (replyMails.length > 1) {
            const sourceFolder = selectedFolder || 'INBOX'
            const targets = await Promise.all(replyMails.map(async (mail) => {
                const mailbox = mail?.mailbox || sourceFolder
                const content = await loadMailContentForDraft(mail)
                const seed = await fetchReplySeed(mail)
                const replyToCandidates = parseComposeRecipients(seed?.reply_to || '')
                const replyTo = replyToCandidates[0]
                    || content?.from_address
                    || mail.address
                    || ''
                return {
                    uid: mail.id,
                    uidValidity: mail.uid_validity,
                    mailbox,
                    subject: content?.subject || mail.subject || '',
                    address: replyTo,
                    recipientTo: mail?.recipient_to || '',
                    cc: content?.cc || '',
                    date: content?.date || mail.date || '',
                    messageId: seed?.message_id || '',
                    references: seed?.references || '',
                    quote: buildQuotedMailBlock(mail, content),
                }
            }))

            composeDraft({
                format: 'plain',
                plainBody: '',
                htmlBody: '',
                attachments: [],
                bulkReplyTargets: targets,
                bulkReplyOptions: { mode: replyMode === 'reply_all' ? 'reply_all' : 'reply', includeQuote: true },
            }, 'reply')
            return
        }

        const mail = replyMails[0]
        const content = await loadMailContentForDraft(mail)
        const seed = await fetchReplySeed(mail)

        const selfEmail = accountEmail
        const replyToCandidates = parseComposeRecipients(seed?.reply_to || '')
        const replyToFallback = content?.from_address || mail.address || ''
        const replyTo = replyToCandidates[0] || replyToFallback
        const replyAllTo = dedupeEmails([
            ...(replyToCandidates.length > 0 ? replyToCandidates : [replyToFallback]),
            ...parseComposeRecipients(mail?.recipient_to || ''),
        ]).filter((addr) => addr.toLowerCase() !== (selfEmail || '').toLowerCase())
        const replyAllCc = dedupeEmails(parseComposeRecipients(content?.cc || '')).filter((addr) => (
            addr.toLowerCase() !== (selfEmail || '').toLowerCase()
            && !replyAllTo.some((existing) => existing.toLowerCase() === addr.toLowerCase())
        ))

        const headers = []
        if ((seed?.message_id || '').trim()) {
            headers.push({ name: 'In-Reply-To', value: seed.message_id.trim() })
            const refs = (seed?.references || '').trim()
            headers.push({ name: 'References', value: refs ? `${refs} ${seed.message_id.trim()}` : seed.message_id.trim() })
        }

        const prefs = getComposeSettings(accountId)
        const baseCc = replyMode === 'reply_all' ? replyAllCc : []
        const ccList = dedupeEmails([...baseCc, ...autoCcRecipients(prefs, selfEmail)])

        composeDraft({
            to: replyMode === 'reply_all' ? replyAllTo.join(', ') : replyTo,
            cc: ccList.join(', '),
            showCc: ccList.length > 0,
            subject: prefixSubject('Re:', content?.subject || mail.subject),
            plainBody: buildReplyPlainBody(buildQuotedMailBlock(mail, content), prefs),
            format: 'plain',
            htmlBody: '',
            extraHeaders: headers,
            replyContext: { uid: mail.id, uidValidity: mail.uid_validity, mailbox: mail?.mailbox || selectedFolder || 'INBOX' },
        }, 'reply')
    }

    const composeForwardDraft = async (mailList) => {
        const forwardMails = Array.from(new Set((mailList || []).filter(Boolean)))
        if (forwardMails.length === 0) return
        const sourceFolder = selectedFolder || 'INBOX'
        const forwardTargets = forwardMails.filter((mail) => mail.id).map((mail) => ({
            uid: mail.id,
            uidValidity: mail.uid_validity,
            mailbox: mail.mailbox || sourceFolder,
            from: mail.name ? `${mail.name} <${mail.address || ''}>`.trim() : (mail.address || '').trim(),
            subject: mail.subject || '',
            date: mail.date || '',
        }))
        if (forwardTargets.length === 0) return
        const defaultOptions = { subjectPrefix: 'Fwd:', forwardStyle: 'copy' }
        const prefs = getComposeSettings(accountId)
        const ccSelf = autoCcRecipients(prefs, accountEmail)

        composeDraft({
            to: '',
            cc: ccSelf.join(', '),
            bcc: '',
            showCc: ccSelf.length > 0,
            subject: '',
            plainBody: buildReplyPlainBody('', prefs),
            htmlBody: '',
            format: 'plain',
            attachments: [],
            forwardTargets,
            forwardOptions: defaultOptions,
        }, 'forward')
    }

    const handleReplyAction = async () => {
        if (!hasAnyActionMail) return
        await composeReplyDraft(actionableMails, 'reply')
    }


    const quickReplyRef = useRef(null)
    quickReplyRef.current = () => {
        const target = selectedMail || mails.find((mail) => !mail.seen && (mail.mailbox || selectedFolder).toUpperCase() === 'INBOX')
        if (target) void composeReplyDraft([target], 'reply')
        else window.alert(t('Select a message to reply to.'))
    }
    useEffect(() => {
        if (!quickReplyRequested) return
        setQuickReplyRequested(false)
        quickReplyRef.current?.()
    }, [quickReplyRequested, setQuickReplyRequested])


    const handleForwardAction = async () => {
        if (!hasAnyActionMail) return
        await composeForwardDraft(actionableMails)
    }

    // Cross-feature: turn the selected email into a calendar event or a task.
    const parseSenderEmail = (from) => {
        const bracket = /<([^>]+)>/.exec(from || '')
        if (bracket) return bracket[1].trim()
        const bare = /[\w.+-]+@[\w.-]+\.\w+/.exec(from || '')
        return bare ? bare[0] : ''
    }
    const parseSenderName = (from) => {
        const str = (from || '').trim()
        const lt = str.indexOf('<')
        return lt > 0 ? str.slice(0, lt).trim().replace(/^"|"$/g, '') : ''
    }
    const handleMailToCalendar = () => {
        const mail = actionableMails[0] || selectedMail
        if (!mail) return
        const email = parseSenderEmail(mail.from)
        requestNewEvent({
            title: mail.subject || '',
            attendees: email ? [{ name: parseSenderName(mail.from), email, status: '' }] : [],
        })
    }
    const handleMailToTask = () => {
        const mail = actionableMails[0] || selectedMail
        if (!mail) return
        requestNewTask({
            title: mail.subject || '',
            notes: mail.from ? `${t('From')}: ${mail.from}` : '',
        })
    }

    const handleMailItemMenuDelete = async () => {
        if (!mailItemMenu?.mail) return
        await deleteMailsOptimistic([mailKey(mailItemMenu.mail, selectedFolder)])
        closeMailItemMenu()
    }

    const handleMailItemMenuMove = async (destination) => {
        if (!mailItemMenu?.mail || !destination) return
        await moveMailsOptimistic([mailKey(mailItemMenu.mail, selectedFolder)], destination)
        closeMailItemMenu()
    }

    const handleMailItemMenuMoveToTrash = async () => {
        if (!mailItemMenu?.mail) return
        await handleMailItemMenuMove(resolveFolderDestination('Trash'))
    }

    const handleMailItemMenuArchive = async () => {
        if (!mailItemMenu?.mail) return
        await handleMailItemMenuMove(resolveFolderDestination('Archive'))
    }

    const handleMailItemMenuReply = async () => {
        if (!mailItemMenu?.mail) return
        await composeReplyDraft([mailItemMenu.mail])
        closeMailItemMenu()
    }

    const handleMailItemMenuForward = async () => {
        if (!mailItemMenu?.mail) return
        await composeForwardDraft([mailItemMenu.mail])
        closeMailItemMenu()
    }

    const handleMailItemMenuReadToggle = async () => {
        if (!mailItemMenu?.mail) return
        await setMailsSeenState([mailKey(mailItemMenu.mail, selectedFolder)], mailItemMenu.mail.seen !== true, mailItemMenu.mail.uid_validity ?? 0)
        closeMailItemMenu()
    }

    const handleMailItemMenuLabelToggle = async (labelKey, shouldAdd) => {
        if (!mailItemMenu?.mail) return
        await toggleLabelsOptimistic([mailKey(mailItemMenu.mail, selectedFolder)], labelKey, shouldAdd)
    }

    const handleMailItemMenuCreateLabel = async () => {
        if (!mailItemMenu?.mail) return
        await createAndApplyLabel([mailKey(mailItemMenu.mail, selectedFolder)])
    }

    const activeTab = tabs.find((tab) => tab.id === activeTabId) || null
    const activeTabContent = activeTab?.kind === 'mail' && activeTabId ? tabContents[activeTabId] : null
    const activeTabMail = activeTab?.kind === 'mail'
        ? (mails.find((mail) => sameMail(mail, activeTab.mail, selectedFolder)) || activeTab.mail)
        : null
    const activeComposeTab = activeTab?.kind === 'compose' && !activeTab.linkedPanel ? activeTab : null
    const linkedComposeTab = activeTab?.linkedPanel && inlineComposeSession?.draft.syncId === activeTab.draft.syncId
        ? activeTab : null
    const panelSyncId = inlineComposeSession?.draft.syncId
    useEffect(() => {
        const abandoned = tabs.filter((tab) => tab.linkedPanel && tab.draft.syncId !== panelSyncId)
        if (!abandoned.length) return
        const ids = new Set(abandoned.map((tab) => tab.id))
        setTabs((current) => current.filter((tab) => !ids.has(tab.id)))
        if (ids.has(activeTabId)) setActiveTabId(null)
    }, [activeTabId, panelSyncId, setActiveTabId, setTabs, tabs])
    // Rich-text formatting toolbar visibility: shown for compose tabs directly,
    // and for inline compose only when the "Format" ribbon tab is selected.
    const isComposingInline = (!activeTabId || Boolean(linkedComposeTab)) && !!inlineComposeSession
    const showComposeFormatTools = !!activeComposeTab || (isComposingInline && activeRibbonTab === 'format')
    const activeTabReadLabel = activeTabMail?.seen === true ? 'Unread' : 'Read'
    const fileActionsDisabled = !selectedMail || loadingContent || fileActionLoading !== ''
    const handleFolderMarkAllRead = async (folder) => {
        setFolderContextMenu(null)
        if (!accountId || !folder) return
        try {
            let folderMails = []
            if (folder === selectedFolder) {
                folderMails = mails
            } else {
                const res = await apiFetch(`/api/offline/${accountId}/local-list?mailbox=${encodeURIComponent(folder)}&page=1&per_page=500`, { cache: 'no-store' })
                if (res.ok) {
                    const data = await res.json()
                    folderMails = Array.isArray(data?.mails) ? data.mails : []
                }
            }
            const unreadKeys = folderMails
                .filter((mail) => mail.seen !== true)
                .map((mail) => mailKey(mail, folder))
            if (unreadKeys.length === 0) return
            await setMailsSeenState(unreadKeys, true, 0)
        } catch (err) {
            console.warn('[DashboardPage] Failed to mark all as read:', err)
        }
    }

    const handleEmptyFolder = async (folder, kind) => {
        setFolderContextMenu(null)
        if (!accountId || !folder) return
        const confirmMessage = kind === 'Trash'
            ? t('Permanently delete all messages in Trash?')
            : t('Permanently delete all messages in Spam?')
        if (!await confirmDialog(confirmMessage)) return
        try {
            let folderMails = []
            if (folder === selectedFolder) {
                folderMails = mails
            } else {
                const res = await apiFetch(`/api/offline/${accountId}/local-list?mailbox=${encodeURIComponent(folder)}&page=1&per_page=500`, { cache: 'no-store' })
                if (res.ok) {
                    const data = await res.json()
                    folderMails = Array.isArray(data?.mails) ? data.mails : []
                }
            }
            const keys = folderMails.map((mail) => mailKey(mail, folder))
            if (keys.length === 0) return
            await deleteMailsOptimistic(keys)
        } catch (err) {
            console.warn('[DashboardPage] Failed to empty folder:', err)
        }
    }

    const mailItemMenuMail = mailItemMenu?.mail
        ? (mails.find((mail) => sameMail(mail, mailItemMenu.mail, selectedFolder)) || mailItemMenu.mail)
        : null
    const mailItemReadLabel = mailItemMenuMail?.seen === true ? 'Mark as unread' : 'Mark as read'

    const getTabTitle = useCallback((tab) => {
        if (!tab) return ''
        if (tab.kind === 'compose') {
            return getComposeTitle(tab.linkedPanel && inlineComposeSession ? inlineComposeSession.draft : tab.draft)
        }
        return tab.mail?.subject || t('(No Subject)')
    }, [t, inlineComposeSession])

    const closeTabsForMailIds = (mailIds) => {
        const ids = new Set(mailIds)
        const affectedTabIds = tabs
            .filter((tab) => tab.kind === 'mail' && ids.has(mailKey(tab.mail, selectedFolder)))
            .map((tab) => tab.id)
        affectedTabIds.forEach((tabId) => pendingTabLoadsRef.current.delete(tabId))
        setTabs((prev) => prev.filter((tab) => tab.kind !== 'mail' || !ids.has(mailKey(tab.mail, selectedFolder))))
        setTabContents((prev) => {
            const next = { ...prev }
            affectedTabIds.forEach((tabId) => {
                if (tabId in next) {
                    delete next[tabId]
                }
            })
            return next
        })
        if (activeTabId && activeTab?.kind === 'mail' && ids.has(mailKey(activeTab.mail, selectedFolder))) {
            setActiveTabId(null)
        }
    }

    const handleActiveTabDeleteAction = async () => {
        if (!activeTabMail) return
        await deleteMailsOptimistic([mailKey(activeTabMail, selectedFolder)])
        closeTabsForMailIds([mailKey(activeTabMail, selectedFolder)])
        closeActionMenus()
    }

    const handleActiveTabMoveAction = async (destination) => {
        if (!activeTabMail || !destination) return
        await moveMailsOptimistic([mailKey(activeTabMail, selectedFolder)], destination)
        closeTabsForMailIds([mailKey(activeTabMail, selectedFolder)])
        closeActionMenus()
    }

    const handleActiveTabArchiveAction = async () => {
        if (!activeTabMail) return
        await handleActiveTabMoveAction(resolveFolderDestination('Archive'))
    }

    const handleActiveTabMoveToTrashAction = async () => {
        if (!activeTabMail) return
        await handleActiveTabMoveAction(resolveFolderDestination('Trash'))
    }

    const handleActiveTabReplyAction = async () => {
        if (!activeTabMail) return
        const mailbox = activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX'
        await composeReplyDraft([{ ...activeTabMail, mailbox }], 'reply')
    }


    const handleActiveTabForwardAction = async () => {
        if (!activeTabMail) return
        const mailbox = activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX'
        await composeForwardDraft([{ ...activeTabMail, mailbox }])
    }

    const handleActiveTabReadToggleAction = async () => {
        if (!activeTabMail) return
        const nextSeen = activeTabMail.seen !== true
        await setMailsSeenState([mailKey(activeTabMail, selectedFolder)], nextSeen, activeTabMail.uid_validity ?? 0)
    }

    const handleActiveTabLabelToggleAction = async (labelKey, shouldAdd) => {
        if (!activeTabMail) return
        await toggleLabelsOptimistic([mailKey(activeTabMail, selectedFolder)], labelKey, shouldAdd)
    }

    const handleActiveTabCreateLabelAction = async () => {
        if (!activeTabMail) return
        await createAndApplyLabel([mailKey(activeTabMail, selectedFolder)])
    }

    const handleCreateFolderAndMoveFromTab = async () => {
        if (!activeTabMail) return
        const name = await promptDialog(t('New folder name'))
        if (!name) return
        const mailboxName = applyMailboxNamespace(name, getMailboxNamespacePrefix(folders, ['Folders']))
        const created = await createMailbox(mailboxName)
        if (created) {
            await handleActiveTabMoveAction(mailboxName)
        }
    }

    const handleActiveComposeTabSend = async () => {
        if (!activeComposeTab) return
        enqueueDelayedSend({
            draft: activeComposeTab.draft,
            target: { type: 'tab', id: activeComposeTab.id, source: activeComposeTab.source },
        })
        closeActionMenus()
    }

    const handleActiveComposeTabDiscard = () => {
        if (!activeComposeTab) return
        requestComposeExit({
            target: { type: 'tab', id: activeComposeTab.id, source: activeComposeTab.source },
            draft: activeComposeTab.draft,
            baselineDraft: activeComposeTab.baselineDraft,
            intent: 'discard',
        })
        closeActionMenus()
    }

    const handleActiveComposeTabWindow = async () => {
        if (!activeComposeTab) return
        await openComposeWindow(activeComposeTab, activeComposeTab.source)
        closeActionMenus()
    }

    const updateInlineComposeDraft = useCallback((nextDraft) => {
        setInlineComposeSession((prev) => (
            prev
                ? {
                    ...prev,
                    draft: normalizeComposeDraft(
                        typeof nextDraft === 'function' ? nextDraft(prev.draft) : nextDraft,
                    ),
                }
                : prev
        ))
    }, [setInlineComposeSession])

    // Keep the latest inline compose session available to the auto-save timer
    // without restarting the interval on every keystroke.
    const inlineComposeSessionRef = useRef(null)
    inlineComposeSessionRef.current = inlineComposeSession
    const activeComposeTabRef = useRef(null)
    activeComposeTabRef.current = activeComposeTab

    const [recoveryStorageNotice, setRecoveryStorageNotice] = useState('')

    // Frequent local recovery is independent from the optional server autosave.
    useEffect(() => {
        const sessionId = inlineComposeSession?.id
        if (!sessionId || !accountId) return undefined
        const recoveryKey = `compose_recovery_${accountId}_inline`
        const timer = window.setInterval(() => {
            const session = inlineComposeSessionRef.current
            if (!session || !isComposeDraftDirty(session.draft)) return
            const result = persistDraftRecovery(recoveryKey, session.draft, () => {
                setRecoveryStorageNotice(t('Local draft recovery could not be saved (storage full or unavailable).'))
            })
            if (result.ok) setRecoveryStorageNotice('')
        }, 1500)
        return () => window.clearInterval(timer)
    }, [accountId, inlineComposeSession?.id, t])

    useEffect(() => {
        const tabId = activeComposeTab?.id
        if (!tabId || !accountId) return undefined
        const key = `compose_recovery_${accountId}_tab`
        const timer = window.setInterval(() => {
            const tab = activeComposeTabRef.current
            if (!tab || !isComposeDraftDirty(tab.draft)) return
            const result = persistDraftRecovery(key, tab.draft, () => {
                setRecoveryStorageNotice(t('Local draft recovery could not be saved (storage full or unavailable).'))
            })
            if (result.ok) setRecoveryStorageNotice('')
        }, 1500)
        return () => window.clearInterval(timer)
    }, [accountId, activeComposeTab?.id, t])

    // Periodically auto-save the active inline draft when enabled in settings.
    useEffect(() => {
        const seconds = getComposeSettings(accountId).autosaveSeconds
        if (!seconds || seconds <= 0) return undefined
        if (!inlineComposeSession) return undefined

        const sessionId = inlineComposeSession.id
        let lastSavedDraft = inlineComposeSession.baselineDraft || null
        let saving = false

        const timer = window.setInterval(async () => {
            const session = inlineComposeSessionRef.current
            if (!session || session.id !== sessionId || saving) return
            const draft = session.draft
            const changedFromBaseline = session.baselineDraft
                ? isComposeDraftModified(draft, session.baselineDraft)
                : isComposeDraftDirty(draft)
            if (!changedFromBaseline) return
            if (lastSavedDraft && !isComposeDraftModified(draft, lastSavedDraft)) return
            saving = true
            try {
                const savedIdentity = await saveComposeDraft(draft)
                lastSavedDraft = draft
                if (savedIdentity && inlineComposeSessionRef.current?.id === sessionId) {
                    updateInlineComposeDraft((prev) => ({ ...prev, ...savedIdentity }))
                }
            } catch (error) {
                console.error('Auto-save draft failed:', error)
            } finally {
                saving = false
            }
        }, seconds * 1000)

        return () => window.clearInterval(timer)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [accountId, inlineComposeSession?.id])

    const handleInlineComposeSend = async (draft) => {
        if (!inlineComposeSession) return
        return enqueueDelayedSend({
            draft: draft || inlineComposeSession.draft,
            target: { type: 'inline', id: inlineComposeSession.id, source: inlineComposeSession.source },
        })
    }

    const handleInlineComposeDiscard = useCallback(() => {
        if (!inlineComposeSession) return
        requestComposeExit({
            target: { type: 'inline', id: inlineComposeSession.id, source: inlineComposeSession.source },
            draft: inlineComposeSession.draft,
            baselineDraft: inlineComposeSession.baselineDraft,
            intent: 'discard',
        })
    }, [inlineComposeSession, requestComposeExit])

    /* ─── Global keyboard shortcut dispatch ───────────────────────── */
    // Map registry action ids to the handlers already defined above. Kept in a
    // ref updated every render so the keydown listener always calls the latest
    // closures without needing to re-subscribe.
    // MailSection handles the mail- and compose-scoped shortcuts (it owns those
    // handlers). Navigation/search/settings shortcuts are dispatched by the
    // outer DashboardPage, which owns that state.
    const handleManualRefresh = async () => {
        if (!backendReachable) return
        setIsSyncing(true)
        setIsManualRefreshing(true)
        try {
            if (networkOnline) {
                const ok = canUseRemoteMail || (await ensureImapConnected({ force: true }))
                if (ok) {
                    await syncMailsFromRemote(selectedFolder, currentPage, perPage)
                }
            }
            await loadMailsFromCache(selectedFolder, currentPage, perPage)
        } catch (err) {
            console.error('Error during refresh:', err)
        } finally {
            setIsSyncing(false)
            setIsManualRefreshing(false)
        }
    }
    const shortcutActionsRef = useRef({})
    shortcutActionsRef.current = {
        compose_new: () => { void handleNewMail() },
        reply: () => { void handleReplyAction() },
        reply_all: () => { if (hasAnyActionMail) void composeReplyDraft(actionableMails, 'reply_all') },
        forward: () => { void handleForwardAction() },
        delete: () => { void handleDeleteAction() },
        move_to_trash: () => { void handleMoveToTrashAction() },
        archive: () => { void handleArchiveAction() },
        mark_spam: () => { if (hasAnyActionMail) void handleMoveAction(resolveFolderDestination('Spam')) },
        toggle_read: () => { void handleReadToggleAction() },
        toggle_star: () => {
            if (!hasAnyActionMail) return
            const targetFlagged = !actionableMails.every((mail) => Boolean(mail?.flagged))
            actionableMails.forEach((mail) => { void setMailStar(mail, targetFlagged) })
        },
        select_all: () => {
            if (!Array.isArray(pagedSelectableMails) || pagedSelectableMails.length === 0) return
            setSelectedMailIds((prev) => {
                const allKeys = pagedSelectableMails.map((mail) => mailKey(mail, selectedFolder))
                const allSelected = allKeys.every((key) => prev.has(key))
                return allSelected ? new Set() : new Set(allKeys)
            })
        },
        next_mail: () => {
            if (!Array.isArray(visibleMails) || visibleMails.length === 0) return
            const currentKey = selectedMail ? mailKey(selectedMail, selectedFolder) : null
            const idx = currentKey ? visibleMails.findIndex((mail) => mailKey(mail, selectedFolder) === currentKey) : -1
            const nextIdx = idx < 0 ? 0 : Math.min(visibleMails.length - 1, idx + 1)
            const nextMail = visibleMails[nextIdx]
            if (nextMail) void openMailOrDraft(nextMail)
        },
        prev_mail: () => {
            if (!Array.isArray(visibleMails) || visibleMails.length === 0) return
            const currentKey = selectedMail ? mailKey(selectedMail, selectedFolder) : null
            const idx = currentKey ? visibleMails.findIndex((mail) => mailKey(mail, selectedFolder) === currentKey) : -1
            const prevIdx = idx <= 0 ? 0 : idx - 1
            const prevMail = visibleMails[prevIdx]
            if (prevMail) void openMailOrDraft(prevMail)
        },
        add_label: () => { void handleCreateLabelAction() },
        print: handlePrintMail,
        refresh: handleManualRefresh,
        // Cmd/Ctrl+W closes the focused mail tab; with no tab open it falls
        // through to the platform meaning of the shortcut and closes the window
        // itself — the browser-style behaviour of closing the last tab.
        close_tab: () => {
            if (activeTabId) closeTab({ stopPropagation() {} }, activeTabId)
            else void requestWindowClose()
        },
        toggle_fullscreen: () => toggleMailFullscreen(),
        compose_send: () => {
            if (activeComposeTab) void handleActiveComposeTabSend()
            else if (inlineComposeSession) void handleInlineComposeSend()
        },
        compose_save_draft: () => {
            const draft = activeComposeTab?.draft || inlineComposeSession?.draft
            if (draft) void saveComposeDraft(draft)
        },
        compose_discard: () => {
            if (activeComposeTab) handleActiveComposeTabDiscard()
            else if (inlineComposeSession) handleInlineComposeDiscard()
        },
        compose_open_window: () => {
            if (activeComposeTab) void handleActiveComposeTabWindow()
        },
    }

    const [shortcutComboMap, setShortcutComboMap] = useState(() => getActiveComboMap())
    useEffect(() => {
        const reload = () => setShortcutComboMap(getActiveComboMap())
        window.addEventListener('guvercin-shortcuts-changed', reload)
        return () => window.removeEventListener('guvercin-shortcuts-changed', reload)
    }, [])

    useEffect(() => {
        const onKeyDown = (event) => {
            if (shortcutsBlocked || composeExitPrompt || event.defaultPrevented) return
            const actionId = matchShortcut(event, shortcutComboMap)
            if (!actionId) return
            const action = shortcutActionsRef.current[actionId]
            if (!action) return
            event.preventDefault()
            action()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [shortcutComboMap, shortcutsBlocked, composeExitPrompt])

    const activeFolderKey = selectedFolder || 'INBOX'
    const activeFolderInfo = folderInfo(activeFolderKey, undefined, t)
    const toolbarMainButtonContent = (iconNode, labelNode) => {
        const showIcon = safeToolbarStyle !== 'text_small'
        const showLabel = safeToolbarStyle !== 'icon_small' && safeToolbarStyle !== 'icon_large'
        return (
            <>
                {showIcon && <span className="db-submenu-main-btn__icon">{iconNode}</span>}
                {showLabel && <span className="db-submenu-main-btn__text">{labelNode}</span>}
            </>
        )
    }
    const tabsBarNode = (
            <div className="mail-tab-bar">
                <button
                    className={`mail-tab-item main-tab ${!activeTabId ? 'active' : ''}`}
                    onClick={() => setActiveTabId(null)}
                >
                    {activeFolderInfo.icon} {activeFolderInfo.label}
                </button>
                {tabs.map(tab => (
                    <button
                        key={tab.id}
                        className={`mail-tab-item ${activeTabId === tab.id ? 'active' : ''}`}
                        onClick={() => setActiveTabId(tab.id)}
                    >
                        <span className="mail-tab-label">{getTabTitle(tab)}</span>
                        <span className="mail-tab-close" onClick={(e) => closeTab(e, tab.id)}><img src="/img/icons/close.svg" className="svg-icon-inline" /></span>
                    </button>
                ))}
            </div>
    )

    const toolsBarNode = (
        <div className="db-tools-bar">
            {!activeTabId && (
                <div className="db-main-menu">
                    <ul>
                        <li className={activeRibbonTab === 'home' ? 'active' : ''}>
                            <button onClick={() => setActiveRibbonTab('home')}>{t('Home')}</button>
                        </li>
                        <li className={activeRibbonTab === 'file' ? 'active' : ''}>
                            <button onClick={() => setActiveRibbonTab('file')}>{t('File')}</button>
                        </li>
                        <li className={activeRibbonTab === 'view' ? 'active' : ''}>
                            <button onClick={() => setActiveRibbonTab('view')}>{t('View')}</button>
                        </li>
                        <li className={activeRibbonTab === 'help' ? 'active' : ''}>
                            <button onClick={() => setActiveRibbonTab('help')}>{t('Help')}</button>
                        </li>
                        {isComposingInline && (
                            <li className={`db-main-menu__compose-tab ${activeRibbonTab === 'format' ? 'active' : ''}`}>
                                <button onClick={() => setActiveRibbonTab('format')}>{t('Write')}</button>
                            </li>
                        )}
                    </ul>
                </div>
            )}
            <div className={`db-submenu db-submenu--${safeToolbarStyle} ${showComposeFormatTools ? 'db-submenu--format' : ''}`}>
                {showComposeFormatTools ? (
                    <ComposeFormatTools />
                ) : (
                <SubmenuBar
                    submenuScrollRef={submenuScrollRef}
                    submenuMoreRef={submenuMoreRef}
                    submenuVisibleCount={submenuVisibleCount}
                    setSubmenuVisibleCount={setSubmenuVisibleCount}
                >


                        {activeTabId ? (
                            activeComposeTab ? (
                                <ul>
                                    <li><button className="db-submenu-main-btn" disabled={!activeComposeTab} onClick={handleActiveComposeTabSend}>{toolbarMainButtonContent(<img src="/img/icons/sentbox.svg" className="svg-icon-inline" />, 'Send')}</button></li>
                                    <li><button className="db-submenu-main-btn" disabled={!activeComposeTab} onClick={handleActiveComposeTabDiscard}>{toolbarMainButtonContent(<img src="/img/icons/close.svg" className="svg-icon-inline" />, 'Discard')}</button></li>
                                    <li><button className="db-submenu-main-btn" disabled={!activeComposeTab} onClick={handleActiveComposeTabWindow}>{toolbarMainButtonContent(<img src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />, 'Open in Window')}</button></li>
                                </ul>
                            ) : (
                                activeTabMail?.isImported ? (
                                    <ul>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                type="button"
                                                disabled={!activeTabContent}
                                                onClick={() => openImportedMailInCompose(activeTabContent)}
                                            >
                                                {toolbarMainButtonContent(<img src="/img/icons/new-mail.svg" className="svg-icon-inline" />, t('Edit'))}
                                            </button>
                                        </li>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                type="button"
                                                disabled={!activeTabMail}
                                                onClick={() => openHeadersPanel(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                                            >
                                                {toolbarMainButtonContent(<img src="/img/icons/mail.svg" className="svg-icon-inline" />, 'Source')}
                                            </button>
                                        </li>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                type="button"
                                                onClick={() => closeTab({ stopPropagation: () => { } }, activeTabId)}
                                            >
                                                {toolbarMainButtonContent(<img src="/img/icons/close.svg" className="svg-icon-inline" />, t('Close'))}
                                            </button>
                                        </li>
                                    </ul>
                                ) : (
                                    <ul>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabDeleteAction}>{toolbarMainButtonContent(<img src="/img/icons/recycle-bin.svg" className="svg-icon-inline" />, t('Delete'))}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabMoveToTrashAction}>{toolbarMainButtonContent(<img src="/img/icons/move-to-folder.svg" className="svg-icon-inline" />, t('Move to Trash'))}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabArchiveAction}>{toolbarMainButtonContent(<img src="/img/icons/archive.svg" className="svg-icon-inline" />, t('Archive'))}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabReplyAction}>{toolbarMainButtonContent(<img src="/img/icons/reply.svg" className="svg-icon-inline" />, 'Reply')}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabForwardAction}>{toolbarMainButtonContent(<img src="/img/icons/forward.svg" className="svg-icon-inline" />, 'Forward')}</button></li>
                                        <li className="db-submenu-menu-wrap" ref={moveMenuRef}>
                                            <button
                                                disabled={!activeTabMail}
                                                title={activeTabMail ? undefined : t('Open a mail first')}
                                                className={`db-submenu-main-btn ${isMoveMenuOpen ? 'submenu-open' : ''}`.trim()}
                                                onClick={() => {
                                                    setIsLabelMenuOpen(false)
                                                    setIsMoveMenuOpen((prev) => !prev)
                                                }}
                                            >
                                                {toolbarMainButtonContent(<img src="/img/icons/folder.svg" className="svg-icon-inline" />, t('Move'))}
                                            </button>
                                            {isMoveMenuOpen && (
                                                <div
                                                    className="db-submenu-popover"
                                                    style={movePopoverStyle || undefined}
                                                    onWheel={(e) => e.stopPropagation()}
                                                >
                                                    {moveFolderOptions.map((folder) => (
                                                        <button
                                                            key={folder}
                                                            type="button"
                                                            className="db-submenu-popover__item"
                                                            onClick={() => handleActiveTabMoveAction(folder)}
                                                        >
                                                            {folderInfo(folder, undefined, t).label}
                                                        </button>
                                                    ))}
                                                    <div className="db-submenu-popover__divider" />
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleCreateFolderAndMoveFromTab}>
                                                        <img src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Folder')}
                                                    </button>
                                                </div>
                                            )}
                                        </li>
                                        <li className="db-submenu-menu-wrap" ref={labelMenuRef}>
                                            <button
                                                disabled={!activeTabMail}
                                                title={activeTabMail ? undefined : t('Open a mail first')}
                                                className={`db-submenu-main-btn ${isLabelMenuOpen ? 'submenu-open' : ''}`.trim()}
                                                onClick={() => {
                                                    setIsMoveMenuOpen(false)
                                                    setIsLabelMenuOpen((prev) => !prev)
                                                }}
                                            >
                                                {toolbarMainButtonContent(<img src="/img/icons/label.svg" className="svg-icon-inline" />, 'Labels')}
                                            </button>
                                            {isLabelMenuOpen && renderLabelChecklist(
                                                activeTabMail ? [activeTabMail] : [],
                                                handleActiveTabLabelToggleAction,
                                                handleActiveTabCreateLabelAction,
                                                { style: labelPopoverStyle || undefined },
                                            )}
                                        </li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabReadToggleAction}>{toolbarMainButtonContent(<img src="/img/icons/read.svg" className="svg-icon-inline" />, activeTabReadLabel)}</button></li>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                disabled={!activeTabMail}
                                                onClick={() => openHeadersPanel(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                                            >
                                                {toolbarMainButtonContent(<img src="/img/icons/mail.svg" className="svg-icon-inline" />, 'Source')}
                                            </button>
                                        </li>
                                    </ul>
                                )
                            )
                        ) : activeRibbonTab === 'home' && (
                            <ul>
                                <li><button className="db-submenu-main-btn" onClick={handleNewMail}>{toolbarMainButtonContent(<img src="/img/icons/new-mail.svg" className="svg-icon-inline" />, t('New Mail'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleDeleteAction}>{toolbarMainButtonContent(<img src="/img/icons/recycle-bin.svg" className="svg-icon-inline" />, t('Delete'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleMoveToTrashAction}>{toolbarMainButtonContent(<img src="/img/icons/move-to-folder.svg" className="svg-icon-inline" />, t('Move to Trash'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleArchiveAction}>{toolbarMainButtonContent(<img src="/img/icons/archive.svg" className="svg-icon-inline" />, t('Archive'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleReplyAction}>{toolbarMainButtonContent(<img src="/img/icons/reply.svg" className="svg-icon-inline" />, homeReplyLabel)}</button></li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canForwardActionMail}
                                        title={forwardSelectionTitle}
                                        onClick={handleForwardAction}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/forward.svg" className="svg-icon-inline" />, 'Forward')}
                                    </button>
                                </li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleMailToCalendar}>{toolbarMainButtonContent(<img src="/img/icons/calendar.svg" className="svg-icon-inline" />, t('Add to Calendar'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleMailToTask}>{toolbarMainButtonContent(<img src="/img/icons/todo.svg" className="svg-icon-inline" />, t('New task'))}</button></li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canOpenActionMail}
                                        title={openActionTitle}
                                        onClick={handleOpenActionMailInTab}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />, 'Open in Tab')}
                                    </button>
                                </li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canOpenActionMail}
                                        title={openActionTitle}
                                        onClick={handleOpenActionMailInWindow}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />, 'Open in Window')}
                                    </button>
                                </li>
                                <li className="db-submenu-menu-wrap" ref={moveMenuRef}>
                                    <button
                                        disabled={!hasAnyActionMail}
                                        title={selectionRequiredTitle}
                                        className={`db-submenu-main-btn ${isMoveMenuOpen ? 'submenu-open' : ''}`.trim()}
                                        onClick={() => {
                                            setIsLabelMenuOpen(false)
                                            setIsMoveMenuOpen((prev) => !prev)
                                        }}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/folder.svg" className="svg-icon-inline" />, t('Move'))}
                                    </button>
                                    {isMoveMenuOpen && (
                                        <div
                                            className="db-submenu-popover"
                                            style={movePopoverStyle || undefined}
                                            onWheel={(e) => e.stopPropagation()}
                                        >
                                            {moveFolderOptions.map((folder) => (
                                                <button
                                                    key={folder}
                                                    type="button"
                                                    className="db-submenu-popover__item"
                                                    onClick={() => handleMoveAction(folder)}
                                                >
                                                    {folderInfo(folder, undefined, t).label}
                                                </button>
                                            ))}
                                            <div className="db-submenu-popover__divider" />
                                            <button type="button" className="db-submenu-popover__item" onClick={handleCreateFolderAndMove}>
                                                <img src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Folder')}
                                            </button>
                                        </div>
                                    )}
                                </li>
                                <li className="db-submenu-menu-wrap" ref={labelMenuRef}>
                                    <button
                                        disabled={!hasAnyActionMail}
                                        title={selectionRequiredTitle}
                                        className={`db-submenu-main-btn ${isLabelMenuOpen ? 'submenu-open' : ''}`.trim()}
                                        onClick={() => {
                                            setIsMoveMenuOpen(false)
                                            setIsLabelMenuOpen((prev) => !prev)
                                        }}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/label.svg" className="svg-icon-inline" />, 'Labels')}
                                    </button>
                                    {isLabelMenuOpen && renderLabelChecklist(
                                        actionableMails,
                                        handleLabelToggleAction,
                                        handleCreateLabelAction,
                                        { style: labelPopoverStyle || undefined },
                                    )}
                                </li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleReadToggleAction}>{toolbarMainButtonContent(<img src="/img/icons/read.svg" className="svg-icon-inline" />, readToggleLabel)}</button></li>
                                <li>
                                    <button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={() => setBlockSenderModal(actionableMails)}>
                                        {toolbarMainButtonContent(<img src="/img/icons/close.svg" className="svg-icon-inline" />, 'Block Sender')}
                                    </button>
                                </li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canOpenActionMail}
                                        title={openActionTitle}
                                        onClick={() => {
                                            const mail = actionableMails[0]
                                            const content = sameMail(selectedMail, mail, selectedFolder) ? mailContent : null
                                            openHeadersPanel(mail, content, mail?.mailbox || selectedFolder || 'INBOX')
                                        }}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/mail.svg" className="svg-icon-inline" />, 'Source')}
                                    </button>
                                </li>
                            </ul>
                        )}
                        {!activeTabId && activeRibbonTab === 'file' && (
                            <ul>
                                <li>
                                    <button className="db-submenu-main-btn" type="button" onClick={handleOpenImportPicker}>
                                        {toolbarMainButtonContent(<img src="/img/icons/plus.svg" className="svg-icon-inline" />, importLoading ? 'Importing...' : t('Import'))}
                                    </button>
                                    <input
                                        ref={importFileInputRef}
                                        type="file"
                                        accept=".eml,.msg"
                                        style={{ display: 'none' }}
                                        onChange={handleImportFilePicked}
                                    />
                                </li>
                                <li className="db-submenu-menu-wrap" ref={downloadAsMenuRef}>
                                    <button
                                        type="button"
                                        disabled={fileActionsDisabled}
                                        className={`db-submenu-main-btn ${isDownloadAsMenuOpen ? 'submenu-open' : ''}`.trim()}
                                        onClick={() => {
                                            setIsMoveMenuOpen(false)
                                            setIsLabelMenuOpen(false)
                                            setIsDownloadAsMenuOpen((prev) => !prev)
                                        }}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/save.svg" className="svg-icon-inline" />, t('Download as'))}
                                    </button>
                                    {isDownloadAsMenuOpen && (
                                        <div
                                            className="db-submenu-popover"
                                            style={downloadAsPopoverStyle || undefined}
                                            onWheel={(e) => e.stopPropagation()}
                                        >
                                            <button
                                                type="button"
                                                disabled={fileActionsDisabled}
                                                className="db-submenu-popover__item"
                                                onClick={handleDownloadHtml}
                                            >
                                                <img src="/img/icons/save.svg" className="svg-icon-inline" /> {fileActionLoading === 'html' ? t('Saving HTML...') : 'HTML'}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={fileActionsDisabled}
                                                className="db-submenu-popover__item"
                                                onClick={handleDownloadMsg}
                                            >
                                                <img src="/img/icons/mail.svg" className="svg-icon-inline" /> {fileActionLoading === 'msg' ? t('Saving MSG...') : 'MSG'}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={fileActionsDisabled}
                                                className="db-submenu-popover__item"
                                                onClick={handleDownloadEml}
                                            >
                                                <img src="/img/icons/mail.svg" className="svg-icon-inline" /> {fileActionLoading === 'eml' ? t('Saving EML...') : 'EML'}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={fileActionsDisabled}
                                                className="db-submenu-popover__item"
                                                onClick={handleDownloadPdf}
                                            >
                                                <img src="/img/icons/all-mails.svg" className="svg-icon-inline" /> {fileActionLoading === 'pdf' ? t('Saving PDF...') : 'PDF'}
                                            </button>
                                        </div>
                                    )}
                                </li>
                                <li>
                                    <button className="db-submenu-main-btn" disabled={fileActionsDisabled} onClick={handlePrintMail}>
                                        {toolbarMainButtonContent(<img src="/img/icons/print.svg" className="svg-icon-inline" />, fileActionLoading === 'print' ? 'Preparing print...' : 'Print')}
                                    </button>
                                </li>
                            </ul>
                        )}
                        {!activeTabId && activeRibbonTab === 'help' && (
                            <ul>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'support@guvercin.email' })}>{toolbarMainButtonContent(<img src="/img/icons/settings.svg" className="svg-icon-inline" />, t('Help'))}</button></li>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'hello@guvercin.email' })}>{toolbarMainButtonContent(<img src="/img/icons/mail.svg" className="svg-icon-inline" />, t('Contact Us'))}</button></li>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'hello@guvercin.email' })}>{toolbarMainButtonContent(<img src="/img/icons/new-mail.svg" className="svg-icon-inline" />, t('Feedback'))}</button></li>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'support@guvercin.email' })}>{toolbarMainButtonContent(<img src="/img/icons/notification.svg" className="svg-icon-inline" />, t('Report Bug'))}</button></li>
                            </ul>
                        )}
                        {!activeTabId && activeRibbonTab === 'view' && (
                            <ul>
                                <li>
                                    <button
                                        type="button"
                                        className={`db-submenu-main-btn db-view-toggle ${appMenuVisible ? 'active' : ''}`}
                                        onClick={() => setAppMenuVisible((v) => !v)}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/more-choice.svg" className="svg-icon-inline" />, t('App menu'))}
                                    </button>
                                </li>
                                <li>
                                    <button
                                        type="button"
                                        className={`db-submenu-main-btn db-view-toggle ${!foldersHidden ? 'active' : ''}`}
                                        onClick={() => {
                                            if (foldersHidden) {
                                                userClosedFolders.current = false
                                                setFoldersHidden(false)
                                            } else {
                                                userClosedFolders.current = true
                                                setFoldersHidden(true)
                                                setOverlayPanel((p) => (p === 'folders' ? null : p))
                                            }
                                        }}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/folder.svg" className="svg-icon-inline" />, t('Mailboxes'))}
                                    </button>
                                </li>
                                <li>
                                    <button
                                        type="button"
                                        className={`db-submenu-main-btn db-view-toggle ${!mailsHidden ? 'active' : ''}`}
                                        onClick={() => {
                                            if (mailsHidden) {
                                                userClosedMails.current = false
                                                setMailsHidden(false)
                                                setOverlayPanel((p) => (p === 'mails' ? null : p))
                                            } else {
                                                userClosedMails.current = true
                                                setMailsHidden(true)
                                                if (layoutMode === 'narrow') {
                                                    setOverlayPanel((p) => (p === 'mails' ? null : p))
                                                }
                                            }
                                        }}
                                    >
                                        {toolbarMainButtonContent(<img src="/img/icons/mail.svg" className="svg-icon-inline" />, t('Mail list'))}
                                    </button>
                                </li>
                            </ul>
                        )}
                </SubmenuBar>
                )}
            </div>
        </div>
    )

    const centerPlaneTabNode = linkedComposeTab ? (
        <div className="mail-tab-content">
            <ComposeMailContent
                draft={{ ...inlineComposeSession.draft, composeSurface: 'tab' }}
                onDraftChange={(draft) => updateInlineComposeDraft({ ...draft, composeSurface: 'inline' })}
                onDiscard={() => closeComposeTab(linkedComposeTab.id)}
                accountEmail={accountEmail}
                accountId={accountId}
                linkedEditor
                workspaceDraft
                showTopDiscard={false}
            />
        </div>
    ) : activeTabId ? (
                <div className="mail-tab-content">
                    {activeTab?.kind === 'mail' && !Object.hasOwn(tabContents, activeTabId) ? (
                        <div className="db-loading" style={{ paddingTop: 60 }}><div className="db-spinner" />{t('Loading...')}</div>
                    ) : activeComposeTab ? (
                        <ComposeMailContent
                            draft={activeComposeTab.draft}
                            workspaceDraft
                            onDraftChange={(nextDraft) => updateComposeTabDraft(activeComposeTab.id, nextDraft)}
                            onSend={(draft) => enqueueDelayedSend({
                                draft,
                                target: { type: 'tab', id: activeComposeTab.id, source: activeComposeTab.source },
                            })}
                            onDiscard={() => requestComposeExit({
                                target: { type: 'tab', id: activeComposeTab.id, source: activeComposeTab.source },
                                draft: activeComposeTab.draft,
                                baselineDraft: activeComposeTab.baselineDraft,
                                intent: 'discard',
                            })}
                            onOpenInWindow={() => openComposeWindow(activeComposeTab, activeComposeTab.source)}
                            onOpenLinkedWindow={() => openComposeWindow(activeComposeTab, activeComposeTab.source, true)}
                            accountEmail={accountEmail}
                            accountId={accountId}
                            showTopDiscard={false}
                        />
                    ) : activeTab ? (
                        <div className="db-mail-content" style={readingSettings.style}>
                            <MailReadingControls settings={readingSettings} />
                            <div className="db-mail-content-header">
                                <div className="db-mail-content-subject">{activeTabContent?.subject || activeTabMail?.subject || t('(No Subject)')}</div>
                                <div className="db-mail-content-actions">
                                    {renderMailItemActions(activeTabMail, activeTabContent)}
                                    <button
                                        className="db-mail-action-btn"
                                        onClick={() => closeTab({ stopPropagation: () => { } }, activeTabId)}
                                        title={t('Close tab')}
                                    ><img src="/img/icons/close.svg" className="svg-icon-inline" /></button>
                                </div>
                            </div>
                            {renderHeadersPanelFor(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                            <div className="db-mail-meta"><strong>{t('From:')}</strong> {activeTabContent?.from_name ? `${activeTabContent.from_name} <${activeTabContent.from_address}>` : activeTabMail?.address}</div>
                            {!!(activeTabContent?.cc || '').trim() && <div className="db-mail-meta"><strong>{t('CC:')}</strong> {activeTabContent.cc}</div>}
                            {!!(activeTabContent?.bcc || '').trim() && <div className="db-mail-meta"><strong>{t('BCC:')}</strong> {activeTabContent.bcc}</div>}
                            <div className="db-mail-meta"><strong>{t('Date:')}</strong> {formatMailDateLong(activeTabContent?.date || activeTabMail?.date)}</div>
                            <MailAuthBanner authStatus={activeTabContent?.auth_status} />
                            <ListUnsubscribeBanner key={activeTabId} unsubscribe={activeTabContent?.list_unsubscribe} />
                            <hr className="db-mail-divider" />
                            {!activeTabContent ? (
                                <div className="db-mail-body">
                                    <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-tertiary, #888)' }}>
                                        <img src="/img/icons/offline.svg" style={{ width: 48, height: 48, opacity: 0.5, marginBottom: '1rem' }} alt="" />
                                        <div>{remoteMailAvailable ? t('Failed to load message content.') : t('Message not downloaded for offline use.')}</div>
                                        <button type="button" className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                            onClick={() => loadMailTabContent(activeTab.id, activeTabMail, activeTab.mailbox)}>
                                            {t('Retry loading message')}
                                        </button>
                                    </div>
                                </div>
                            ) : activeTabContent.html_body ? (
                                <div className="db-mail-body-html">
                                    <iframe
                                        ref={el => { tabIframeRefs.current[activeTabId] = el }}
                                        title={`tab-${activeTabId}`}
                                        sandbox="allow-same-origin"
                                    />
                                </div>
                            ) : (
                                <div className="db-mail-body">{activeTabContent.plain_body || t('(No content)')}</div>
                            )}
                            {activeTabContent?.attachments?.length > 0 && (
                                <div className="db-attachments">
                                    <div className="db-attachments__header">{t('Attachments ({{total}})', { total: activeTabContent.attachments.length })}</div>
                                    <ul className="db-attachments__list">
                                        {activeTabContent.attachments.map((at) => (
                                            <li key={at.id} className="db-attachments__item">
                                                <div className="db-attachments__info">
                                                    <span className="db-attachments__name">{at.filename}</span>
                                                    <span className="db-attachments__meta">{at.content_type}</span>
                                                </div>
                                                <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={attachmentUrl(accountId, activeTabContent.id, at.id, activeTab.mailbox, canUseRemoteMail, activeTab.mail?.uid_validity)} />
                                                <CalendarInvitation attachment={at} href={attachmentUrl(accountId, activeTabContent.id, at.id, activeTab.mailbox, canUseRemoteMail, activeTab.mail?.uid_validity)} accountId={accountId} email={accountEmail} />
                                                {at.data_base64 || activeTabMail?.isImported ? (
                                                    <button
                                                        type="button"
                                                        className="db-attachments__link"
                                                        onClick={() => downloadAttachmentFromBase64(at)}
                                                    >
                                                        {t('Download')}
                                                    </button>
                                                ) : (
                                                    <button type="button"
                                                        className="db-attachments__link"
                                                        onClick={() => downloadApiFile(attachmentUrl(accountId, activeTabContent.id, at.id, activeTab.mailbox, canUseRemoteMail, activeTab.mail?.uid_validity), at.filename).catch(console.error)}
                                                    >{t('Download')}</button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                    ) : null}
                </div>
    ) : null;

    const backdropNode = overlayPanel ? (
                        <div
                            className="db-panel-backdrop"
                            onClick={() => setOverlayPanel(null)}
                        />
    ) : null;

	    const foldedTabsNode = (
	                    <div className={`db-dock-tabs ${isMailboxesRight ? 'db-dock-tabs--right' : 'db-dock-tabs--left'}`}>
	                        {foldersHidden && (
	                            <CollapsedTab
	                                label={t('Mailboxes')}
	                                title={t('Show mailboxes')}
	                                onClick={() => {
	                                    // Medium/narrow: use overlay so mail content isn't compressed. Full: restore docked panel.
	                                    if (layoutMode === 'full') {
	                                        userClosedFolders.current = false
	                                        setOverlayPanel(null)
	                                        setFoldersHidden(false)
	                                    } else {
	                                        setOverlayPanel(prev => prev === 'folders' ? null : 'folders')
	                                    }
	                                }}
	                            />
	                        )}
	                        {mailsHidden && (
	                            <CollapsedTab
	                                label={t('Mails')}
                                title={t('Show mails')}
                                onClick={() => {
                                    if (layoutMode === 'narrow') {
                                        setOverlayPanel(prev => prev === 'mails' ? null : 'mails')
                                    } else {
                                        userClosedMails.current = false
                                        setMailsHidden(false)
                                    }
                                }}
                            />
                        )}
                    </div>
    )

    const mailboxesBarNode = (
        <React.Fragment>
                    {!foldersHidden && (
                        <>
                            {isMailboxesRight && layoutMode !== 'narrow' && (
                                <div
                                    className="db-resizer"
                                    onMouseDown={() => { isResizingFolder.current = true; document.body.classList.add('resizing') }}
                                    title={t('Resize mailboxes')}
                                />
                            )}
                            <div className={`db-folder-panel${isMailboxesRight ? ' db-folder-panel--right' : ''}`} style={{ width: folderWidth }}>
                                <div className="db-panel-header">
                                    <span className="db-panel-title">{t('Mailboxes')}</span>
                                    <button
                                        type="button"
                                        className="db-panel-hide-btn"
                                        onClick={() => {
                                            userClosedFolders.current = true
                                            setFoldersHidden(true)
                                            if (layoutMode === 'medium') {
                                                userClosedMails.current = false
                                                setMailsHidden(false)
                                            }
                                        }}
                                        title={t('Hide mailboxes')}
                                    >
                                        <img src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                    </button>
                                </div>
                                {hasFolderAccess ? (
                                    <div className="db-folder-scroll-area">
                                        <ul className="db-folder-list">
                                            {listMode === 'search' && (
                                                <li className="db-folder-item selected">
                                                    <div className="db-folder-item-content">
                                                        <span className="db-folder-chevron-placeholder" />
                                                        <span className="db-folder-icon"><img src="/img/icons/search.svg" className="svg-icon-inline" /></span>
                                                        <span className="db-folder-text">{t('Search results')}</span>
                                                    </div>
                                                </li>
                                            )}
                                            {renderMailboxDisplaySettings()}
                                            {folderTree.length > 0 && renderFolderSection(t('Folders'), folderTree)}
                                            {labelTree.length > 0 && renderFolderSection(t('Labels'), labelTree, folderTree.length > 0)}
                                        </ul>
                                    </div>
                                ) : !keyringBlocked && (
                                    <div className="db-empty-muted">
                                        {connecting
                                            ? t('Connecting...')
                                            : canUseRemoteMail
                                                ? t('No mailboxes available.')
                                                : t('No offline mailboxes cached yet.')}
                                    </div>
                                )}
                            </div>
                            {!isMailboxesRight && layoutMode !== 'narrow' && (
                                <div
                                    className="db-resizer"
                                    onMouseDown={() => { isResizingFolder.current = true; document.body.classList.add('resizing') }}
                                    title={t('Resize mailboxes')}
                                />
                            )}
                        </>
                    )}

                    {/* Narrow or medium mode: folders shown as overlay (doesn't push mail content) */}
                    {foldersHidden && overlayPanel === 'folders' && (
                        <div className={`db-folder-panel db-folder-panel--overlay${isMailboxesRight ? ' db-folder-panel--right' : ''}`} style={{ width: folderWidth }}>
                            <div className="db-panel-header">
                                <span className="db-panel-title">{t('Mailboxes')}</span>
                                <button
                                    type="button"
                                    className="db-panel-hide-btn"
                                    onClick={() => setOverlayPanel(null)}
                                    title={t('Hide mailboxes')}
                                >
                                    <img src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                </button>
                            </div>
                            {hasFolderAccess ? (
                                <div className="db-folder-scroll-area">
                                    <ul className="db-folder-list">
                                        {listMode === 'search' && (
                                            <li className="db-folder-item selected">
                                                <div className="db-folder-item-content">
                                                    <span className="db-folder-chevron-placeholder" />
                                                    <span className="db-folder-icon"><img src="/img/icons/search.svg" className="svg-icon-inline" /></span>
                                                    <span className="db-folder-text">{t('Search results')}</span>
                                                </div>
                                            </li>
                                        )}
                                        {renderMailboxDisplaySettings()}
                                            {folderTree.length > 0 && renderFolderSection(t('Folders'), folderTree, false)}
                                        {labelTree.length > 0 && renderFolderSection(t('Labels'), labelTree, folderTree.length > 0)}
                                    </ul>
                                </div>
                            ) : !keyringBlocked && (
                                <div className="db-empty-muted">
                                    {connecting ? t('Connecting...') : canUseRemoteMail ? t('No mailboxes available.') : t('No offline mailboxes cached yet.')}
                                </div>
                            )}
                        </div>
                    )}
        </React.Fragment>
    )

    const maillistBarNode = (
        <React.Fragment>
                        {(!mailsHidden || (layoutMode === 'narrow' && overlayPanel === 'mails')) && (
                            <>
                                {isMaillistRight && !isMailFullscreen && !mailsHidden && layoutMode !== 'narrow' && (
                                    <div
                                        className="db-resizer"
                                        onMouseDown={() => { isResizingList.current = true; document.body.classList.add('resizing') }}
                                        title={t('Resize mails')}
                                    />
                                )}
                                <div
                                    className={`db-center-panel${layoutMode === 'narrow' && mailsHidden && overlayPanel === 'mails' ? ' db-center-panel--overlay' : ''}${isMaillistRight ? ' db-center-panel--right' : ''}`}
                                    style={
                                        isMailFullscreen
                                            ? { flex: 1, width: 'auto' }
                                            : { width: Math.max(listWidth, minListWidth), '--db-list-min': `${minListWidth}px` }
                                    }
                                >
                                    {isManualRefreshing && (
                                        <div className="db-mail-refresh-indicator">
                                            <div className="db-spinner-small" />
                                            <span>{t('Loading...')}</span>
                                        </div>
                                    )}
                                    <div className={`db-mail-toolbar${isMaillistRight ? ' db-mail-toolbar--mirrored' : ''}`} ref={mailToolbarRef}>
                                        <button
                                            type="button"
                                            className="db-mail-toolbar-btn"
                                            onClick={() => {
                                                if (layoutMode === 'narrow') {
                                                    setOverlayPanel(null)
                                                } else {
                                                    userClosedMails.current = true
                                                    setMailsHidden(true)
                                                }
                                            }}
                                            title={t('Hide mails')}
                                        >
                                            <img src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                        </button>
                                    <button
                                        type="button"
                                        className="db-mail-toolbar-btn"
                                        onClick={handleManualRefresh}
                                        title={isSyncing ? t('Syncing...') : (canUseRemoteMail ? t('Refresh from server') : t('Load from cache'))}
                                        disabled={isSyncing}
                                    >
                                        {isSyncing ? <img src="/img/icons/reload.svg" className="svg-icon-inline spinning" /> : <img src="/img/icons/reload.svg" className="svg-icon-inline" />}
                                    </button>
                                    <div className="db-mail-toolbar-split" ref={selectionMenuRef}>
                                        <button
                                            type="button"
                                            className={`db-mail-toolbar-btn ${selectMode ? 'active' : ''}`}
                                            onClick={() => {
                                                setSelectMode((prev) => {
                                                    const next = !prev
                                                    if (!next) {
                                                        setSelectedMailIds(new Set())
                                                        setLastSelectedMailId(null)
                                                        setIsSelectionMenuOpen(false)
                                                    }
                                                    return next
                                                })
                                            }}
                                            title={t('Select')}
                                        >
                                            <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline" />
                                        </button>
                                        <button
                                            type="button"
                                            className={`db-mail-toolbar-btn db-mail-toolbar-btn--split ${isSelectionMenuOpen ? 'active' : ''}`}
                                            onClick={() => setIsSelectionMenuOpen((prev) => !prev)}
                                            aria-haspopup="menu"
                                            aria-expanded={isSelectionMenuOpen}
                                            aria-label={t('Open selection options')}
                                            title={t('Selection options')}
                                        >
                                            <img src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" style={{ transform: 'rotate(90deg)' }} />
                                        </button>
                                        {isSelectionMenuOpen && (
                                            <div
                                                className="db-toolbar-dropdown"
                                                role="menu"
                                                aria-label={t('Selection options')}
                                                onWheel={(e) => e.stopPropagation()}
                                            >
                                                <button type="button" className="db-toolbar-dropdown__item" role="menuitem" onClick={() => applyBulkSelection('all')}>
                                                    {t('Select all')}
                                                </button>
                                                <button type="button" className="db-toolbar-dropdown__item" role="menuitem" onClick={() => applyBulkSelection('read')}>
                                                    {t('All read')}
                                                </button>
                                                <button type="button" className="db-toolbar-dropdown__item" role="menuitem" onClick={() => applyBulkSelection('unread')}>
                                                    {t('All unread')}
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                    <div className="db-toolbar-menu-wrap" ref={filterMenuRef}>
                                        <button
                                            type="button"
                                            className={`db-mail-toolbar-btn ${isFilterMenuOpen ? 'menu-open' : ''}`}
                                            title={t('Filter')}
                                            onClick={() => {
                                                setIsSortMenuOpen(false)
                                                setIsFilterMenuOpen((prev) => !prev)
                                            }}
                                            aria-haspopup="menu"
                                            aria-expanded={isFilterMenuOpen}
                                        >
                                            <img src="/img/icons/search.svg" className="svg-icon-inline" />
                                        </button>
                                        {isFilterMenuOpen && (
                                            <div
                                                className="db-toolbar-popover"
                                                role="menu"
                                                aria-label={t('Filter mails')}
                                                onWheel={(e) => e.stopPropagation()}
                                            >
                                                {MAIL_FILTER_OPTIONS.map((option) => (
                                                    <button
                                                        key={option.key}
                                                        type="button"
                                                        className={`db-toolbar-popover__item ${activeFilter === option.key ? 'selected' : ''}`}
                                                        role="menuitemradio"
                                                        aria-checked={activeFilter === option.key}
                                                        onClick={() => {
                                                            setActiveFilter(option.key)
                                                            setIsFilterMenuOpen(false)
                                                        }}
                                                    >
                                                        <span className="db-toolbar-popover__check">{activeFilter === option.key ? <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : ''}</span>
                                                        <span className="db-toolbar-popover__icon">{option.icon}</span>
                                                        <span>{t(option.label)}</span>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                    <div className="db-toolbar-menu-wrap" ref={sortMenuRef}>
                                        <button
                                            type="button"
                                            className={`db-mail-toolbar-btn ${isSortMenuOpen ? 'menu-open' : ''}`}
                                            title={t('Sort')}
                                            onClick={() => {
                                                setIsFilterMenuOpen(false)
                                                setIsSortMenuOpen((prev) => !prev)
                                            }}
                                            aria-haspopup="menu"
                                            aria-expanded={isSortMenuOpen}
                                        >
                                            <img src="/img/icons/sort.svg" className="svg-icon-inline" />
                                        </button>
                                        {isSortMenuOpen && (
                                            <div
                                                className="db-toolbar-popover db-toolbar-popover--sort"
                                                role="menu"
                                                aria-label={t('Sort mails')}
                                                onWheel={(e) => e.stopPropagation()}
                                            >
                                                <div className="db-toolbar-popover__section-title">{t('Sort by')}</div>
                                                {MAIL_SORT_OPTIONS.map((option) => (
                                                    <button
                                                        key={option.key}
                                                        type="button"
                                                        className={`db-toolbar-popover__item ${sortBy === option.key ? 'selected' : ''}`}
                                                        role="menuitemradio"
                                                        aria-checked={sortBy === option.key}
                                                        onClick={() => setSortBy(option.key)}
                                                    >
                                                        <span className="db-toolbar-popover__check">{sortBy === option.key ? <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : ''}</span>
                                                        <span>{t(option.label)}</span>
                                                    </button>
                                                ))}
                                                <div className="db-toolbar-popover__divider" />
                                                <div className="db-toolbar-popover__section-title">{t('Sort order')}</div>
                                                {(['desc', 'asc']).map((direction) => (
                                                    <button
                                                        key={direction}
                                                        type="button"
                                                        className={`db-toolbar-popover__item ${sortDirection === direction ? 'selected' : ''}`}
                                                        role="menuitemradio"
                                                        aria-checked={sortDirection === direction}
                                                        onClick={() => setSortDirection(direction)}
                                                    >
                                                        <span className="db-toolbar-popover__check">{sortDirection === direction ? <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : ''}</span>
                                                        <span>{getSortDirectionLabel(sortBy, direction)}</span>
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>

                                    <div className="db-toolbar-separator" />

                                    <div className="db-pagination-controls" style={{ gap: '2px' }}>
                                        <button
                                            className="db-pagination-btn"
                                            disabled={displayPage <= 1 || loadingMails}
                                            onClick={() => {
                                                const p = displayPage - 1
                                                setCurrentPage(p)
                                            }}
                                            style={{ fontSize: '8px', padding: '1px 3px' }}
                                        >
                                            <img src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" style={{ transform: 'rotate(180deg)', width: '7px', height: '7px' }} />
                                        </button>
                                        <span className="db-page-num" style={{ fontSize: '10px', minWidth: 'auto' }}>{displayPage}/{filteredMaxPage}</span>
                                        <button
                                            className="db-pagination-btn"
                                            disabled={displayPage >= filteredMaxPage || loadingMails}
                                            onClick={() => {
                                                const p = displayPage + 1
                                                setCurrentPage(p)
                                            }}
                                            style={{ fontSize: '8px', padding: '1px 3px' }}
                                        >
                                            <img src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" style={{ width: '7px', height: '7px' }} />
                                        </button>
                                    </div>

                                    <div className="db-perpage-wrapper" ref={perPageRef}>
                                        <div className="db-perpage-combobox">
                                            <input
                                                type="text"
                                                className="db-perpage-input"
                                                value={perPage}
                                                onClick={() => setIsPerPageOpen(true)}
                                                onChange={(e) => {
                                                    const val = e.target.value.replace(/\D/g, '')
                                                    setPerPage(val)
                                                }}
                                                onFocus={() => setIsPerPageOpen(true)}
                                                onKeyDown={(e) => {
                                                    if (e.key === 'Enter') {
                                                        const val = Math.max(1, parseInt(perPage) || 50)
                                                        setPerPage(val)
                                                        setCurrentPage(1)
                                                        setIsPerPageOpen(false)
                                                        e.target.blur()
                                                    }
                                                }}
                                                placeholder={t('Count')}
                                            />
                                            {isPerPageOpen && (
                                                <div
                                                    className="db-perpage-dropdown"
                                                    onWheel={(e) => e.stopPropagation()}
                                                >
                                                    {[10, 20, 50, 100, 150, 200, 250].map(val => (
                                                        <div
                                                            key={val}
                                                            className="db-perpage-option"
                                                            onClick={() => {
                                                                setPerPage(val)
                                                                setCurrentPage(1)
                                                                setIsPerPageOpen(false)
                                                            }}
                                                        >
                                                            {val}
                                                        </div>
                                                    ))}
                                                </div>
                                            )
                                            }
                                        </div>
                                    </div>

                                    <button
                                        className={`db-mail-toolbar-btn ${isMailFullscreen ? 'active' : ''}`}
                                        onClick={toggleMailFullscreen}
                                        title={isMailFullscreen ? t('Exit mails fullscreen') : t('Mails fullscreen')}
                                    >
                                        {isMailFullscreen ? <img src="/img/icons/mails-fullscreen.svg" className="svg-icon-inline" /> : <img src="/img/icons/mails-fullscreen.svg" className="svg-icon-inline" />}
                                    </button>

                                    {isMailFullscreen && (
                                        <>
                                            <div className="db-toolbar-separator" />
                                            <div className="db-layout-controls">
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 1 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(1)}
                                                    title={t('1 Column')}
                                                ><img src="/img/icons/columns-1.svg" className="svg-icon-inline" /></button>
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 2 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(2)}
                                                    title={t('2 Columns')}
                                                ><img src="/img/icons/columns-2.svg" className="svg-icon-inline" /></button>
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 3 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(3)}
                                                    title={t('3 Columns')}
                                                ><img src="/img/icons/columns-3.svg" className="svg-icon-inline" /></button>
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 4 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(4)}
                                                    title={t('4 Columns')}
                                                ><img src="/img/icons/columns-4.svg" className="svg-icon-inline" /></button>
                                            </div>
                                        </>
                                    )}
                                </div>
                                {listMode === 'search' && (
                                    <div className="db-search-results-banner">
                                        <div className="db-search-results-banner__text" role="status">
                                            {loadingMails
                                                ? t('Searching…')
                                                : activeSearch?.failed
                                                    ? t('Search failed.')
                                                    : t('Search results found', { count: activeSearch?.totalCount ?? mails.length })}
                                        </div>
                                        {activeSearch?.criteria?.from?.trim() && (
                                            <span className="db-search-results-banner__sender">
                                                {t('From {{sender}}', { sender: activeSearch.criteria.from.trim() })}
                                            </span>
                                        )}
                                        <button
                                            type="button"
                                            className="db-search-results-banner__clear"
                                            onClick={onClearSearch}
                                        >
                                            {loadingMails ? t('Cancel search') : t('Clear search')}
                                        </button>
                                    </div>
                                )}
                                {keyringBlocked ? null : !hasMailSource ? (
                                    <div className="db-empty-state">
                                        <div className="db-empty-icon"><img src="/img/icons/inbox.svg" style={{ width: '240px', height: 'auto' }} /></div>
                                        <div className="db-empty-text">
                                            {connecting
                                                ? t('Connecting...')
                                                : canUseRemoteMail
                                                    ? t('No messages available.')
                                                    : t('No offline cache available for this account yet.')}
                                        </div>
                                    </div>
                                ) : loadingMails ? (
                                    <div className="db-loading"><div className="db-spinner" />{t('Loading...')}</div>
                                ) : mails.length === 0 ? (
                                    <div className="db-empty-state">
                                        <div className="db-empty-icon">{listMode === 'search' ? <img src="/img/icons/search.svg" style={{ width: '240px', height: 'auto' }} /> : <img src="/img/icons/inbox.svg" style={{ width: '240px', height: 'auto' }} />}</div>
                                        <div className="db-empty-text">
                                            {listMode === 'search' ? (activeSearch?.failed ? null : t('No results found.')) : t('This folder is empty')}
                                        </div>
                                    </div>
                                ) : visibleMails.length === 0 ? (
                                    <div className="db-empty-state">
                                        <div className="db-empty-icon"><img src="/img/icons/search.svg" style={{ width: '240px', height: 'auto' }} /></div>
                                        <div className="db-empty-text">{t('No mails match the current filter.')}</div>
                                    </div>
                                ) : (
                                    <>
                                        <ul className="db-mail-list" data-cols={displayCols}>
                                            {threadedEnabled ? (
                                                pagedVisibleThreads.map((thread) => {
                                                    const mailsInThread = Array.isArray(thread?.mails) ? thread.mails : []
                                                    const mailIds = mailsInThread.map((mail) => mailKey(mail, selectedFolder)).filter(Boolean)

                                                    const selectedCount = mailIds.reduce(
                                                        (acc, id) => acc + (selectedMailIds.has(id) ? 1 : 0),
                                                        0,
                                                    )
                                                    const allSelected = mailIds.length > 0 && selectedCount === mailIds.length
                                                    const anySelected = selectedCount > 0
                                                    const isExpanded = expandedThreadIds.has(thread.id)
                                                    const isUnread = (thread?.unread_count || 0) > 0
                                                    const latestMail = mailsInThread.length > 0 ? mailsInThread[mailsInThread.length - 1] : null
                                                    const isThread = mailsInThread.length > 1
                                                    const childMails = isThread ? mailsInThread.slice().reverse() : []
                                                    const isAnchorSelected = !!(latestMail && sameMail(selectedMail, latestMail, selectedFolder))
                                                    const threadSender = latestMail?.name || latestMail?.address || thread?.latest_from || t('Unknown')
                                                    const threadTime = getShortTime(latestMail?.date || thread?.latest_date || '')
                                                    const threadSubject = latestMail?.subject || thread?.subject_display || t('(No Subject)')
                                                    const mailLabels = latestMail ? getMailLabels(latestMail) : []
                                                    const visibleMailLabels = mailLabels.slice(0, 2)
                                                    const remainingMailLabelCount = Math.max(0, mailLabels.length - visibleMailLabels.length)

                                                    const toggleThreadSelection = (event) => {
                                                        event.stopPropagation()
                                                        setSelectMode(true)
                                                        setSelectedMailIds((prev) => {
                                                            const next = new Set(prev)
                                                            const currentlyAll = mailIds.every((id) => next.has(id))
                                                            if (currentlyAll) mailIds.forEach((id) => next.delete(id))
                                                            else mailIds.forEach((id) => next.add(id))
                                                            return next
                                                        })
                                                        if (latestMail) setLastSelectedMailId(mailKey(latestMail, selectedFolder))
                                                    }

                                                    return (
                                                        <React.Fragment key={thread.id}>
                                                            <li
                                                                className={`db-mail-item ${isUnread ? 'unread' : ''} ${isAnchorSelected ? 'selected' : ''} ${selectMode ? 'select-mode' : ''} ${allSelected ? 'checked' : ''} ${anySelected && !allSelected ? 'partial' : ''}`}
                                                                onClick={async () => {
                                                                    if (isDraggingRef.current) return
                                                                    if (isThread) {
                                                                        setExpandedThreadIds((prev) => {
                                                                            const next = new Set(prev)
                                                                            next.add(thread.id)
                                                                            return next
                                                                        })
                                                                    }
                                                                    if (!latestMail) return
                                                                    if (isThread) {
                                                                        await attemptOpenMail(latestMail, thread.id)
                                                                    } else {
                                                                        setActiveThreadReaderId(null)
                                                                        await attemptOpenMail(latestMail)
                                                                    }
                                                                }}
                                                                draggable
                                                                onDragStart={(event) => latestMail && handleMailDragStart(event, latestMail)}
                                                                onDragEnd={handleMailDragEnd}
                                                            >
                                                                {isThread && (
                                                                    <button
                                                                        type="button"
                                                                        className={`db-thread-expander ${isExpanded ? 'expanded' : ''}`}
                                                                        onClick={(event) => {
                                                                            event.stopPropagation()
                                                                            setExpandedThreadIds((prev) => {
                                                                                const next = new Set(prev)
                                                                                if (next.has(thread.id)) next.delete(thread.id)
                                                                                else next.add(thread.id)
                                                                                return next
                                                                            })
                                                                        }}
                                                                        aria-label={isExpanded ? t('Collapse thread') : t('Expand thread')}
                                                                        aria-pressed={isExpanded}
                                                                        title={isExpanded ? t('Collapse thread') : t('Expand thread')}
                                                                    >
                                                                        <img src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                                                                    </button>
                                                                )}
                                                                <div className="db-mail-avatar-wrap">
                                                                    <Avatar
                                                                        email={latestMail?.address || ''}
                                                                        name={latestMail?.name || threadSender}
                                                                        accountId={accountId}
                                                                        size={36}
                                                                        className="db-mail-avatar"
                                                                    />
                                                                    <button
                                                                        type="button"
                                                                        className={`db-mail-avatar-toggle ${selectMode ? 'visible' : ''} ${allSelected ? 'checked' : ''} ${anySelected && !allSelected ? 'partial' : ''}`}
                                                                        onClick={toggleThreadSelection}
                                                                        aria-pressed={allSelected}
                                                                        aria-label={allSelected ? t('Unselect conversation') : t('Select conversation')}
                                                                        title={selectMode ? t('Select conversation') : t('Enter selection mode')}
                                                                    >
                                                                        <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />
                                                                    </button>
                                                                </div>
	                                                                <div className="db-mail-item-content">
	                                                                    <div className="db-mail-item-head">
	                                                                        <span className="db-mail-sender">{threadSender}</span>
	                                                                        <span className="db-mail-time">{threadTime}</span>
	                                                                    </div>
	                                                                    <span className="db-mail-subject">{threadSubject}</span>
	                                                                    {mailLabels.length > 0 && (
	                                                                        <div className="db-mail-labels" title={mailLabels.join(', ')}>
	                                                                            {visibleMailLabels.map((label) => (
	                                                                                <span key={`${thread.id}-${label}`} className="db-mail-label-chip" style={{ borderInlineStart: getLabelColor(label) ? `3px solid ${getLabelColor(label)}` : undefined }}>
	                                                                                    {label}
	                                                                                </span>
	                                                                            ))}
	                                                                            {remainingMailLabelCount > 0 && (
	                                                                                <span className="db-mail-label-chip db-mail-label-chip--more">
	                                                                                    +{remainingMailLabelCount}
	                                                                                </span>
	                                                                            )}
	                                                                        </div>
	                                                                    )}
	                                                                </div>
	                                                                {latestMail && (
	                                                                    <div className="db-mail-hover-actions">
	                                                                        <button
	                                                                            type="button"
	                                                                            className="db-mail-hover-action-btn"
	                                                                            title={t('More actions')}
	                                                                            onClick={(event) => openMailItemMenuFromButton(event, latestMail)}
	                                                                        >
	                                                                            <img src="/img/icons/three-point.svg" className="svg-icon-inline" />
	                                                                        </button>
	                                                                    </div>
	                                                                )}
	                                                            </li>
	                                                            {isExpanded && childMails.map((mail) => {
	                                                                const isChecked = selectedMailIds.has(mailKey(mail, selectedFolder))
	                                                                return (
                                                                    <li
                                                                        key={`${thread.id}-${mail.id}`}
                                                                        className={`db-mail-item db-mail-item--thread-child ${mail.seen !== true ? 'unread' : ''} ${sameMail(selectedMail, mail, selectedFolder) ? 'selected' : ''} ${selectMode ? 'select-mode' : ''} ${isChecked ? 'checked' : ''}`}
                                                                        onClick={() => {
                                                                            if (isDraggingRef.current) return
                                                                            setActiveThreadReaderId(null)
                                                                            attemptOpenMail(mail)
                                                                        }}
                                                                        onContextMenu={(event) => openMailItemMenuFromContext(event, mail)}
                                                                        draggable
                                                                        onDragStart={(event) => handleMailDragStart(event, mail)}
                                                                        onDragEnd={handleMailDragEnd}
                                                                    >
                                                                        <div className="db-mail-avatar-wrap">
                                                                            <Avatar
                                                                                email={mail.address}
                                                                                name={mail.name}
                                                                                accountId={accountId}
                                                                                size={28}
                                                                                className="db-mail-avatar"
                                                                            />
                                                                            <button
                                                                                type="button"
                                                                                className={`db-mail-avatar-toggle ${selectMode ? 'visible' : ''} ${isChecked ? 'checked' : ''}`}
                                                                                onClick={(event) => handleMailSelectionToggle(event, mailKey(mail, selectedFolder))}
                                                                                aria-pressed={isChecked}
                                                                                aria-label={isChecked ? t('Unselect mail') : t('Select mail')}
                                                                                title={selectMode ? t('Select mail') : t('Enter selection mode')}
                                                                            >
                                                                                <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />
                                                                            </button>
                                                                        </div>
	                                                                        <div className="db-mail-item-content">
	                                                                            <div className="db-mail-item-head">
	                                                                                <span className="db-mail-sender">{mail.name || mail.address || t('Unknown')}</span>
	                                                                                <span className="db-mail-time">{getShortTime(mail.date)}</span>
	                                                                            </div>
	                                                                            <span className="db-mail-subject">{mail.flagged && <span title={t('Starred')}>★ </span>}{mail.subject || t('(No Subject)')}</span>
	                                                                        </div>
	                                                                        <div className="db-mail-hover-actions">
	                                                                            <button
	                                                                                type="button"
	                                                                                className="db-mail-hover-action-btn"
	                                                                                title={t('More actions')}
	                                                                                onClick={(event) => openMailItemMenuFromButton(event, mail)}
	                                                                            >
	                                                                                <img src="/img/icons/three-point.svg" className="svg-icon-inline" />
	                                                                            </button>
	                                                                        </div>
	                                                                    </li>
	                                                                )
	                                                            })}
	                                                        </React.Fragment>
                                                    )
                                                })
                                            ) : (
                                                pagedVisibleMails.map((mail) => {
                                                    const isChecked = selectedMailIds.has(mailKey(mail, selectedFolder))
                                                    const mailLabels = getMailLabels(mail)
                                                    const visibleMailLabels = mailLabels.slice(0, 2)
                                                    const remainingMailLabelCount = Math.max(0, mailLabels.length - visibleMailLabels.length)

                                                    return (
                                                        <li
                                                            key={mailKey(mail, selectedFolder)}
                                                            className={`db-mail-item ${mail.seen !== true ? 'unread' : ''} ${sameMail(selectedMail, mail, selectedFolder) ? 'selected' : ''} ${selectMode ? 'select-mode' : ''} ${isChecked ? 'checked' : ''}`}
                                                            onClick={() => {
                                                                if (isDraggingRef.current) return
                                                                attemptOpenMail(mail)
                                                            }}
                                                            onContextMenu={(event) => openMailItemMenuFromContext(event, mail)}
                                                            draggable
                                                            onDragStart={(event) => handleMailDragStart(event, mail)}
                                                            onDragEnd={handleMailDragEnd}
                                                        >
                                                            <div className="db-mail-avatar-wrap">
                                                                <Avatar
                                                                    email={mail.address}
                                                                    name={mail.name}
                                                                    accountId={accountId}
                                                                    size={36}
                                                                    className="db-mail-avatar"
                                                                />
                                                                <button
                                                                    type="button"
                                                                    className={`db-mail-avatar-toggle ${selectMode ? 'visible' : ''} ${isChecked ? 'checked' : ''}`}
                                                                    onClick={(event) => handleMailSelectionToggle(event, mailKey(mail, selectedFolder))}
                                                                    aria-pressed={isChecked}
                                                                    aria-label={isChecked ? t('Unselect mail') : t('Select mail')}
                                                                    title={selectMode ? t('Select mail') : t('Enter selection mode')}
                                                                >
                                                                    <img src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />
                                                                </button>
                                                            </div>
	                                                            <div className="db-mail-item-content">
	                                                                <div className="db-mail-item-head">
	                                                                    <span className="db-mail-sender">{mail.name || mail.address || t('Unknown')}</span>
	                                                                    <span className="db-mail-time">{getShortTime(mail.date)}</span>
	                                                                </div>
	                                                                <span className="db-mail-subject">{mail.flagged && <span title={t('Starred')}>★ </span>}{mail.subject || t('(No Subject)')}</span>
	                                                                {mailLabels.length > 0 && (
	                                                                    <div className="db-mail-labels" title={mailLabels.join(', ')}>
	                                                                        {visibleMailLabels.map((label) => (
	                                                                            <span key={`${mail.id}-${label}`} className="db-mail-label-chip" style={{ borderInlineStart: getLabelColor(label) ? `3px solid ${getLabelColor(label)}` : undefined }}>
	                                                                                {label}
	                                                                            </span>
	                                                                        ))}
	                                                                        {remainingMailLabelCount > 0 && (
	                                                                            <span className="db-mail-label-chip db-mail-label-chip--more">
	                                                                                +{remainingMailLabelCount}
	                                                                            </span>
	                                                                        )}
	                                                                    </div>
	                                                                )}
	                                                            </div>
	                                                            <div className="db-mail-hover-actions">
	                                                                <button
	                                                                    type="button"
	                                                                    className="db-mail-hover-action-btn"
	                                                                    title={t('More actions')}
	                                                                    onClick={(event) => openMailItemMenuFromButton(event, mail)}
	                                                                >
	                                                                    <img src="/img/icons/three-point.svg" className="svg-icon-inline" />
	                                                                </button>
	                                                            </div>
	                                                        </li>
	                                                    )
	                                                })
	                                            )}
                                        </ul>
                                        {folderContextMenu?.folder && (() => {
                                            const folderRole = mailboxRoles[folderContextMenu.folder]
                                            const folderLabel = folderInfo(folderContextMenu.folder, folderRole).label
                                            const isTrash = folderRole === 'trash' || folderLabel === 'Trash'
                                            const isSpam = folderRole === 'junk' || folderRole === 'spam' || folderLabel === 'Spam'
                                            return (
                                                <div ref={folderContextMenuRef}>
                                                    <div
                                                        className="db-submenu-popover db-mail-item-menu"
                                                        style={folderContextMenu.style}
                                                        onWheel={(e) => e.stopPropagation()}
                                                    >
                                                        <button
                                                            type="button"
                                                            className="db-submenu-popover__item"
                                                            onClick={() => { void handleFolderMarkAllRead(folderContextMenu.folder) }}
                                                        >
                                                            <img src="/img/icons/read.svg" alt="" className="svg-icon-inline" />
                                                            {t('Mark all as read')}
                                                        </button>
                                                        {isTrash && (
                                                            <button
                                                                type="button"
                                                                className="db-submenu-popover__item"
                                                                onClick={() => { void handleEmptyFolder(folderContextMenu.folder, 'Trash') }}
                                                            >
                                                                <img src="/img/icons/recycle-bin.svg" alt="" className="svg-icon-inline" />
                                                                {t('Empty Trash')}
                                                            </button>
                                                        )}
                                                        {isSpam && (
                                                            <button
                                                                type="button"
                                                                className="db-submenu-popover__item"
                                                                onClick={() => { void handleEmptyFolder(folderContextMenu.folder, 'Spam') }}
                                                            >
                                                                <img src="/img/icons/recycle-bin.svg" alt="" className="svg-icon-inline" />
                                                                {t('Empty Spam')}
                                                            </button>
                                                        )}
                                                    </div>
                                                </div>
                                            )
                                        })()}
                                        {recoveryStorageNotice && (
                                            <div className="db-action-notices" aria-live="polite" role="status">
                                                <div className="db-action-notice db-action-notice--warning">
                                                    <div className="db-action-notice__body">
                                                        <span className="db-action-notice__text">{recoveryStorageNotice}</span>
                                                        <div className="db-action-notice__actions">
                                                            <button type="button" className="db-action-notice__undo" onClick={() => setRecoveryStorageNotice('')}>
                                                                {t('Dismiss')}
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                        {mailItemMenuMail && (
                                            <div ref={mailItemMenuRef}>
                                                <div
                                                    className="db-submenu-popover db-mail-item-menu"
                                                    style={mailItemMenu.style}
                                                    onWheel={(e) => e.stopPropagation()}
                                                >
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuDelete}>
                                                        <img src="/img/icons/recycle-bin.svg" className="svg-icon-inline" /> {t('Delete')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuMoveToTrash}>
                                                        <img src="/img/icons/move-to-folder.svg" className="svg-icon-inline" /> {t('Move to Trash')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuArchive}>
                                                        <img src="/img/icons/archive.svg" className="svg-icon-inline" /> {t('Archive')}
                                                    </button>
                                                    {mailItemMenuMail.address?.trim() && (
                                                        <>
                                                            <button
                                                                type="button"
                                                                className="db-submenu-popover__item"
                                                                disabled={!backendReachable}
                                                                onClick={() => {
                                                                    setActiveFilter('all')
                                                                    resetBulkSelection()
                                                                    closeMailItemMenu()
                                                                    onSearchBySender(mailItemMenuMail.address.trim())
                                                                }}
                                                            >
                                                                <img src="/img/icons/search.svg" alt="" className="svg-icon-inline" />
                                                                {t('Search all from this sender')}
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="db-submenu-popover__item"
                                                                onClick={() => {
                                                                    void navigator.clipboard?.writeText(mailItemMenuMail.address.trim()).catch((err) => {
                                                                        console.warn('[DashboardPage] Failed to copy sender address:', err)
                                                                    })
                                                                    closeMailItemMenu()
                                                                }}
                                                            >
                                                                {t('Copy sender address')}
                                                            </button>
                                                        </>
                                                    )}
                                                    {mailItemMenuMail.subject?.trim() && (
                                                        <button
                                                            type="button"
                                                            className="db-submenu-popover__item"
                                                            onClick={() => {
                                                                void navigator.clipboard?.writeText(mailItemMenuMail.subject.trim()).catch((err) => {
                                                                    console.warn('[DashboardPage] Failed to copy subject:', err)
                                                                })
                                                                closeMailItemMenu()
                                                            }}
                                                        >
                                                            {t('Copy subject')}
                                                        </button>
                                                    )}
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuReply}>
                                                        <img src="/img/icons/reply.svg" className="svg-icon-inline" /> {t('Reply')}
                                                    </button>
	                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuForward}>
	                                                        <img src="/img/icons/forward.svg" className="svg-icon-inline" /> {t('Forward')}
	                                                    </button>
	                                                    <button
	                                                        type="button"
	                                                        className="db-submenu-popover__item"
	                                                        onClick={async () => {
	                                                            if (!mailItemMenuMail) return
	                                                            closeMailItemMenu()
	                                                            await openMailInTab(mailItemMenuMail)
	                                                        }}
	                                                    >
	                                                        <img src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" /> {t('Open in new tab')}
	                                                    </button>
	                                                    <button
	                                                        type="button"
	                                                        className="db-submenu-popover__item"
	                                                        onClick={async () => {
	                                                            if (!mailItemMenuMail) return
	                                                            closeMailItemMenu()
	                                                            await detachMailToWindowFromList({ stopPropagation: () => {} }, mailItemMenuMail)
	                                                        }}
	                                                    >
	                                                        <img src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" /> {t('Open in new window')}
	                                                    </button>
	                                                    <button
	                                                        type="button"
	                                                        className="db-submenu-popover__item db-mail-item-menu__submenu-trigger"
	                                                        onClick={toggleMailItemMoveMenu}
                                                    >
                                                        <span><img src="/img/icons/folder.svg" className="svg-icon-inline" /> {t('Move')}</span>
                                                        <span className="db-mail-item-menu__chevron">›</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="db-submenu-popover__item db-mail-item-menu__submenu-trigger"
                                                        onClick={toggleMailItemLabelMenu}
                                                    >
                                                        <span><img src="/img/icons/label.svg" className="svg-icon-inline" /> {t('Labels')}</span>
                                                        <span className="db-mail-item-menu__chevron">›</span>
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        trainSpamFilter(mailItemMenuMail, 'spam')
                                                        closeMailItemMenu()
                                                    }}>{t('Train filter: spam')}</button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        trainSpamFilter(mailItemMenuMail, 'clean')
                                                        closeMailItemMenu()
                                                    }}>{t('Train filter: not spam')}</button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuReadToggle}>
                                                        <img src="/img/icons/read.svg" className="svg-icon-inline" /> {mailItemReadLabel}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        setSnoozeDraft({
                                                            accountId,
                                                            key: mailKey(mailItemMenuMail, selectedFolder),
                                                            subject: mailItemMenuMail.subject || '',
                                                            date: '',
                                                        })
                                                        closeMailItemMenu()
                                                    }}>
                                                        {t('Snooze message')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        void setMailStar(mailItemMenuMail, !mailItemMenuMail.flagged)
                                                        closeMailItemMenu()
                                                    }}>
                                                        <span aria-hidden="true">{mailItemMenuMail.flagged ? '☆' : '★'}</span>
                                                        {t(mailItemMenuMail.flagged ? 'Remove star' : 'Star message')}
                                                    </button>
                                                    <button 
                                                        type="button" 
                                                        className="db-submenu-popover__item" 
                                                        onClick={() => {
                                                            setBlockSenderModal([mailItemMenuMail])
                                                            closeMailItemMenu()
                                                        }}
                                                    >
                                                        <img src="/img/icons/close.svg" className="svg-icon-inline" /> {t('Block Sender')}
                                                    </button>
                                                </div>
                                                {mailItemMenu.moveMenuOpen && (
                                                    <div
                                                        className="db-submenu-popover db-mail-item-menu"
                                                        style={mailItemMoveMenuStyle || undefined}
                                                        onWheel={(e) => e.stopPropagation()}
                                                    >
                                                        {moveFolderOptions.map((folder) => (
                                                            <button
                                                                key={folder}
                                                                type="button"
                                                                className="db-submenu-popover__item"
                                                                onClick={() => handleMailItemMenuMove(folder)}
                                                            >
                                                                {folderInfo(folder, undefined, t).label}
                                                            </button>
                                                        ))}
                                                        <div className="db-submenu-popover__divider" />
                                                        <button
                                                            type="button"
                                                            className="db-submenu-popover__item"
                                                            onClick={async () => {
                                                                if (!mailItemMenuMail) return
                                                                const name = await promptDialog(t('New folder name'))
                                                                if (!name) return
                                                                const mailboxName = applyMailboxNamespace(name, getMailboxNamespacePrefix(folders, ['Folders']))
                                                                const created = await createMailbox(mailboxName)
                                                                if (created) {
                                                                    await handleMailItemMenuMove(mailboxName)
                                                                }
                                                            }}
                                                        >
                                                            <img src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Folder')}
                                                        </button>
                                                    </div>
                                                )}
                                                {mailItemMenu.labelMenuOpen && (
                                                    renderLabelChecklist(
                                                        mailItemMenuMail ? [mailItemMenuMail] : [],
                                                        handleMailItemMenuLabelToggle,
                                                        handleMailItemMenuCreateLabel,
                                                        { className: 'db-mail-item-menu', style: mailItemLabelMenuStyle || undefined },
                                                    )
                                                )}
                                            </div>
                                        )}
                                    </>
                                )}
                                </div>

                                {!isMaillistRight && !isMailFullscreen && !mailsHidden && (
                                    <div
                                        className="db-resizer"
                                        onMouseDown={() => { isResizingList.current = true; document.body.classList.add('resizing') }}
                                        title={t('Resize mails')}
                                    />
                                )}
                            </>
                        )}
        </React.Fragment>
    )

    const centerPlanePanelNode = (
        <React.Fragment>
                        {!isMailFullscreen && (
                            <div className="db-right-panel">
                                {keyringBlocked ? null : !hasMailSource ? (
                                    <div className="db-empty-state" style={{ paddingTop: 100 }}>
                                        <div className="db-empty-icon"><img src="/img/logo/guvercin-notext-nobackground.svg" alt="guvercin" className="db-empty-logo-img" /></div>
                                        <div className="db-empty-text">
                                            {connecting
                                                ? t('Connecting...')
                                                : canUseRemoteMail
                                                    ? t('No messages loaded yet.')
                                                    : t('Offline cache is not available yet.')}
                                        </div>
                                    </div>
                                ) : inlineComposeSession ? (
                                    <ComposeMailContent
                                        draft={inlineComposeSession.draft}
                                        workspaceDraft
                                        onDraftChange={updateInlineComposeDraft}
                                        onSend={handleInlineComposeSend}
                                        onDiscard={handleInlineComposeDiscard}
                                        onOpenInTab={() => openComposeInTab(inlineComposeSession, inlineComposeSession.source)}
                                        onOpenLinkedTab={() => openLinkedComposeTab()}
                                        onOpenInWindow={() => openComposeWindow(inlineComposeSession, inlineComposeSession.source)}
                                        onOpenLinkedWindow={() => openComposeWindow(inlineComposeSession, inlineComposeSession.source, true)}
                                        accountEmail={accountEmail}
                                        accountId={accountId}
                                        showTopDiscard={true}
                                    />
                                ) : importPreview ? (
                                    <div className="db-mail-content" style={readingSettings.style}>
                                        <MailReadingControls settings={readingSettings} />
                                        <div className="db-mail-content-header">
                                            <div className="db-mail-content-subject">
                                                {importPreview?.content?.subject || importPreview?.mail?.subject || importPreview?.fileName || t('(Imported mail)')}
                                            </div>
                                            <div className="db-mail-content-actions">
                                                {renderMailItemActions(importPreview.mail, importPreview.content)}
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => openImportedMailInTab(importPreview.mail, importPreview.content)}
                                                    title={t('Move to tab')}
                                                >
                                                    <img src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />
                                                </button>
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => detachImportedMailToWindow(importPreview.mail, importPreview.content)}
                                                    title={t('Move to window')}
                                                >
                                                    <img src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />
                                                </button>
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => {
                                                        openImportedMailInCompose(importPreview.content)
                                                        setImportPreview(null)
                                                    }}
                                                    title={t('Edit')}
                                                >
                                                    <img src="/img/icons/new-mail.svg" className="svg-icon-inline" />
                                                </button>
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => setImportPreview(null)}
                                                    title={t('Close')}
                                                >
                                                    <img src="/img/icons/close.svg" className="svg-icon-inline" />
                                                </button>
                                            </div>
                                        </div>
                                        <div className="db-mail-meta">
                                            <strong>{t('From:')}</strong>{' '}
                                            {importPreview?.content?.from_name
                                                ? `${importPreview.content.from_name} <${importPreview.content.from_address}>`
                                                : (importPreview?.mail?.address || '')}
                                        </div>
                                        {!!(importPreview?.content?.cc || '').trim() && <div className="db-mail-meta"><strong>{t('CC:')}</strong> {importPreview.content.cc}</div>}
                                        {!!(importPreview?.content?.bcc || '').trim() && <div className="db-mail-meta"><strong>{t('BCC:')}</strong> {importPreview.content.bcc}</div>}
                                        <div className="db-mail-meta"><strong>{t('Date:')}</strong> {formatMailDateLong(importPreview?.content?.date || importPreview?.mail?.date)}</div>
                                        <MailAuthBanner authStatus={importPreview?.content?.auth_status} />
                                        {!!importError && (
                                            <div className="db-mail-meta" style={{ color: '#c0392b' }}>
                                                {importError}
                                            </div>
                                        )}
                                        <hr className="db-mail-divider" />
	                                        {importPreview?.content?.html_body ? (
	                                            <div className="db-mail-body-html">
	                                                <ResizableHtmlIframe title={t('Message content')} html={importPreview.content.html_body} onLinkClick={onExternalLink} accountId={accountId} />
	                                            </div>
	                                        ) : (
	                                            <div className="db-mail-body">{importPreview?.content?.plain_body || t('(No content)')}</div>
	                                        )}
                                        {importPreview?.content?.attachments?.length > 0 && (
                                            <div className="db-attachments">
                                                <div className="db-attachments__header">{t('Attachments ({{total}})', { total: importPreview.content.attachments.length })}</div>
                                                <ul className="db-attachments__list">
                                                    {importPreview.content.attachments.map((at) => (
                                                        <li key={at.id} className="db-attachments__item">
                                                            <div className="db-attachments__info">
                                                                <span className="db-attachments__name">{at.filename}</span>
                                                                <span className="db-attachments__meta">{at.content_type} · {formatBytes(at.size)}</span>
                                                            </div>
                                                            <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={undefined} />
                                                            <CalendarInvitation attachment={at} href={undefined} accountId={accountId} email={accountEmail} />
                                                            {at.data_base64 ? (
                                                                <button
                                                                    type="button"
                                                                    className="db-attachments__link"
                                                                    onClick={() => downloadAttachmentFromBase64(at)}
                                                                >
                                                                    {t('Download')}
                                                                </button>
                                                            ) : null}
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>
                                        )}
                                    </div>
                                ) : !selectedMail ? (
                                    <div className="db-empty-state">
                                        <div className="db-empty-icon"><img src="/img/logo/guvercin-notext-nobackground.svg" alt="guvercin" className="db-empty-logo-img" /></div>
                                        <div className="db-empty-text">{t('Select an email')}</div>
                                    </div>
                                ) : loadingContent ? (
                                    <div className="db-loading" style={{ paddingTop: 60 }}><div className="db-spinner" />{t('Loading content...')}</div>
                                ) : (
                                    <div className="db-mail-content" style={readingSettings.style}>
                                        <MailReadingControls settings={readingSettings} />
	                                        <div className="db-mail-content-header">
	                                            <div className="db-mail-content-subject">
	                                                {(showThreadReader && selectedThread)
	                                                    ? (selectedThread.subject_display || t('(No Subject)'))
	                                                    : (mailContent?.subject || selectedMail.subject || t('(No Subject)'))}
	                                            </div>
                                                <div className="db-mail-content-actions">
                                                    {!(showThreadReader && selectedThread) && renderMailItemActions(selectedMail, mailContent)}
                                                    <button
                                                        className="db-mail-action-btn"
                                                        onClick={() => openMailInTab(selectedMail, mailContent)}
                                                        title={t('Move to tab')}
                                                    >
                                                        <img src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />
                                                    </button>
                                                    <button
                                                        className="db-mail-action-btn"
                                                        onClick={detachMailToWindow}
                                                        title={t('Move to window')}
                                                    >
                                                        <img src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />
                                                    </button>
                                                    <button
                                                        className="db-mail-action-btn"
                                                        onClick={() => {
                                                            setSelectedMail(null)
                                                            setMailContent(null)
                                                        }}
                                                        title={t('Close')}
                                                    >
                                                        <img src="/img/icons/close.svg" className="svg-icon-inline" />
                                                    </button>
                                                </div>
	                                        </div>
                                            {renderHeadersPanelFor(selectedMail, mailContent, selectedMail?.mailbox || selectedFolder || 'INBOX')}
	                                        {showThreadReader && selectedThread ? (
	                                            <div className="db-thread-reader" aria-label={t('Conversation')}>
	                                                {(selectedThread.mails || []).slice().reverse().map((m) => {
	                                                    const id = mailKey(m, selectedFolder)
	                                                    const isOpen = threadReaderOpenIds.has(id)
	                                                    const isLoading = threadReaderLoadingIds.has(id)
	                                                    const content = threadReaderContentByIdSafe?.[id] || null
	                                                    const fromLabel = (content?.from_name || '').trim()
	                                                        ? `${content.from_name} <${content.from_address}>`
	                                                        : (m?.name ? `${m.name} <${m.address || ''}>`.trim() : (m?.address || t('Unknown')))
                                                    const dateLabel = formatMailDateLong(content?.date || m?.date || '')
                                                    const previewTo = (m?.recipient_to || '').trim()
                                                    return (
                                                        <div key={`thread-mail-${selectedThread.id}-${id}`} className={`db-thread-reader-mail ${isOpen ? 'open' : 'collapsed'}`}>
                                                            <button
                                                                type="button"
                                                                className="db-thread-reader-header"
                                                                onClick={() => toggleThreadReaderMail(m)}
                                                                aria-expanded={isOpen}
                                                            >
                                                                <div className="db-thread-reader-head-left">
                                                                    <div className="db-thread-reader-from">{fromLabel || t('Unknown')}</div>
                                                                    {!!previewTo && (
                                                                        <div className="db-thread-reader-to">
                                                                            {t('To:')} {previewTo}
                                                                        </div>
                                                                    )}
                                                                </div>
                                                                <div className="db-thread-reader-head-right">
                                                                    <div className="db-thread-reader-date">{dateLabel}</div>
                                                                    <img src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline db-thread-reader-caret" />
                                                                </div>
                                                            </button>
                                                            {isOpen && (
                                                                <div className="db-thread-reader-body">
                                                                    <div className="db-mail-content-actions db-thread-mail-item-actions">
                                                                        {renderMailItemActions(m, content)}
                                                                    </div>
                                                                    <MailAuthBanner authStatus={content?.auth_status} />
                                                                    <ListUnsubscribeBanner unsubscribe={content?.list_unsubscribe} />
                                                                    {content && id !== selectedMessageKey && !shortcutsBlocked && (
                                                                        <MarkOpenThreadMessageRead
                                                                            mail={m}
                                                                            mailId={id}
                                                                            delaySeconds={markAsReadDelaySeconds}
                                                                            markSeen={setMailsSeenState}
                                                                        />
                                                                    )}
                                                                    {isLoading && !content ? (
                                                                        <div className="db-thread-reader-loading">{t('Loading...')}</div>
                                                                    ) : !content ? (
                                                                        <div className="db-mail-body">
                                                                            <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-tertiary, #888)' }}>
                                                                                <img src="/img/icons/offline.svg" style={{ width: 48, height: 48, opacity: 0.5, marginBottom: '1rem' }} alt="" />
                                                                                <div>{remoteMailAvailable ? t('Failed to load message content.') : t('Message not downloaded for offline use.')}</div>
                                                                            </div>
                                                                        </div>
                                                                    ) : content.html_body ? (
                                                                        <div className="db-mail-body-html">
                                                                            <ResizableHtmlIframe title={`mail-content-${id}`} html={content.html_body} onLinkClick={onExternalLink} accountId={accountId} />
                                                                        </div>
                                                                    ) : (
                                                                        <div className="db-mail-body">{content.plain_body || t('(No content)')}</div>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )
                                                })}
                                            </div>
                                        ) : (
                                            <>
                                                <div className="db-mail-meta"><strong>{t('From:')}</strong> {mailContent?.from_name ? `${mailContent.from_name} <${mailContent.from_address}>` : selectedMail.address}</div>
                                                {!!(mailContent?.cc || '').trim() && <div className="db-mail-meta"><strong>{t('CC:')}</strong> {mailContent.cc}</div>}
                                                {!!(mailContent?.bcc || '').trim() && <div className="db-mail-meta"><strong>{t('BCC:')}</strong> {mailContent.bcc}</div>}
                                                <div className="db-mail-meta"><strong>{t('Date:')}</strong> {formatMailDateLong(mailContent?.date || selectedMail.date)}</div>
                                                <MailAuthBanner authStatus={mailContent?.auth_status} />
                                                <ListUnsubscribeBanner key={selectedMessageKey} unsubscribe={mailContent?.list_unsubscribe} />
                                                <hr className="db-mail-divider" />
                                                {!mailContent ? (
                                                    <div className="db-mail-body">
                                                        <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-tertiary, #888)' }}>
                                                            <img src="/img/icons/offline.svg" style={{ width: 48, height: 48, opacity: 0.5, marginBottom: '1rem' }} alt="" />
                                                            <div>{remoteMailAvailable ? t('Failed to load message content.') : t('Message not downloaded for offline use.')}</div>
                                                            <button type="button" className="db-advanced-search-btn db-advanced-search-btn--secondary" onClick={() => openMail(selectedMail)}>
                                                                {t('Retry loading message')}
                                                            </button>
                                                        </div>
                                                    </div>
                                                ) : mailContent.html_body ? (
                                                    <div className="db-mail-body-html"><iframe ref={iframeRef} title={t('Message content')} sandbox="allow-same-origin" /></div>
                                                ) : (
                                                    <div className="db-mail-body">{mailContent.plain_body || t('(No content)')}</div>
                                                )}
                                                {mailContent?.attachments?.length > 0 && (
                                                    <div className="db-attachments">
                                                        <div
                                                            className="db-attachments__header"
                                                            onClick={() => setAttachmentsExpanded(!attachmentsExpanded)}
                                                            style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', userSelect: 'none' }}
                                                        >
                                                            {attachmentsExpanded ? <img src="/img/icons/dock-shown.svg" className="svg-icon-inline" style={{ marginRight: "6px" }} /> : <img src="/img/icons/dock-hidden.svg" className="svg-icon-inline" style={{ marginRight: "6px" }} />}
                                                            {t('Attachments ({{total}})', { total: mailContent.attachments.length })}
                                                        </div>
                                                        {attachmentsExpanded && (
                                                            <ul className="db-attachments__list">
                                                                {mailContent.attachments.map((at) => (
                                                                    <li key={at.id} className="db-attachments__item">
                                                                        <div className="db-attachments__info">
                                                                            <span className="db-attachments__name">{at.filename}</span>
                                                                            <span className="db-attachments__meta">{at.content_type} · {formatBytes(at.size)}</span>
                                                                        </div>
                                                                        <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={attachmentUrl(accountId, mailContent.id, at.id, selectedMail?.mailbox || selectedFolder || 'INBOX', canUseRemoteMail, selectedMail?.uid_validity)} />
                                                                        <CalendarInvitation attachment={at} href={attachmentUrl(accountId, mailContent.id, at.id, selectedMail?.mailbox || selectedFolder || 'INBOX', canUseRemoteMail, selectedMail?.uid_validity)} accountId={accountId} email={accountEmail} />
                                                                        <button type="button"
                                                                            className="db-attachments__link"
                                                                            onClick={() => downloadApiFile(attachmentUrl(accountId, mailContent.id, at.id, selectedMail?.mailbox || selectedFolder || 'INBOX', canUseRemoteMail, selectedMail?.uid_validity), at.filename).catch(console.error)}
                                                                        >
                                                                            {t('Download')}
                                                                        </button>
                                                                    </li>
                                                                ))}
                                                            </ul>
                                                        )}
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
        </React.Fragment>
    )

    const finalCenterPlane = (
        <React.Fragment>
            {backdropNode}
            {linkedComposeTab ? (
                <div className="db-linked-compose">{centerPlanePanelNode}{centerPlaneTabNode}</div>
            ) : activeTabId ? centerPlaneTabNode : centerPlanePanelNode}
        </React.Fragment>
    );

    return (
        <ComposeEditorProvider>
        <React.Fragment>
            <LayoutFrame region={mainBarRegion} bar={injectedMainBar}>
                <LayoutFrame region={appsBarRegion} bar={injectedAppsBar}>
                    <MailDynamicLayout
                        layoutMode={layoutMode}
                        layoutData={innerLayoutData}
                        mailboxesBar={activeTabId ? null : (isMailboxesRight ? <>{mailboxesBarNode}{foldedTabsNode}</> : <>{foldedTabsNode}{mailboxesBarNode}</>)}
                        maillistBar={activeTabId ? null : maillistBarNode}
                        tabsBar={tabsBarNode}
                        toolsBar={toolsBarNode}
                        centerPlane={finalCenterPlane}
                        hideCenterPlane={isMailFullscreen && !activeTabId}
                    />
                </LayoutFrame>
            </LayoutFrame>
            <div className="db-mail-item-notices" role="status" aria-live="polite" aria-atomic="true">
                {mailItemNotice && mailItemNotice.accountId === accountId && (
                    <div className="db-action-notice db-action-notice__body">
                        <span className="db-action-notice__text">
                            {mailItemNotice.message}
                            {mailItemNotice.detail && <><br />{mailItemNotice.detail}</>}
                        </span>
                        <button
                            type="button"
                            className="db-action-notice__icon-btn"
                            aria-label={t('Dismiss')}
                            onClick={() => setMailItemNotice(null)}
                        >
                            ×
                        </button>
                    </div>
                )}
            </div>
            {snoozeDraft && snoozeDraft.accountId === accountId && (
                <dialog ref={snoozeDialog} className="db-compose-exit-panel" aria-label={t('Snooze message')}
                    onCancel={(event) => { event.preventDefault(); setSnoozeDraft(null) }}>
                    <form onSubmit={saveSnooze}>
                        <div className="db-compose-exit-panel__body">
                            <label>
                                {t('Snooze until')}{' '}
                                <input type="datetime-local" required value={snoozeDraft.date}
                                    onChange={(event) => setSnoozeDraft({ ...snoozeDraft, date: event.target.value })} />
                            </label>
                        </div>
                        <div className="db-compose-exit-panel__actions">
                            <button type="submit" className="db-advanced-search-btn">{t('Snooze message')}</button>
                            <button type="button" className="db-advanced-search-btn" onClick={() => setSnoozeDraft(null)}>{t('Cancel')}</button>
                        </div>
                    </form>
                </dialog>
            )}
            {composeExitPrompt && (
                <div className="db-advanced-search-modal" onMouseDown={() => handleComposeExitAction('cancel')}>
                    <div
                        className="db-compose-exit-panel"
                        onMouseDown={(event) => event.stopPropagation()}
                        role="dialog"
                        aria-modal="true"
                        aria-label={t('Leave message')}
                    >
                        <div className="db-compose-exit-panel__header">
                            <div className="db-compose-exit-panel__title">{t('Unsaved Changes')}</div>
                        </div>
                        <div className="db-compose-exit-panel__body">
                            {t('This message has unsaved changes. Do you want to save it to drafts or discard?')}
                        </div>
                        <div className="db-compose-exit-panel__actions">
                            <button
                                type="button"
                                className="db-advanced-search-btn db-compose-exit-panel__btn db-compose-exit-panel__btn--send"
                                onClick={() => handleComposeExitAction('send')}
                                disabled={composeActionBusy}
                            >
                                {composeActionBusy ? t('Working...') : t('Send')}
                            </button>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-compose-exit-panel__btn db-compose-exit-panel__btn--save"
                                onClick={() => handleComposeExitAction('save')}
                                disabled={composeActionBusy}
                            >
                                {composeActionBusy ? t('Working...') : t('Save to Drafts')}
                            </button>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary db-compose-exit-panel__btn"
                                onClick={() => handleComposeExitAction('discard')}
                                disabled={composeActionBusy}
                            >
                                {t('Discard')}
                            </button>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary db-compose-exit-panel__btn"
                                onClick={() => handleComposeExitAction('cancel')}
                                disabled={composeActionBusy}
                            >
                                {t('Continue Editing')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {blockSenderModal && (
                <div className="db-advanced-search-modal" onMouseDown={() => setBlockSenderModal(null)}>
                    <div
                        className="db-compose-exit-panel"
                        onMouseDown={(event) => event.stopPropagation()}
                        role="dialog"
                        aria-modal="true"
                        style={{ minWidth: '400px' }}
                    >
                        <div className="db-compose-exit-panel__header">
                            <div className="db-compose-exit-panel__title">{t('Block Sender')}</div>
                            <button type="button" className="db-advanced-search-panel__close" onClick={() => setBlockSenderModal(null)}>
                                <img src="/img/icons/close.svg" className="svg-icon-inline" />
                            </button>
                        </div>
                        <div className="db-compose-exit-panel__body" style={{ paddingBottom: '8px' }}>
                            <p style={{ margin: '0 0 12px 0' }}>{t('What would you like to do with emails from this sender?')}</p>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', color: 'var(--text-color)' }}>
                                <input 
                                    type="checkbox" 
                                    checked={blockSenderApplyExisting}
                                    onChange={e => setBlockSenderApplyExisting(e.target.checked)}
                                />
                                {t('Apply to all existing emails from this sender')}
                            </label>
                        </div>
                        <div className="db-compose-exit-panel__actions" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '8px', padding: '16px' }}>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                onClick={() => handleBlockSenderAction(blockSenderModal, 'Spam')}
                            >
                                {t('Move to Spam')}
                            </button>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                onClick={() => handleBlockSenderAction(blockSenderModal, 'Trash')}
                            >
                                {t('Move to Trash')}
                            </button>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                onClick={() => handleBlockSenderAction(blockSenderModal, 'Delete')}
                            >
                                {t('Delete Completely')}
                            </button>
                            <button
                                type="button"
                                className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                onClick={() => handleBlockSenderAction(blockSenderModal, 'Archive')}
                            >
                                {t('Archive')}
                            </button>
                            <div style={{ display: 'flex', gap: '8px' }}>
                                <select 
                                    className="db-advanced-search-input" 
                                    style={{ flex: 1 }}
                                    value={blockSenderSelectedFolder}
                                    onChange={e => setBlockSenderSelectedFolder(e.target.value)}
                                >
                                    <option value="" disabled>{t('Select Folder...')}</option>
                                    {folders.map(f => (
                                        <option key={f} value={f}>{folderInfo(f, undefined, t).label}</option>
                                    ))}
                                </select>
                                <button
                                    type="button"
                                    className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                    onClick={() => handleBlockSenderAction(blockSenderModal, 'Folder')}
                                >
                                    {t('Move')}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </React.Fragment>
        </ComposeEditorProvider>
    )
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

export default DashboardPage
