// The mail workspace: folder tree, message list, reading pane and the inline
// composer. Split out of DashboardPage.jsx, which mounts it.
import { useTranslation } from 'react-i18next'
import LocalAiPanel from '../../components/LocalAiPanel.jsx'
import { useLocalAiPreferences } from '../../utils/localAiApi.js'
import MailReadingControls, { useMailReadingSettings } from '../../components/MailReadingControls.jsx'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { mailKey, mailQuery, queueMailActions, sameMail } from '../../utils/mailIdentity.js'
import { MAX_SPAM_EXAMPLES, buildSpamModel, isLikelySpam, spamFeatures } from '../../utils/spamModel.js'
import { apiFetch } from '../../utils/api'
import { intersectVisibleSelection } from '../../utils/mailSafety.js'
import { buildThreads } from '../../utils/threading.js'
import { MAIL_LIST_ESTIMATED_ROW_HEIGHT, computeMailListWindow, nextMailRowHeight, scrollTopForMailIndex, shouldWindowMailList } from '../../utils/mailListWindow.js'
import { applyDraftMessageContext, createComposeWindowLabel, getComposeTitle, listenForComposeWindowAck, isComposeDraftDirty, isComposeDraftModified, normalizeComposeDraft, parseComposeBody, parseComposeRecipients, recallDraftMessageContext } from '../../utils/compose.js'
import { invoke } from '@tauri-apps/api/core'
import { requestNewCompose, subscribeMailto } from '../../utils/mailtoInbox.js'
import { autoCcRecipients, buildNewMailFields, buildReplyPlainBody, getComposeSettings } from '../../utils/composeSettings.js'
import { hasShownDefaultPrompt, isDefaultMailClient, markDefaultPromptShown, setAsDefaultMailClient } from '../../utils/defaultMailClient.js'
import { buildHeaderFallback, buildHeadersFileName, fullMessageFromRawBytes, mailHeadersKey } from '../../utils/mailHeaders.js'
import { copyTextToClipboard, installIframeLinkInterceptor, sanitizeMailHtml } from '../../utils/externalLinks.js'
import MailHeadersPanel from '../../components/MailHeadersPanel.jsx'
import { subscribeEml } from '../../utils/emlInbox.js'
import { adaptInlineEmailColors, buildDarkEmailStyleSheet, hasDarkEmailStyles } from '../../utils/darkMailTheme.js'
import { getSystemPreferredThemeName } from '../../theme/themeManager.js'
import { getMailSanitizeOptions } from '../../utils/mailRenderOptions.js'
import { defaultMailboxSidebarPriority, indexInOrderIgnoreCase } from '../../utils/mailboxes'
import { requestNewEvent, requestNewTask } from '../../utils/crossLinks.js'
import { getActiveComboMap, matchShortcut } from '../../utils/keyboardShortcuts.js'
import { createShortcutRegistry } from '../../utils/shortcutRegistry.js'
import EmptyState from '../../components/common/EmptyState.jsx'
import './MailSidebarExtras.css'
import ComposeFormatTools from '../../components/ComposeFormatTools.jsx'
import ComposeMailContent from '../../components/ComposeMailContent.jsx'
import OfficeAttachmentPreview from '../../components/OfficeAttachmentPreview.jsx'
import CalendarInvitation from '../../components/CalendarInvitation.jsx'
import Avatar from '../../components/Avatar.jsx'
import { ComposeEditorProvider } from '../../context/ComposeEditorContext.jsx'
import { CollapsedTab, buildAdvancedSearchPayload, EMPTY_OBJECT, LABEL_NAMESPACE_ROOTS, LayoutFrame, MAIL_FILTER_OPTIONS, MAIL_IDS_DRAG_MIME, MAIL_SORT_OPTIONS, MailDynamicLayout, MarkOpenThreadMessageRead, ROLE_SIDEBAR_PRIORITY, ResizableHtmlIframe, SubmenuBar, applyMailboxNamespace, attachmentUrl, createComposeSessionId, downloadMailAttachment, fetchMessageContent, folderDisplayName, folderInfo, formatBytes, getMailCategory, getMailLabels, getMailType, getMailboxNamespacePrefix, getSortDirectionLabel, isCurrentLabelMailbox, isLabelMailbox, isMailboxSectionRoot, isMoveTargetMailbox, isValidImapLabelKeyword, normalizeMailText, normalizeToolbarStyle, parseDraggedMailIds, requestWindowClose, resizeIframeToContent, stripLabelMailboxNamespace, systemHour12Preference, toggleMailLabelState } from './dashboardShared.jsx'
import { buildExportBaseName, buildFallbackEmlContent, buildMailHtmlDocument, buildMailPlainText, buildSimplePdfBytes, buildVisualPdfBytesFromHtml, htmlToPlainText, printMailHtml, saveBlobWithPicker } from '../../utils/mailExport.js'
import { uiLocale } from '../../utils/uiLocale.js'
import { confirmDialog, promptDialog } from '../../utils/dialog.js'
import { notify } from '../../utils/notify.js'
import MailAuthBanner from '../../components/MailAuthBanner.jsx'
import ListUnsubscribeBanner from '../../components/ListUnsubscribeBanner.jsx'
import SenderScreenerBanner from '../../components/SenderScreenerBanner.jsx'
import FollowUpBanner from '../../components/FollowUpBanner.jsx'
import SmartInboxTabs from '../../components/SmartInboxTabs.jsx'
import SavedSearchesList from '../../components/SavedSearchesList.jsx'
import { classifyMail } from '../../utils/smartInbox.js'
import { mailToEvent, mailToTask } from '../../utils/mailToItem.js'
import { normalizeSenderAddress, setSenderDecision } from '../../utils/senderScreener.js'
import { fetchContacts } from '../../utils/contactsApi.js'
import { foldQuotesInDocument } from '../../utils/quoteDetect.js'
import QuoteFold from '../../components/reader/QuoteFold.jsx'
import ComposeInline from '../../components/ComposeInline.jsx'
import ThreadConversationView from '../../components/ThreadConversationView.jsx'
import { trackWaiting } from '../../utils/waitingApi.js'
import { folderKind } from '../../utils/threadApi.js'

// Own this iframe so the color toggle updates the live document, including
// any remote images the user has already loaded and any expanded quotes.
function ReadingHtmlMail({ html, title, accountId, onLinkClick, dark, foldQuotes = false }) {
    const { t } = useTranslation()
    const [showOriginal, setShowOriginal] = useState(false)
    const frameCleanup = useRef(null)
    const readerStyle = useRef(null)
    const scheme = dark && !showOriginal ? 'dark' : 'light'
    const srcDoc = useMemo(() => sanitizeMailHtml(html, {
        ...getMailSanitizeOptions(accountId, t),
        // Skip the sanitizer's blanket color rules while retaining its CSP,
        // remote asset controls and neutralized links.
        forPrint: true,
    }), [accountId, html, t])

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
        const disposeLinks = installIframeLinkInterceptor(iframe, onLinkClick)
        frameCleanup.current = () => {
            doc.removeEventListener('toggle', resize, true)
            doc.removeEventListener('load', resize, true)
            doc.removeEventListener('error', resize, true)
            disposeLinks()
        }
    }

    return (
        <div className="db-mail-body-html">
            {dark && (
                <button
                    type="button"
                    className="db-advanced-search-btn db-advanced-search-btn--secondary"
                    onClick={() => setShowOriginal((original) => !original)}
                >
                    {showOriginal ? t('Adapt to dark mode') : t('View in light mode')}
                </button>
            )}
            <iframe
                title={title}
                sandbox="allow-same-origin"
                referrerPolicy="no-referrer"
                srcDoc={srcDoc}
                style={{ colorScheme: scheme }}
                onLoad={handleLoad}
            />
        </div>
    )
}

export function MailSection({
    quickReplyRequested, setQuickReplyRequested,
    injectedMainBar,
    injectedAppsBar,
    appLayout,
    onExternalLink,
    accountId,
    accountEmail,
    activeSnoozes,
    saveSnoozes,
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
	    openMail, detachMailToWindow, detachMailToWindowFromList, getShortTime,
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
    refreshRef,
    onApplySavedSearch,
    outboxCounts = null,
    onOpenOutbox,
    onImportMail,
    onOpenAttachments,
    waitingCounts = null,
    onOpenWaiting,
    onWaitingChanged,
    followUpRequest = null,
    onFollowUpHandled,
    onOpenMessageAt,
    folderActions = null,
}) {
    const { t } = useTranslation()
    const localAi = useLocalAiPreferences()
    const readingSettings = useMailReadingSettings()
    const [darkReader, setDarkReader] = useState(false)
    useLayoutEffect(() => {
        const root = document.documentElement
        const update = () => {
            const theme = root.dataset.theme
            setDarkReader(theme === 'dark' || (theme !== 'light' && getSystemPreferredThemeName() === 'dark'))
        }
        update()
        const observer = new MutationObserver(update)
        observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
        return () => observer.disconnect()
    }, [])

    const hasFolderAccess = folders.length > 0
    const hasMailSource = canUseRemoteMail || hasFolderAccess
    const safeToolbarStyle = normalizeToolbarStyle(toolbarStyle)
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
    const saveSnooze = (event) => {
        event.preventDefault()
        if (snoozeDraft.accountId !== accountId) {
            setSnoozeDraft(null)
            return
        }
        const until = new Date(snoozeDraft.date).getTime()
        if (!(until > Date.now())) {
            notify.warning(t('Choose a future snooze time.'))
            return
        }
        if (!saveSnoozes([...activeSnoozes.filter((entry) => entry.key !== snoozeDraft.key),
            { key: snoozeDraft.key, subject: snoozeDraft.subject, until }])) return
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
            notify.error(t('Could not save spam feedback.'))
        }
    }

    const filteredMails = useMemo(() => {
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

    const [smartCategory, setSmartCategory] = useState('all')
    const showSmartTabs = listMode !== 'search' && (selectedFolder || 'INBOX').toUpperCase() === 'INBOX'
    const activeCategory = showSmartTabs ? smartCategory : 'all'
    const visibleMails = useMemo(
        () => (activeCategory === 'all'
            ? filteredMails
            : filteredMails.filter((mail) => classifyMail(mail) === activeCategory)),
        [activeCategory, filteredMails],
    )
    const selectSmartCategory = (category) => {
        setSmartCategory(category)
        setCurrentPage(1)
        setSelectMode(false)
        setSelectedMailIds(new Set())
    }

    // Known contacts skip the new-sender prompt, which waits until they load.
    const [contactEmails, setContactEmails] = useState(null)
    useEffect(() => {
        if (!accountId) return undefined
        let cancelled = false
        fetchContacts(accountId)
            .then((rows) => {
                if (cancelled) return
                const emails = rows.flatMap((row) => (row.card?.emails || []).map((entry) => entry.value))
                setContactEmails({ accountId, emails })
            })
            .catch((error) => console.warn('Could not load contacts for sender screening:', error))
        return () => { cancelled = true }
    }, [accountId])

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
    // Bulk actions only ever target selected messages that are visible under
    // the active filter/search/category; hidden selections are never mutated.
    const visibleMailKeys = useMemo(
        () => new Set(visibleMails.map((mail) => mailKey(mail, selectedFolder))),
        [selectedFolder, visibleMails],
    )
    const visibleMailKeysRef = useRef(visibleMailKeys)
    visibleMailKeysRef.current = visibleMailKeys
    const getVisibleMailKeys = useCallback(() => visibleMailKeysRef.current, [])
    const isBulkSelection = selectMode && selectedMailIds.size > 0
    const actionableMails = useMemo(() => {
        if (isBulkSelection) {
            const keys = new Set(intersectVisibleSelection(selectedMailIds, visibleMailKeys))
            return visibleMails.filter((mail) => keys.has(mailKey(mail, selectedFolder)))
        }
        if (selectedMail) return [selectedMail]
        return []
    }, [isBulkSelection, selectedFolder, selectedMailIds, selectedMail, visibleMailKeys, visibleMails])
    const actionableMailIds = actionableMails.map((mail) => mailKey(mail, selectedFolder))
    const bulkVisibilityGuard = isBulkSelection ? { getVisibleKeys: getVisibleMailKeys } : {}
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

        return new Intl.DateTimeFormat(uiLocale(), options).format(dt)
    }, [])

    const createEmptyComposeDraft = useCallback((draft = {}) => normalizeComposeDraft(draft), [])
    const closeComposeExitPrompt = useCallback(() => {
        setComposeActionBusy(false)
        setComposeExitPrompt(null)
    }, [])

    const prefixSubject = (prefix, subject) => {
        const baseSubject = (subject || '(No Subject)').trim()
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

    const hydrateComposeDraftFromSavedMail = useCallback((mail, content) => createEmptyComposeDraft(applyDraftMessageContext({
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
    // Reply/forward context the server-side draft format cannot carry.
    }, recallDraftMessageContext({ accountId, draftId: content?.id || mail?.id }))), [accountEmail, accountId, createEmptyComposeDraft, selectedFolder])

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
            setInlineComposeSession(null)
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
        let ackListener = null
        let requestedLabel = ''
        try {
            nextComposeWindowId.current += 1
            // Unique per window: a counter restarts with the page, and a reused
            // label made Rust focus the old window and drop this draft.
            const label = createComposeWindowLabel()
            requestedLabel = label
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

            const { listen } = await import('@tauri-apps/api/event')
            ackListener = await listenForComposeWindowAck(listen)
            const openedLabel = await invoke('open_compose_window', {
                label,
                composeDataJson,
            })
            const windowLabel = typeof openedLabel === 'string' && openedLabel ? openedLabel : label

            if (linkedEditor) return true
            // Only drop the source draft once the window confirms it holds the
            // payload; otherwise the draft stays where it is.
            const received = await ackListener.waitFor(windowLabel)
            if (!received) {
                notify.error(t('The compose window did not open. Your draft was kept here.'))
                return false
            }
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
        } finally {
            ackListener?.stop()
            if (requestedLabel) {
                try { localStorage.removeItem(`compose_data_${requestedLabel}`) } catch { /* ignore */ }
            }
        }
    }, [accountEmail, accountId, closeComposeTab, createEmptyComposeDraft, inlineComposeSession, setInlineComposeSession, setMailContent, setSelectedMail, t, tabs, updateComposeTabDraft])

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
        // Keep any open inline draft: it moves to a compose tab instead of
        // being replaced (and lost) by the imported message.
        }, { preserveExisting: true })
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
                notify.error(t('Could not load the saved draft.'))
                return
            }
            openInlineCompose({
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
            notify.warning(error?.message || t('One or more recipient addresses are invalid.'))
            return false
        }
        if (payload.to.length + payload.cc.length + payload.bcc.length === 0) {
            notify.warning(t('Please add at least one recipient.'))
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
                    notify.error(error?.message || t('Failed to send email.'))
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
            notify.error(error?.message || t('Failed to complete compose action.'))
        } finally {
            setComposeActionBusy(false)
        }
    }, [accountId, closeComposeExitPrompt, closeComposeTarget, composeExitPrompt, continueComposeExitIntent, enqueueDelayedSend, saveComposeDraft, t])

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
    }, [fetchMailRawBytes, formatMailDateLong, selectedFolder, t])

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
        const subject = content?.subject || mail.subject || '(No Subject)'
        const date = content?.date || mail.date
        const body = content?.plain_body || htmlToPlainText(content?.html_body) || '(No content)'
        return [
            `From: ${fromLabel || 'Unknown'}`,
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
                notify.error(error?.message || t('The file action failed.'))
            }
        } finally {
            setFileActionLoading('')
        }
    }, [fileActionLoading, loadMailContentForDraft, selectedMail, t])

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

    const handleDownloadEml = useCallback(() => {
        runFileAction('eml', async (mail, content) => {
            const rawBytes = await fetchMailRawBytes(mail)
            const fileName = `${buildExportBaseName(mail, content)}.eml`
            const blob = rawBytes
                ? new Blob([rawBytes], { type: 'message/rfc822' })
                : new Blob(
                    [buildFallbackEmlContent(mail, content)],
                    { type: 'message/rfc822;charset=utf-8' },
                )

            await saveBlobWithPicker(blob, {
                suggestedName: fileName,
                types: [{ description: 'EML file', accept: { 'message/rfc822': ['.eml'] } }],
            })
        })
    }, [fetchMailRawBytes, runFileAction])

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
            notify.error(t('Failed to download attachment.'))
        }
    }, [t, triggerBrowserDownload])

    const alertAttachmentDownloadFailed = useCallback(() => {
        notify.error(t('Failed to download attachment.'))
    }, [t])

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
            notify.warning(t('Please select a .eml or .msg file.'))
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
                throw new Error(text || 'Import failed.')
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
            notify.error(msg)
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
            notify.warning(t('Label name contains characters not supported by IMAP keywords.'))
            return null
        }
        return labelKey
    }, [t])

    const createLabel = useCallback(async (relativeName) => {
        const labelKey = (relativeName || '').trim().replace(/^\/+|\/+$/g, '')
        if (!labelKey) return null
        if (!isValidImapLabelKeyword(labelKey)) {
            notify.warning(t('Label name contains characters not supported by IMAP keywords.'))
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
        if (failed.length > 0) notify.error(t('Could not queue {{count}} message actions.', { count: failed.length }))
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
                            <span className="db-label-popover__check">{option.state === 'checked' ? <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : (option.state === 'indeterminate' ? <img alt="" src="/img/icons/choice-unchoosen.svg" className="svg-icon-inline" /> : '')}</span>
                            <span className="db-label-popover__label">{option.labelLabel}</span>
                        </button>
                    ))
                )}
                <div className="db-submenu-popover__divider" />
                <button type="button" className="db-submenu-popover__item" onClick={onCreateLabel}>
                    <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Label')}
                </button>
            </div>
        )
    }, [buildLabelSelectionStates, t])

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
                ? intersectVisibleSelection(selectedMailIds, getVisibleMailKeys())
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
        } catch {

        }

        try {
            event.dataTransfer.effectAllowed = 'copyMove'
        } catch {

        }

        try {
            event.dataTransfer.setData(MAIL_IDS_DRAG_MIME, JSON.stringify({ ids }))
        } catch {

        }

    }, [createMailDragPreview, getVisibleMailKeys, selectedFolder, selectedMailIds])

    const handleMailDragEnd = useCallback(() => {
        isDraggingRef.current = false
        setDragOverTarget(null)
        if (dragPreviewRef.current) {
            dragPreviewRef.current.remove()
            dragPreviewRef.current = null
        }
    }, [])

    // ─── Windowed rendering of large pages ────────────────────────────
    // A page of more than MAIL_LIST_WINDOW_THRESHOLD flat mails renders only
    // the rows on screen plus overscan; two spacers keep the scroll height and
    // every row's position as in the full list. Rows share one measured height
    // (the tallest seen, so label chips never clip). Smaller pages and the
    // threaded view render exactly as before.
    const [mailListNode, setMailListNode] = useState(null)
    const mailListWindowed = !threadedEnabled && shouldWindowMailList(pagedVisibleMails.length)
    const mailListLayoutKey = JSON.stringify([accountId, selectedFolder, displayCols])
    const [mailListViewport, setMailListViewport] = useState({ top: 0, height: 0 })
    const [mailRowMetrics, setMailRowMetrics] = useState({ key: '', height: 0, gap: 0, paddingTop: 0 })
    const mailRowHeight = mailRowMetrics.key === mailListLayoutKey ? mailRowMetrics.height : 0
    const mailListFrameRef = useRef(0)

    const readMailListViewport = useCallback(() => {
        mailListFrameRef.current = 0
        // Mid-drag the window holds still so the dragged row stays mounted
        // and receives its dragend; the document listener catches up after.
        if (!mailListNode || isDraggingRef.current) return
        const top = mailListNode.scrollTop
        const height = mailListNode.clientHeight
        setMailListViewport((prev) => (prev.top === top && prev.height === height ? prev : { top, height }))
    }, [mailListNode])
    const handleMailListScroll = useCallback(() => {
        if (!mailListFrameRef.current) mailListFrameRef.current = requestAnimationFrame(readMailListViewport)
    }, [readMailListViewport])

    useLayoutEffect(() => {
        if (!mailListWindowed || !mailListNode) return undefined
        readMailListViewport()
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(handleMailListScroll) : null
        observer?.observe(mailListNode)
        document.addEventListener('dragend', handleMailListScroll)
        return () => {
            observer?.disconnect()
            document.removeEventListener('dragend', handleMailListScroll)
            if (mailListFrameRef.current) cancelAnimationFrame(mailListFrameRef.current)
            mailListFrameRef.current = 0
        }
    }, [handleMailListScroll, mailListNode, mailListWindowed, readMailListViewport])

    const mailListWindow = useMemo(() => {
        if (!mailListWindowed) return null
        return computeMailListWindow({
            count: pagedVisibleMails.length,
            cols: displayCols,
            rowHeight: mailRowHeight || MAIL_LIST_ESTIMATED_ROW_HEIGHT,
            gap: mailRowMetrics.gap,
            paddingTop: mailRowMetrics.paddingTop,
            scrollTop: mailListViewport.top,
            viewportHeight: mailListViewport.height || window.innerHeight,
        })
    }, [displayCols, mailListViewport, mailListWindowed, mailRowHeight, mailRowMetrics.gap, mailRowMetrics.paddingTop, pagedVisibleMails.length])
    const renderedMails = useMemo(
        () => (mailListWindow ? pagedVisibleMails.slice(mailListWindow.start, mailListWindow.end) : pagedVisibleMails),
        [mailListWindow, pagedVisibleMails],
    )
    // Measure whenever other rows render, before paint: a newly rendered
    // taller row grows the shared height at once.
    useLayoutEffect(() => {
        if (!mailListWindowed || !mailListNode) return
        const listStyle = window.getComputedStyle(mailListNode)
        const gap = parseFloat(listStyle.rowGap) || 0
        const paddingTop = parseFloat(listStyle.paddingTop) || 0
        const rows = mailListNode.querySelectorAll(':scope > li.db-mail-item')
        const measured = []
        if (rows.length && displayCols > 1) {
            // Grid cards have a fixed height from the stylesheet.
            rows.forEach((row) => measured.push(row.offsetHeight))
        } else if (rows.length) {
            const rowStyle = window.getComputedStyle(rows[0])
            const frame = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth']
                .reduce((sum, key) => sum + (parseFloat(rowStyle[key]) || 0), 0)
            const minHeight = parseFloat(rowStyle.minHeight) || 0
            rows.forEach((row) => {
                // The content's own height: a forced row height cannot hide it.
                let inner = 0
                for (const child of row.children) inner = Math.max(inner, child.offsetHeight)
                measured.push(Math.max(minHeight, inner + frame))
            })
        }
        setMailRowMetrics((prev) => {
            const height = nextMailRowHeight(prev.key === mailListLayoutKey ? prev.height : 0, measured)
            if (prev.key === mailListLayoutKey && prev.height === height && prev.gap === gap && prev.paddingTop === paddingTop) {
                return prev
            }
            return { key: mailListLayoutKey, height, gap, paddingTop }
        })
    }, [displayCols, mailListLayoutKey, mailListNode, mailListWindowed, renderedMails])

    // Single-column rows only: grid cards are already fixed by the stylesheet.
    const windowedRowStyle = useMemo(
        () => (mailListWindowed && displayCols === 1 && mailRowHeight ? { height: mailRowHeight, flexShrink: 0 } : undefined),
        [displayCols, mailListWindowed, mailRowHeight],
    )

    // J/K (and any other selection change) scrolls the selected row into view
    // with the least movement; a row already on screen leaves the list alone.
    const selectedPagedIndex = !threadedEnabled && selectedGlobalIndex >= pageStart
        && selectedGlobalIndex < pageStart + pagedVisibleMails.length
        ? selectedGlobalIndex - pageStart
        : -1
    const lastRevealedMailRef = useRef(null)
    const selectedPagedMailKey = selectedPagedIndex < 0 ? '' : mailKey(pagedVisibleMails[selectedPagedIndex], selectedFolder)
    useLayoutEffect(() => {
        if (!mailListWindowed || !mailListNode || selectedPagedIndex < 0 || !mailRowHeight || !mailListViewport.height) {
            lastRevealedMailRef.current = null
            return
        }
        const revealKey = JSON.stringify([mailListLayoutKey, pageStart, selectedPagedIndex, selectedPagedMailKey])
        if (lastRevealedMailRef.current?.node === mailListNode && lastRevealedMailRef.current.key === revealKey) return
        lastRevealedMailRef.current = { node: mailListNode, key: revealKey }
        const next = scrollTopForMailIndex({
            index: selectedPagedIndex,
            count: pagedVisibleMails.length,
            cols: displayCols,
            rowHeight: mailRowHeight || MAIL_LIST_ESTIMATED_ROW_HEIGHT,
            gap: mailRowMetrics.gap,
            paddingTop: mailRowMetrics.paddingTop,
            scrollTop: mailListNode.scrollTop,
            viewportHeight: mailListNode.clientHeight,
        })
        if (next !== mailListNode.scrollTop) {
            mailListNode.scrollTop = next
            handleMailListScroll()
        }
    }, [displayCols, handleMailListScroll, mailListLayoutKey, mailListNode, mailListWindowed, mailRowHeight, mailRowMetrics.gap, mailRowMetrics.paddingTop, mailListViewport.height, pageStart, pagedVisibleMails.length, selectedPagedIndex, selectedPagedMailKey])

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
                notify.error(t('Could not load the saved draft.'))
                return
            }
            openComposeInTab({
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
        // A mail file opened from the OS (or the import preview) must never
        // discard the inline draft being written. An edited draft is written
        // to recovery storage first and then moved, unchanged, into its own
        // compose tab, so the latest edits survive and stay one click away.
        const session = inlineComposeSession
        const preservedDraftTabs = []
        if (session) {
            const hasMeaningfulChanges = session.baselineDraft
                ? isComposeDraftModified(session.draft, session.baselineDraft)
                : isComposeDraftDirty(session.draft)
            if (hasMeaningfulChanges) {
                if (accountId) {
                    try {
                        localStorage.setItem(
                            `compose_recovery_${accountId}_inline`,
                            JSON.stringify({ savedAt: Date.now(), draft: session.draft }),
                        )
                    } catch (error) {
                        console.warn('Could not persist compose recovery copy:', error)
                    }
                }
                nextTabId.current += 1
                preservedDraftTabs.push({
                    id: `tab-${nextTabId.current}`,
                    kind: 'compose',
                    source: session.source,
                    baselineDraft: session.baselineDraft,
                    draft: { ...session.draft, composeSurface: 'tab' },
                })
            }
        }
        nextTabId.current += 1
        const tabId = `tab-${nextTabId.current}`
        const mailbox = mail?.mailbox || 'Imported'
        setTabs((prev) => [...prev, ...preservedDraftTabs, { id: tabId, kind: 'mail', mail: { ...mail, mailbox }, mailbox }])
        setTabContents((prev) => ({ ...prev, [tabId]: content }))
        setActiveTabId(tabId)
        setSelectedMail(null)
        setMailContent(null)
        if (session) setInlineComposeSession((current) => (current?.id === session.id ? null : current))
        setImportPreview(null)
    }, [accountId, inlineComposeSession, nextTabId, setActiveTabId, setInlineComposeSession, setMailContent, setSelectedMail, setTabContents, setTabs])
    // The OS file-open subscription below reads the latest handler (and with it
    // the latest inline draft) without resubscribing on every keystroke.
    const openImportedMailInTabRef = useRef(openImportedMailInTab)
    useEffect(() => { openImportedMailInTabRef.current = openImportedMailInTab }, [openImportedMailInTab])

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
                    throw new Error(text || 'Import failed.')
                }
                const data = await res.json()
                if (data?.mail && data?.content) {
                    openImportedMailInTabRef.current(data.mail, data.content)
                }
            } catch (error) {
                console.error('Failed to open associated mail file:', error)
                notify.error(t('Failed to open the mail file.'))
            }
        })
        return unsubscribe
    }, [accountId, t])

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
            notify.error(t('Could not save mailbox preferences.'))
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
                            <span>{entry.subject || t('(no subject)')} · {new Date(entry.until).toLocaleString(uiLocale())}</span>
                            <button type="button" onClick={() => saveSnoozes(activeSnoozes.filter(({ key }) => key !== entry.key))}>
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

    // Folder management menu (right-click or the "⋯" button on a folder).
    const [folderMenu, setFolderMenu] = useState(null)
    const folderMenuRef = useRef(null)
    const folderMenuAvailable = (name) => {
        if (!folderActions || !name) return false
        if (!folders.includes(name) && !labels.includes(name)) return false
        return !folderActions.isProtected(name) || folderActions.canEmpty(name)
    }
    const openFolderMenu = (event, name) => {
        if (!folderMenuAvailable(name)) return
        event.preventDefault()
        event.stopPropagation()
        const rect = event.type === 'contextmenu' ? null : event.currentTarget.getBoundingClientRect()
        const left = rect ? rect.left : event.clientX
        const top = rect ? rect.bottom + 4 : event.clientY
        setFolderMenu({ folder: name, style: clampFloatingMenuPosition(left, top, 220, 160) })
    }
    const closeFolderMenu = useCallback(() => setFolderMenu(null), [])
    useEffect(() => {
        if (!folderMenu) return undefined
        const onPointerDown = (event) => {
            if (!folderMenuRef.current?.contains(event.target)) closeFolderMenu()
        }
        const onKeyDown = (event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            closeFolderMenu()
        }
        document.addEventListener('mousedown', onPointerDown)
        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('resize', closeFolderMenu)
        return () => {
            document.removeEventListener('mousedown', onPointerDown)
            window.removeEventListener('keydown', onKeyDown, true)
            window.removeEventListener('resize', closeFolderMenu)
        }
    }, [closeFolderMenu, folderMenu])
    const runFolderMenuAction = (kind) => {
        const name = folderMenu?.folder
        closeFolderMenu()
        if (!name || !folderActions) return
        if (kind === 'rename') void folderActions.rename(name)
        else if (kind === 'delete') void folderActions.remove(name)
        else if (kind === 'empty') void folderActions.empty(name)
    }
    const folderMenuNode = folderMenu && folderActions ? (
        <div ref={folderMenuRef}>
            <div className="db-submenu-popover db-folder-menu" role="menu" style={folderMenu.style}>
                {!folderActions.isProtected(folderMenu.folder) && (
                    <>
                        <button type="button" role="menuitem" className="db-submenu-popover__item"
                            disabled={folderActions.blocked} onClick={() => runFolderMenuAction('rename')}>
                            <img alt="" src="/img/icons/note.svg" className="svg-icon-inline" /> {t('Rename')}
                        </button>
                        <button type="button" role="menuitem" className="db-submenu-popover__item"
                            disabled={folderActions.blocked} onClick={() => runFolderMenuAction('delete')}>
                            <img alt="" src="/img/icons/recycle-bin.svg" className="svg-icon-inline" /> {t('Delete')}
                        </button>
                    </>
                )}
                {folderActions.canEmpty(folderMenu.folder) && (
                    <button type="button" role="menuitem" className="db-submenu-popover__item"
                        disabled={folderActions.blocked} onClick={() => runFolderMenuAction('empty')}>
                        <img alt="" src="/img/icons/trash-bin.svg" className="svg-icon-inline" /> {t('Empty folder')}
                    </button>
                )}
            </div>
        </div>
    ) : null

    // Outbox entry in the folder sidebar: badge = queued + scheduled + failed.
    const outboxBadgeTotal = Number(outboxCounts?.total) || 0
    const outboxHasFailures = (Number(outboxCounts?.failed) || 0) + (Number(outboxCounts?.uncertain) || 0) > 0
    const outboxSidebarNode = onOpenOutbox ? (
        <li className="db-folder-item db-folder-item--outbox">
            <div
                className="db-folder-item-content"
                role="button"
                tabIndex={0}
                onClick={onOpenOutbox}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        onOpenOutbox()
                    }
                }}
                title={outboxCounts
                    ? `${t('Queued')}: ${outboxCounts.pending || 0} · ${t('Scheduled')}: ${outboxCounts.scheduled || 0} · ${t('Failed')}: ${outboxCounts.failed || 0}`
                    : t('Outbox')}
            >
                <div className="db-folder-item-main">
                    <span className="db-folder-chevron-placeholder" />
                    <span className="db-folder-icon"><img alt="" src="/img/icons/sentbox.svg" className="svg-icon-inline" /></span>
                    <span className="db-folder-text">{t('Outbox')}</span>
                </div>
                {outboxBadgeTotal > 0 && (
                    <span className="db-folder-counts">
                        <span className={`db-folder-count-pill ${outboxHasFailures ? 'db-folder-count-pill--failed' : 'db-folder-count-pill--unread'}`}>
                            {outboxBadgeTotal}
                        </span>
                    </span>
                )}
            </div>
        </li>
    ) : null

    // Attachments hub and Waiting For entries, shown under the Outbox.
    const renderSidebarToolItem = ({ key, className = '', icon, label, title, onActivate, badge = null }) => (
        <li key={key} className={`db-folder-item ${className}`.trim()}>
            <div
                className="db-folder-item-content"
                role="button"
                tabIndex={0}
                onClick={onActivate}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        onActivate()
                    }
                }}
                title={title || label}
            >
                <div className="db-folder-item-main">
                    <span className="db-folder-chevron-placeholder" />
                    <span className="db-folder-icon"><img alt="" src={icon} className="svg-icon-inline" /></span>
                    <span className="db-folder-text">{label}</span>
                </div>
                {badge}
            </div>
        </li>
    )
    const waitingOverdue = Number(waitingCounts?.overdue) || 0
    const waitingTotal = waitingOverdue + (Number(waitingCounts?.waiting) || 0)
    const mailToolsSidebarNode = (
        <>
            {onImportMail && renderSidebarToolItem({
                key: 'import',
                icon: '/img/icons/note.svg',
                label: t('Import mail'),
                onActivate: onImportMail,
            })}
            {onOpenAttachments && renderSidebarToolItem({
                key: 'attachments',
                className: 'db-folder-item--attachments',
                icon: '/img/icons/note.svg',
                label: t('Attachments'),
                onActivate: onOpenAttachments,
            })}
            {onOpenWaiting && renderSidebarToolItem({
                key: 'waiting',
                className: 'db-folder-item--waiting',
                icon: '/img/icons/clock.svg',
                label: t('Waiting for reply'),
                title: waitingCounts
                    ? `${t('Overdue')}: ${waitingOverdue} · ${t('Waiting')}: ${waitingTotal - waitingOverdue}`
                    : t('Waiting for reply'),
                onActivate: onOpenWaiting,
                badge: waitingTotal > 0 ? (
                    <span className="db-folder-counts">
                        <span className={`db-folder-count-pill ${waitingOverdue > 0 ? 'db-folder-count-pill--overdue' : 'db-folder-count-pill--unread'}`}>
                            {waitingOverdue > 0 ? waitingOverdue : waitingTotal}
                        </span>
                    </span>
                ) : null,
            })}
        </>
    )

    const renderFolderItem = (node, depth = 0) => {
        const info = folderInfo(node.fullPath, mailboxRoles[node.fullPath])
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
                        onContextMenu={(event) => openFolderMenu(event, node.fullPath)}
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
                            } catch {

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

                            const ids = intersectVisibleSelection(parseDraggedMailIds(e.dataTransfer), getVisibleMailKeys())
                            if (ids.length === 0) return

                            const isExactSelectionSet = selectedMailIds.size > 0
                                && selectedMailIds.size === ids.length
                                && ids.every((id) => selectedMailIds.has(id))

                            let ok = true
                            try {
                                if (isDroppableLabel) {
                                    ok = await toggleLabelsOptimistic(ids, labelKey, true)
                                } else if (isDroppableFolder) {
                                    await moveMailsOptimistic(ids, node.fullPath, { getVisibleKeys: getVisibleMailKeys })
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
                                    <img alt="" src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                </span>
                            ) : (
                                <span className="db-folder-chevron-placeholder" />
                            )}
                            <span className="db-folder-icon">{info.icon}</span>
                            {labelKey && getLabelColor(labelKey) && (
                                <span className="db-label-color-dot" style={{ backgroundColor: getLabelColor(labelKey) }} />
                            )}
                            <span className="db-folder-text">{info.builtin ? t(info.label, { context: 'folder' }) : info.label}</span>
                        </div>
                        {renderFolderCountBadges(node.fullPath)}
                        {folderMenuAvailable(node.fullPath) && (
                            <button
                                type="button"
                                className="db-folder-add-btn db-folder-menu-btn"
                                title={t('More actions')}
                                aria-label={t('More actions')}
                                aria-haspopup="menu"
                                onClick={(event) => openFolderMenu(event, node.fullPath)}
                            >
                                <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
                            </button>
                        )}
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
                        disabled={!!folderActions?.blocked}
                        onClick={async () => {
                            const name = await promptDialog(t('New folder name:'))
                            if (!name?.trim()) return
                            const mailboxName = applyMailboxNamespace(name.trim(), getMailboxNamespacePrefix(folders, ['Folders']))
                            if (folderActions) await folderActions.create(mailboxName)
                            else await createMailbox(mailboxName)
                        }}
                        title={t('New folder')}
                    >
                        <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" />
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
                        <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" />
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
        openInlineCompose({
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
        await deleteMailsOptimistic(actionableMailIds, bulkVisibilityGuard)
        closeActionMenus()
        resetBulkSelection()
    }

    const handleMoveAction = async (destination) => {
        if (!hasAnyActionMail || !destination) return
        await moveMailsOptimistic(actionableMailIds, destination, bulkVisibilityGuard)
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
                notify.warning('Please select a folder')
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

            if (!res.ok) throw new Error('Failed to block sender')
            setSenderDecision(accountId, sender, 'blocked')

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
            notify.error('Failed to block sender')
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

        const reply = await buildSingleReplyDraft(replyMails[0], replyMode)
        composeDraft({
            ...reply.draft,
            plainBody: buildReplyPlainBody(reply.quote, reply.prefs),
        }, 'reply')
    }

    // Recipients, subject and threading headers for replying to one message.
    // Shared by the full composer and the reading pane's quick reply.
    const buildSingleReplyDraft = async (mail, replyMode = 'reply') => {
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

        const draft = {
            to: replyMode === 'reply_all' ? replyAllTo.join(', ') : replyTo,
            cc: ccList.join(', '),
            showCc: ccList.length > 0,
            subject: prefixSubject('Re:', content?.subject || mail.subject),
            format: 'plain',
            htmlBody: '',
            extraHeaders: headers,
            replyContext: {
                uid: mail.id,
                uidValidity: mail.uid_validity,
                mailbox: mail?.mailbox || selectedFolder || 'INBOX',
                messageId: (seed?.message_id || '').trim(),
                references: (seed?.references || '').trim(),
            },
        }
        return { draft, quote: buildQuotedMailBlock(mail, content), prefs }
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


    // Reading-pane quick reply: the typed text goes where the full composer's
    // cursor would be (honouring quote position and signature settings).
    const buildQuickReplyDraft = async (mail, { mode, text }) => {
        const reply = await buildSingleReplyDraft(mail, mode === 'reply_all' ? 'reply_all' : 'reply')
        const typed = `${text || ''}`.replace(/\s+$/, '')
        const plainBody = reply.prefs.replyQuotePosition === 'bottom'
            ? buildReplyPlainBody(`${reply.quote}\n\n${typed}`, reply.prefs)
            : `${typed}${buildReplyPlainBody(reply.quote, reply.prefs)}`
        return normalizeComposeDraft({ ...reply.draft, plainBody, source: 'reply' })
    }

    const handleQuickReplySend = async (mail, request) => {
        if (!mail) return false
        const draft = await buildQuickReplyDraft(mail, request)
        // Same path as the full composer: undo-send window, threading headers,
        // mark-answered. On failure or undo the reply reopens in the composer.
        return enqueueDelayedSend({
            draft,
            target: { type: 'inline', id: createComposeSessionId(), source: 'reply' },
        })
    }

    const handleQuickReplyPopOut = async (mail, request) => {
        if (!mail) return
        const draft = await buildQuickReplyDraft(mail, request)
        composeDraft(draft, 'reply')
    }

    const quickReplyRecipients = (mail, content) => {
        const self = `${accountEmail || ''}`.trim().toLowerCase()
        const sender = content?.from_address || mail?.address || ''
        const all = dedupeEmails([
            sender,
            ...parseComposeRecipients(mail?.recipient_to || ''),
            ...parseComposeRecipients(content?.cc || ''),
        ]).filter((addr) => addr.toLowerCase() !== self)
        return { reply: sender, replyAll: all.join(', '), canReplyAll: all.length > 1 }
    }

    const quickReplyRef = useRef(null)
    quickReplyRef.current = () => {
        const target = selectedMail || mails.find((mail) => !mail.seen && (mail.mailbox || selectedFolder).toUpperCase() === 'INBOX')
        if (target) void composeReplyDraft([target], 'reply')
        else notify.info(t('Select a message to reply to.'))
    }
    useEffect(() => {
        if (!quickReplyRequested) return
        setQuickReplyRequested(false)
        quickReplyRef.current?.()
    }, [quickReplyRequested, setQuickReplyRequested])

    // Waiting For "Nudge": a follow-up reply to our own sent message, threaded
    // under it and addressed to its original recipients.
    const openFollowUpRef = useRef(null)
    openFollowUpRef.current = async (item) => {
        const mail = {
            id: String(item.uid),
            uid: String(item.uid),
            mailbox: item.mailbox,
            subject: item.subject || '',
            recipient_to: item.recipients || '',
        }
        try {
            const reply = await buildSingleReplyDraft(mail, 'reply')
            const self = `${accountEmail || ''}`.trim().toLowerCase()
            const recipients = dedupeEmails(parseComposeRecipients(item.recipients || ''))
                .filter((addr) => addr.toLowerCase() !== self)
            composeDraft({
                ...reply.draft,
                to: recipients.length > 0 ? recipients.join(', ') : reply.draft.to,
                plainBody: buildReplyPlainBody(reply.quote, reply.prefs),
            }, 'reply')
        } catch (error) {
            console.warn('[WaitingFor] Failed to open follow-up:', error)
            notify.error(t('Could not open the follow-up reply.'))
        }
    }
    const handledFollowUpRef = useRef(null)
    useEffect(() => {
        if (!followUpRequest?.item || handledFollowUpRef.current === followUpRequest) return
        handledFollowUpRef.current = followUpRequest
        onFollowUpHandled?.()
        void openFollowUpRef.current?.(followUpRequest.item)
    }, [followUpRequest, onFollowUpHandled])

    const [trackingReplyKey, setTrackingReplyKey] = useState('')
    const handleTrackReply = async (mail, content) => {
        if (!mail || !accountId) return
        const key = mailKey(mail, selectedFolder)
        if (trackingReplyKey === key) return
        setTrackingReplyKey(key)
        try {
            await trackWaiting(accountId, {
                mailbox: mail.mailbox || selectedFolder || 'INBOX',
                uid: mail.id,
                subject: content?.subject || mail.subject || '',
                recipients: mail.recipient_to || content?.to || '',
            })
            notify.success(t('Tracking replies to this message.'))
            onWaitingChanged?.()
        } catch (error) {
            notify.error(error?.message || t('Could not track replies to this message.'))
        } finally {
            setTrackingReplyKey((current) => (current === key ? '' : current))
        }
    }

    // Cross-folder conversation strip in the reading pane (INBOX + Sent + Archive...).
    const [conversationOpen, setConversationOpen] = useState(false)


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

    const mailForItem = (mail, content) => ({
        subject: content?.subject || mail.subject,
        from: content?.from_address
            ? `${content.from_name || ''} <${content.from_address}>`.trim()
            : mail.address,
        date: content?.date || mail.date,
        messageId: content?.message_id || mail.message_id,
        body: content?.plain_body,
        htmlBody: content?.html_body,
        snippet: mail.snippet,
    })
    const renderCreateItemButtons = (mail, content) => (
        <>
            <button
                type="button"
                className="db-mail-action-btn"
                onClick={() => requestNewTask(mailToTask(mailForItem(mail, content), { t }))}
                title={t('Create Task')}
                aria-label={t('Create Task')}
            >
                <img alt="" src="/img/icons/todo.svg" className="svg-icon-inline" />
            </button>
            <button
                type="button"
                className="db-mail-action-btn"
                onClick={() => {
                    // Left out so the calendar picks its default.
                    const prefill = mailToEvent(mailForItem(mail, content), { t })
                    delete prefill.calendarId
                    requestNewEvent(prefill)
                }}
                title={t('Create Event')}
                aria-label={t('Create Event')}
            >
                <img alt="" src="/img/icons/calendar.svg" className="svg-icon-inline" />
            </button>
        </>
    )
    const renderMailSafetyBanners = (content) => (
        <>
            <MailAuthBanner authStatus={content?.auth_status} />
            <ListUnsubscribeBanner key={content?.id} unsubscribe={content?.list_unsubscribe} />
        </>
    )
    const renderScreenerBanner = () => {
        if ((selectedFolder || 'INBOX').toUpperCase() !== 'INBOX') return null
        if (contactEmails?.accountId !== accountId) return null
        const sender = mailContent?.from_address || selectedMail.address
        if (normalizeSenderAddress(sender) === normalizeSenderAddress(accountEmail)) return null
        return (
            <SenderScreenerBanner
                accountId={accountId}
                sender={sender}
                knownContacts={contactEmails.emails}
                deferBlock
                onDecision={(decision) => {
                    if (decision === 'blocked') setBlockSenderModal([selectedMail])
                }}
            />
        )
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
    const mailItemMenuMail = mailItemMenu?.mail
        ? (mails.find((mail) => sameMail(mail, mailItemMenu.mail, selectedFolder)) || mailItemMenu.mail)
        : null
    const mailItemReadLabel = mailItemMenuMail?.seen === true ? 'Mark as unread' : 'Mark as read'

    const getTabTitle = useCallback((tab) => {
        if (!tab) return ''
        if (tab.kind === 'compose') {
            return getComposeTitle(tab.linkedPanel && inlineComposeSession ? inlineComposeSession.draft : tab.draft)
        }
        return tab.mail?.subject || '(No Subject)'
    }, [inlineComposeSession])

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

    // Frequent local recovery is independent from the optional server autosave.
    useEffect(() => {
        const sessionId = inlineComposeSession?.id
        if (!sessionId || !accountId) return undefined
        const recoveryKey = `compose_recovery_${accountId}_inline`
        const timer = window.setInterval(() => {
            const session = inlineComposeSessionRef.current
            if (!session || !isComposeDraftDirty(session.draft)) return
            try { localStorage.setItem(recoveryKey, JSON.stringify({ savedAt: Date.now(), draft: session.draft })) }
            catch (error) { console.warn('Could not persist compose recovery copy:', error) }
        }, 1500)
        return () => window.clearInterval(timer)
    }, [accountId, inlineComposeSession?.id])

    useEffect(() => {
        const tabId = activeComposeTab?.id
        if (!tabId || !accountId) return undefined
        const key = `compose_recovery_${accountId}_tab`
        const timer = window.setInterval(() => {
            const tab = activeComposeTabRef.current
            if (!tab || !isComposeDraftDirty(tab.draft)) return
            try { localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), draft: tab.draft })) }
            catch (error) { console.warn('Could not persist compose recovery copy:', error) }
        }, 1500)
        return () => window.clearInterval(timer)
    }, [accountId, activeComposeTab?.id])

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
    useEffect(() => {
        if (!refreshRef) return undefined
        refreshRef.current = handleManualRefresh
        return () => { refreshRef.current = null }
    })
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
        next_mail: () => stepSelectedMail(1),
        prev_mail: () => stepSelectedMail(-1),
        toggle_star: () => {
            if (actionableMails.length !== 1) return
            const [mail] = actionableMails
            void setMailStar(mail, !mail.flagged)
        },
    }

    // J/K move through the visible list (across pages) and open the message.
    const stepSelectedMail = (delta) => {
        if (activeTabId || visibleMails.length === 0) return
        const nextIndex = selectedGlobalIndex < 0
            ? (delta > 0 ? 0 : visibleMails.length - 1)
            : selectedGlobalIndex + delta
        if (nextIndex < 0 || nextIndex >= visibleMails.length) return
        const nextMail = visibleMails[nextIndex]
        const nextPage = Math.floor(nextIndex / perPageValue) + 1
        if (nextPage !== currentPage) setCurrentPage(nextPage)
        const thread = threadedEnabled ? threadData.threadByMailId.get(mailKey(nextMail, selectedFolder)) : null
        void attemptOpenMail(nextMail, thread?.id ?? null)
    }

    // Single-key mail shortcuts (J/K/E/S/R/A/F/#/C) and G-chord folder jumps
    // (G I / G S / G D / G T / G A). The registry ignores editable targets and
    // modified keys; user-configured combos above take priority.
    const shortcutRegistryRef = useRef(null)
    if (!shortcutRegistryRef.current) shortcutRegistryRef.current = createShortcutRegistry()
    const jumpToFolderShortcut = (folder) => {
        if (activeTabId) setActiveTabId(null)
        const target = folder === 'INBOX'
            ? (folders.find((name) => name.toUpperCase() === 'INBOX' || mailboxRoles[name] === 'inbox') || 'INBOX')
            : resolveFolderDestination(folder)
        if (!folders.includes(target)) return
        if (onSelectFolder) onSelectFolder(target)
        else setSelectedFolder(target)
    }
    const jumpToFolderShortcutRef = useRef(jumpToFolderShortcut)
    jumpToFolderShortcutRef.current = jumpToFolderShortcut

    const [shortcutComboMap, setShortcutComboMap] = useState(() => getActiveComboMap())
    useEffect(() => {
        const reload = () => setShortcutComboMap(getActiveComboMap())
        window.addEventListener('guvercin-shortcuts-changed', reload)
        return () => window.removeEventListener('guvercin-shortcuts-changed', reload)
    }, [])

    useEffect(() => {
        const registry = shortcutRegistryRef.current
        const onKeyDown = (event) => {
            if (shortcutsBlocked || composeExitPrompt || event.defaultPrevented
                || document.querySelector('dialog[open]')) {
                registry.reset()
                return
            }
            // The chord matcher runs first so "G S" reaches Sent even though a
            // bare S is also bound to "toggle star".
            const hit = registry.match(event)
            if (hit?.folder) {
                event.preventDefault()
                jumpToFolderShortcutRef.current(hit.folder)
                return
            }
            const actionId = matchShortcut(event, shortcutComboMap)
            const action = actionId ? shortcutActionsRef.current[actionId] : null
            const registryAction = hit?.action ? shortcutActionsRef.current[hit.action] : null
            const run = action || registryAction
            if (!run) return
            event.preventDefault()
            run()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [shortcutComboMap, shortcutsBlocked, composeExitPrompt])

    const activeFolderKey = selectedFolder || 'INBOX'
    const activeFolderInfo = folderInfo(activeFolderKey)
    const toolbarMainButtonContent = (iconNode, labelNode) => {
        const showIcon = safeToolbarStyle !== 'text_small'
        const showLabel = safeToolbarStyle !== 'icon_small' && safeToolbarStyle !== 'icon_large'
        return (
            <>
                {showIcon && <span className="db-submenu-main-btn__icon">{iconNode}</span>}
                {showLabel && <span className="db-submenu-main-btn__text">{typeof labelNode === 'string' ? t(labelNode) : labelNode}</span>}
            </>
        )
    }
    const tabsBarNode = (
            <div className="mail-tab-bar">
                <button
                    className={`mail-tab-item main-tab ${!activeTabId ? 'active' : ''}`}
                    onClick={() => setActiveTabId(null)}
                >
                    {activeFolderInfo.icon} {activeFolderInfo.builtin ? t(activeFolderInfo.label, { context: 'folder' }) : activeFolderInfo.label}
                </button>
                {tabs.map(tab => (
                    <button
                        key={tab.id}
                        className={`mail-tab-item ${activeTabId === tab.id ? 'active' : ''}`}
                        onClick={() => setActiveTabId(tab.id)}
                    >
                        <span className="mail-tab-label">{getTabTitle(tab)}</span>
                        <span className="mail-tab-close" onClick={(e) => closeTab(e, tab.id)}><img alt="" src="/img/icons/close.svg" className="svg-icon-inline" /></span>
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
                                    <li><button className="db-submenu-main-btn" disabled={!activeComposeTab} onClick={handleActiveComposeTabSend}>{toolbarMainButtonContent(<img alt="" src="/img/icons/sentbox.svg" className="svg-icon-inline" />, 'Send')}</button></li>
                                    <li><button className="db-submenu-main-btn" disabled={!activeComposeTab} onClick={handleActiveComposeTabDiscard}>{toolbarMainButtonContent(<img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />, 'Discard')}</button></li>
                                    <li><button className="db-submenu-main-btn" disabled={!activeComposeTab} onClick={handleActiveComposeTabWindow}>{toolbarMainButtonContent(<img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />, 'Open in Window')}</button></li>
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
                                                {toolbarMainButtonContent(<img alt="" src="/img/icons/new-mail.svg" className="svg-icon-inline" />, t('Edit'))}
                                            </button>
                                        </li>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                type="button"
                                                disabled={!activeTabMail}
                                                onClick={() => openHeadersPanel(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                                            >
                                                {toolbarMainButtonContent(<img alt="" src="/img/icons/mail.svg" className="svg-icon-inline" />, 'Source')}
                                            </button>
                                        </li>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                type="button"
                                                onClick={() => closeTab({ stopPropagation: () => { } }, activeTabId)}
                                            >
                                                {toolbarMainButtonContent(<img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />, t('Close'))}
                                            </button>
                                        </li>
                                    </ul>
                                ) : (
                                    <ul>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabDeleteAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/recycle-bin.svg" className="svg-icon-inline" />, t('Delete'))}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabMoveToTrashAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/move-to-folder.svg" className="svg-icon-inline" />, t('Move to Trash'))}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabArchiveAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/archive.svg" className="svg-icon-inline" />, t('Archive'))}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabReplyAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" />, 'Reply')}</button></li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabForwardAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/forward.svg" className="svg-icon-inline" />, 'Forward')}</button></li>
                                        <li className="db-submenu-menu-wrap" ref={moveMenuRef}>
                                            <button
                                                disabled={!activeTabMail}
                                                title={activeTabMail ? undefined : 'Open a mail first'}
                                                className={`db-submenu-main-btn ${isMoveMenuOpen ? 'submenu-open' : ''}`.trim()}
                                                onClick={() => {
                                                    setIsLabelMenuOpen(false)
                                                    setIsMoveMenuOpen((prev) => !prev)
                                                }}
                                            >
                                                {toolbarMainButtonContent(<img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" />, t('Move'))}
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
                                                            {folderDisplayName(t, folder)}
                                                        </button>
                                                    ))}
                                                    <div className="db-submenu-popover__divider" />
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleCreateFolderAndMoveFromTab}>
                                                        <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Folder')}
                                                    </button>
                                                </div>
                                            )}
                                        </li>
                                        <li className="db-submenu-menu-wrap" ref={labelMenuRef}>
                                            <button
                                                disabled={!activeTabMail}
                                                title={activeTabMail ? undefined : 'Open a mail first'}
                                                className={`db-submenu-main-btn ${isLabelMenuOpen ? 'submenu-open' : ''}`.trim()}
                                                onClick={() => {
                                                    setIsMoveMenuOpen(false)
                                                    setIsLabelMenuOpen((prev) => !prev)
                                                }}
                                            >
                                                {toolbarMainButtonContent(<img alt="" src="/img/icons/label.svg" className="svg-icon-inline" />, 'Labels')}
                                            </button>
                                            {isLabelMenuOpen && renderLabelChecklist(
                                                activeTabMail ? [activeTabMail] : [],
                                                handleActiveTabLabelToggleAction,
                                                handleActiveTabCreateLabelAction,
                                                { style: labelPopoverStyle || undefined },
                                            )}
                                        </li>
                                        <li><button className="db-submenu-main-btn" disabled={!activeTabMail} onClick={handleActiveTabReadToggleAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/read.svg" className="svg-icon-inline" />, activeTabReadLabel)}</button></li>
                                        <li>
                                            <button
                                                className="db-submenu-main-btn"
                                                disabled={!activeTabMail}
                                                onClick={() => openHeadersPanel(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                                            >
                                                {toolbarMainButtonContent(<img alt="" src="/img/icons/mail.svg" className="svg-icon-inline" />, 'Source')}
                                            </button>
                                        </li>
                                    </ul>
                                )
                            )
                        ) : activeRibbonTab === 'home' && (
                            <ul>
                                <li><button className="db-submenu-main-btn" onClick={handleNewMail}>{toolbarMainButtonContent(<img alt="" src="/img/icons/new-mail.svg" className="svg-icon-inline" />, t('New Mail'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleDeleteAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/recycle-bin.svg" className="svg-icon-inline" />, t('Delete'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleMoveToTrashAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/move-to-folder.svg" className="svg-icon-inline" />, t('Move to Trash'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleArchiveAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/archive.svg" className="svg-icon-inline" />, t('Archive'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleReplyAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" />, homeReplyLabel)}</button></li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canForwardActionMail}
                                        title={forwardSelectionTitle}
                                        onClick={handleForwardAction}
                                    >
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/forward.svg" className="svg-icon-inline" />, 'Forward')}
                                    </button>
                                </li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleMailToCalendar}>{toolbarMainButtonContent(<img alt="" src="/img/icons/calendar.svg" className="svg-icon-inline" />, t('Add to Calendar'))}</button></li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleMailToTask}>{toolbarMainButtonContent(<img alt="" src="/img/icons/todo.svg" className="svg-icon-inline" />, t('New task'))}</button></li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canOpenActionMail}
                                        title={openActionTitle}
                                        onClick={handleOpenActionMailInTab}
                                    >
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />, 'Open in Tab')}
                                    </button>
                                </li>
                                <li>
                                    <button
                                        className="db-submenu-main-btn"
                                        disabled={!canOpenActionMail}
                                        title={openActionTitle}
                                        onClick={handleOpenActionMailInWindow}
                                    >
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />, 'Open in Window')}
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" />, t('Move'))}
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
                                                    {folderDisplayName(t, folder)}
                                                </button>
                                            ))}
                                            <div className="db-submenu-popover__divider" />
                                            <button type="button" className="db-submenu-popover__item" onClick={handleCreateFolderAndMove}>
                                                <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Folder')}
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/label.svg" className="svg-icon-inline" />, 'Labels')}
                                    </button>
                                    {isLabelMenuOpen && renderLabelChecklist(
                                        actionableMails,
                                        handleLabelToggleAction,
                                        handleCreateLabelAction,
                                        { style: labelPopoverStyle || undefined },
                                    )}
                                </li>
                                <li><button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={handleReadToggleAction}>{toolbarMainButtonContent(<img alt="" src="/img/icons/read.svg" className="svg-icon-inline" />, readToggleLabel)}</button></li>
                                <li>
                                    <button className="db-submenu-main-btn" disabled={!hasAnyActionMail} onClick={() => setBlockSenderModal(actionableMails)}>
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />, 'Block Sender')}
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/mail.svg" className="svg-icon-inline" />, 'Source')}
                                    </button>
                                </li>
                            </ul>
                        )}
                        {!activeTabId && activeRibbonTab === 'file' && (
                            <ul>
                                <li>
                                    <button className="db-submenu-main-btn" type="button" onClick={handleOpenImportPicker}>
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" />, importLoading ? 'Importing...' : t('Import'))}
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/save.svg" className="svg-icon-inline" />, t('Download as'))}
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
                                                <img alt="" src="/img/icons/save.svg" className="svg-icon-inline" /> {fileActionLoading === 'html' ? t('Saving HTML...') : t('HTML')}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={fileActionsDisabled}
                                                className="db-submenu-popover__item"
                                                onClick={handleDownloadEml}
                                            >
                                                <img alt="" src="/img/icons/mail.svg" className="svg-icon-inline" /> {fileActionLoading === 'eml' ? t('Saving EML...') : t('EML')}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={fileActionsDisabled}
                                                className="db-submenu-popover__item"
                                                onClick={handleDownloadPdf}
                                            >
                                                <img alt="" src="/img/icons/all-mails.svg" className="svg-icon-inline" /> {fileActionLoading === 'pdf' ? t('Saving PDF...') : t('PDF')}
                                            </button>
                                        </div>
                                    )}
                                </li>
                                <li>
                                    <button className="db-submenu-main-btn" disabled={fileActionsDisabled} onClick={handlePrintMail}>
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/print.svg" className="svg-icon-inline" />, fileActionLoading === 'print' ? 'Preparing print...' : 'Print')}
                                    </button>
                                </li>
                            </ul>
                        )}
                        {!activeTabId && activeRibbonTab === 'help' && (
                            <ul>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'support@guvercin.email' })}>{toolbarMainButtonContent(<img alt="" src="/img/icons/settings.svg" className="svg-icon-inline" />, t('Help'))}</button></li>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'hello@guvercin.email' })}>{toolbarMainButtonContent(<img alt="" src="/img/icons/mail.svg" className="svg-icon-inline" />, t('Contact Us'))}</button></li>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'hello@guvercin.email' })}>{toolbarMainButtonContent(<img alt="" src="/img/icons/new-mail.svg" className="svg-icon-inline" />, t('Feedback'))}</button></li>
                                <li><button className="db-submenu-main-btn" onClick={() => requestNewCompose({ to: 'support@guvercin.email' })}>{toolbarMainButtonContent(<img alt="" src="/img/icons/notification.svg" className="svg-icon-inline" />, t('Report Bug'))}</button></li>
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/more-choice.svg" className="svg-icon-inline" />, t('App menu'))}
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" />, t('Mailboxes'))}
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
                                        {toolbarMainButtonContent(<img alt="" src="/img/icons/mail.svg" className="svg-icon-inline" />, t('Mail list'))}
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
                                    {activeTabMail && renderCreateItemButtons(activeTabMail, activeTabContent)}
                                    <button
                                        className="db-mail-action-btn"
                                        onClick={() => closeTab({ stopPropagation: () => { } }, activeTabId)}
                                        title={t('Close tab')}
                                    ><img alt="" src="/img/icons/close.svg" className="svg-icon-inline" /></button>
                                </div>
                            </div>
                            {renderHeadersPanelFor(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                            <div className="db-mail-meta"><strong>{t('From:')}</strong> {activeTabContent?.from_name ? `${activeTabContent.from_name} <${activeTabContent.from_address}>` : activeTabMail?.address}</div>
                            {!!(activeTabContent?.cc || '').trim() && <div className="db-mail-meta"><strong>{t('CC:')}</strong> {activeTabContent.cc}</div>}
                            {!!(activeTabContent?.bcc || '').trim() && <div className="db-mail-meta"><strong>{t('BCC:')}</strong> {activeTabContent.bcc}</div>}
                            <div className="db-mail-meta"><strong>{t('Date:')}</strong> {formatMailDateLong(activeTabContent?.date || activeTabMail?.date)}</div>
                            {renderMailSafetyBanners(activeTabContent)}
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
                                <ReadingHtmlMail
                                    key={JSON.stringify([accountId, activeTabId])}
                                    title={`tab-${activeTabId}`}
                                    html={activeTabContent.html_body}
                                    onLinkClick={onExternalLink}
                                    accountId={accountId}
                                    dark={darkReader}
                                />
                            ) : (
                                <div className="db-mail-body">{activeTabContent.plain_body || t('(No content)')}</div>
                            )}
                            {activeTabContent?.attachments?.length > 0 && (
                                <div className="db-attachments">
                                    <div className="db-attachments__header">{t('Attachments (')}{activeTabContent.attachments.length})</div>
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
                                                    <button
                                                        type="button"
                                                        className="db-attachments__link"
                                                        onClick={() => downloadMailAttachment({
                                                            accountId,
                                                            uid: activeTabContent.id,
                                                            attachmentId: at.id,
                                                            mailbox: activeTab.mailbox,
                                                            online: canUseRemoteMail,
                                                            uidValidity: activeTab.mail?.uid_validity,
                                                            filename: at.filename,
                                                            onError: alertAttachmentDownloadFailed,
                                                        })}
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

    const savedSearchesNode = (
        <SavedSearchesList
            accountId={accountId}
            currentQuery={listMode === 'search' && activeSearch?.criteria
                ? buildAdvancedSearchPayload(activeSearch.criteria)
                : null}
            onApply={onApplySavedSearch}
        />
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
                                        <img alt="" src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                    </button>
                                </div>
                                {hasFolderAccess ? (
                                    <div className="db-folder-scroll-area">
                                        <ul className="db-folder-list">
                                            {listMode === 'search' && (
                                                <li className="db-folder-item selected">
                                                    <div className="db-folder-item-content">
                                                        <span className="db-folder-chevron-placeholder" />
                                                        <span className="db-folder-icon"><img alt="" src="/img/icons/search.svg" className="svg-icon-inline" /></span>
                                                        <span className="db-folder-text">{t('Search results')}</span>
                                                    </div>
                                                </li>
                                            )}
                                            {renderMailboxDisplaySettings()}
                                            {folderTree.length > 0 && renderFolderSection(t('Folders'), folderTree)}
                                            {outboxSidebarNode}
                                            {mailToolsSidebarNode}
                                            {labelTree.length > 0 && renderFolderSection(t('Labels'), labelTree, folderTree.length > 0)}
                                        </ul>
                                        {folderMenuNode}
                                        {savedSearchesNode}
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
                                    <img alt="" src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                </button>
                            </div>
                            {hasFolderAccess ? (
                                <div className="db-folder-scroll-area">
                                    <ul className="db-folder-list">
                                        {listMode === 'search' && (
                                            <li className="db-folder-item selected">
                                                <div className="db-folder-item-content">
                                                    <span className="db-folder-chevron-placeholder" />
                                                    <span className="db-folder-icon"><img alt="" src="/img/icons/search.svg" className="svg-icon-inline" /></span>
                                                    <span className="db-folder-text">{t('Search results')}</span>
                                                </div>
                                            </li>
                                        )}
                                        {renderMailboxDisplaySettings()}
                                            {folderTree.length > 0 && renderFolderSection(t('Folders'), folderTree, false)}
                                        {outboxSidebarNode}
                                        {mailToolsSidebarNode}
                                        {labelTree.length > 0 && renderFolderSection(t('Labels'), labelTree, folderTree.length > 0)}
                                    </ul>
                                    {folderMenuNode}
                                    {savedSearchesNode}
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
                                            <img alt="" src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                                        </button>
                                    <button
                                        type="button"
                                        className="db-mail-toolbar-btn"
                                        onClick={handleManualRefresh}
                                        title={isSyncing ? 'Syncing...' : (canUseRemoteMail ? 'Refresh from server' : 'Load from cache')}
                                        disabled={isSyncing}
                                    >
                                        {isSyncing ? <img alt="" src="/img/icons/reload.svg" className="svg-icon-inline spinning" /> : <img alt="" src="/img/icons/reload.svg" className="svg-icon-inline" />}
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
                                            <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline" />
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
                                            <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" style={{ transform: 'rotate(90deg)' }} />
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
                                            <img alt="" src="/img/icons/search.svg" className="svg-icon-inline" />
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
                                                        <span className="db-toolbar-popover__check">{activeFilter === option.key ? <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : ''}</span>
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
                                            <img alt="" src="/img/icons/sort.svg" className="svg-icon-inline" />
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
                                                        <span className="db-toolbar-popover__check">{sortBy === option.key ? <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : ''}</span>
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
                                                        <span className="db-toolbar-popover__check">{sortDirection === direction ? <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline" /> : ''}</span>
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
                                            aria-label={t('Previous page')}
                                            title={t('Previous page')}
                                            disabled={displayPage <= 1 || loadingMails}
                                            onClick={() => {
                                                const p = displayPage - 1
                                                setCurrentPage(p)
                                            }}
                                            style={{ fontSize: '8px', padding: '1px 3px' }}
                                        >
                                            <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" style={{ transform: 'rotate(180deg)', width: '7px', height: '7px' }} />
                                        </button>
                                        <span className="db-page-num" style={{ fontSize: '10px', minWidth: 'auto' }}>{displayPage}/{filteredMaxPage}</span>
                                        <button
                                            className="db-pagination-btn"
                                            aria-label={t('Next page')}
                                            title={t('Next page')}
                                            disabled={displayPage >= filteredMaxPage || loadingMails}
                                            onClick={() => {
                                                const p = displayPage + 1
                                                setCurrentPage(p)
                                            }}
                                            style={{ fontSize: '8px', padding: '1px 3px' }}
                                        >
                                            <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" style={{ width: '7px', height: '7px' }} />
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
                                        title={isMailFullscreen ? 'Exit mails fullscreen' : 'Mails fullscreen'}
                                    >
                                        {isMailFullscreen ? <img alt="" src="/img/icons/mails-fullscreen.svg" className="svg-icon-inline" /> : <img alt="" src="/img/icons/mails-fullscreen.svg" className="svg-icon-inline" />}
                                    </button>

                                    {isMailFullscreen && (
                                        <>
                                            <div className="db-toolbar-separator" />
                                            <div className="db-layout-controls">
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 1 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(1)}
                                                    title={t('1 Column')}
                                                ><img alt="" src="/img/icons/columns-1.svg" className="svg-icon-inline" /></button>
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 2 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(2)}
                                                    title={t('2 Columns')}
                                                ><img alt="" src="/img/icons/columns-2.svg" className="svg-icon-inline" /></button>
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 3 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(3)}
                                                    title={t('3 Columns')}
                                                ><img alt="" src="/img/icons/columns-3.svg" className="svg-icon-inline" /></button>
                                                <button
                                                    className={`db-mail-toolbar-btn ${layoutCols === 4 ? 'active' : ''}`}
                                                    onClick={() => setLayoutCols(4)}
                                                    title={t('4 Columns')}
                                                ><img alt="" src="/img/icons/columns-4.svg" className="svg-icon-inline" /></button>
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
                                {showSmartTabs && (
                                    <SmartInboxTabs mails={filteredMails} active={activeCategory} onSelect={selectSmartCategory} />
                                )}
                                {keyringBlocked ? null : !hasMailSource ? (
                                    <div className="db-empty-state">
                                        <div className="db-empty-icon"><img alt="" src="/img/icons/inbox.svg" style={{ width: '240px', height: 'auto' }} /></div>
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
                                    listMode === 'search' ? (
                                        activeSearch?.failed ? null : (
                                            <EmptyState
                                                icon={<img alt="" src="/img/icons/search.svg" style={{ width: '120px', height: 'auto' }} />}
                                                title={t('No results found.')}
                                                actionLabel={onClearSearch ? t('Clear search') : ''}
                                                onAction={onClearSearch || null}
                                            />
                                        )
                                    ) : (
                                        <EmptyState
                                            icon={<img alt="" src="/img/icons/inbox.svg" style={{ width: '120px', height: 'auto' }} />}
                                            title={t('This folder is empty')}
                                        />
                                    )
                                ) : visibleMails.length === 0 ? (
                                    <EmptyState
                                        icon={<img alt="" src="/img/icons/search.svg" style={{ width: '120px', height: 'auto' }} />}
                                        title={t('No mails match the current filter.')}
                                        actionLabel={activeFilter !== 'all' ? t('All') : ''}
                                        onAction={activeFilter !== 'all' ? () => setActiveFilter('all') : null}
                                    />
                                ) : (
                                    <>
                                        <ul
                                            className="db-mail-list"
                                            data-cols={displayCols}
                                            data-windowed={mailListWindowed ? 'true' : undefined}
                                            ref={setMailListNode}
                                            onScroll={mailListWindowed ? handleMailListScroll : undefined}
                                        >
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
                                                    const threadSender = latestMail?.name || latestMail?.address || thread?.latest_from || 'Unknown'
                                                    const threadTime = getShortTime(latestMail?.date || thread?.latest_date || '')
                                                    const threadSubject = latestMail?.subject || thread?.subject_display || '(No Subject)'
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
                                                                        aria-label={isExpanded ? 'Collapse thread' : 'Expand thread'}
                                                                        aria-pressed={isExpanded}
                                                                        title={isExpanded ? 'Collapse thread' : 'Expand thread'}
                                                                    >
                                                                        <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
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
                                                                        aria-label={allSelected ? 'Unselect conversation' : 'Select conversation'}
                                                                        title={selectMode ? 'Select conversation' : 'Enter selection mode'}
                                                                    >
                                                                        <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />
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
	                                                                            <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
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
                                                                                aria-label={isChecked ? 'Unselect mail' : 'Select mail'}
                                                                                title={selectMode ? 'Select mail' : 'Enter selection mode'}
                                                                            >
                                                                                <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />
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
	                                                                                <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
	                                                                            </button>
	                                                                        </div>
	                                                                    </li>
	                                                                )
	                                                            })}
	                                                        </React.Fragment>
                                                    )
                                                })
                                            ) : (
                                                <>
                                                {mailListWindow?.spacerTop > 0 && (
                                                    <li aria-hidden="true" className="db-mail-list-spacer" style={{ height: mailListWindow.spacerTop, flexShrink: 0, gridColumn: '1 / -1' }} />
                                                )}
                                                {renderedMails.map((mail) => {
                                                    const isChecked = selectedMailIds.has(mailKey(mail, selectedFolder))
                                                    const mailLabels = getMailLabels(mail)
                                                    const visibleMailLabels = mailLabels.slice(0, 2)
                                                    const remainingMailLabelCount = Math.max(0, mailLabels.length - visibleMailLabels.length)

                                                    return (
                                                        <li
                                                            key={mailKey(mail, selectedFolder)}
                                                            className={`db-mail-item ${mail.seen !== true ? 'unread' : ''} ${sameMail(selectedMail, mail, selectedFolder) ? 'selected' : ''} ${selectMode ? 'select-mode' : ''} ${isChecked ? 'checked' : ''}`}
                                                            style={windowedRowStyle}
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
                                                                    aria-label={isChecked ? 'Unselect mail' : 'Select mail'}
                                                                    title={selectMode ? 'Select mail' : 'Enter selection mode'}
                                                                >
                                                                    <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />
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
	                                                                    <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
	                                                                </button>
	                                                            </div>
	                                                        </li>
	                                                    )
	                                                })}
                                                {mailListWindow?.spacerBottom > 0 && (
                                                    <li aria-hidden="true" className="db-mail-list-spacer" style={{ height: mailListWindow.spacerBottom, flexShrink: 0, gridColumn: '1 / -1' }} />
                                                )}
                                                </>
	                                            )}
                                        </ul>
                                        {mailItemMenuMail && (
                                            <div ref={mailItemMenuRef}>
                                                <div
                                                    className="db-submenu-popover db-mail-item-menu"
                                                    style={mailItemMenu.style}
                                                    onWheel={(e) => e.stopPropagation()}
                                                >
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuDelete}>
                                                        <img alt="" src="/img/icons/recycle-bin.svg" className="svg-icon-inline" /> {t('Delete')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuMoveToTrash}>
                                                        <img alt="" src="/img/icons/move-to-folder.svg" className="svg-icon-inline" /> {t('Move to Trash')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuArchive}>
                                                        <img alt="" src="/img/icons/archive.svg" className="svg-icon-inline" /> {t('Archive')}
                                                    </button>
                                                    {mailItemMenuMail.address?.trim() && (
                                                        <button
                                                            type="button"
                                                            className="db-submenu-popover__item"
                                                            disabled={!backendReachable}
                                                            onClick={() => {
                                                                setActiveFilter('all')
                                                                resetBulkSelection()
                                                                closeMailItemMenu()
                                                                onSearchBySender(mailItemMenuMail.address)
                                                            }}
                                                        >
                                                            <img src="/img/icons/search.svg" alt="" className="svg-icon-inline" />
                                                            {t('Find emails from this sender')}
                                                        </button>
                                                    )}
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuReply}>
                                                        <img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" /> {t('Reply')}
                                                    </button>
	                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuForward}>
	                                                        <img alt="" src="/img/icons/forward.svg" className="svg-icon-inline" /> {t('Forward')}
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
	                                                        <img alt="" src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" /> {t('Open in new tab')}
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
	                                                        <img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" /> {t('Open in new window')}
	                                                    </button>
	                                                    <button
	                                                        type="button"
	                                                        className="db-submenu-popover__item db-mail-item-menu__submenu-trigger"
	                                                        onClick={toggleMailItemMoveMenu}
                                                    >
                                                        <span><img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" /> {t('Move')}</span>
                                                        <span className="db-mail-item-menu__chevron">›</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="db-submenu-popover__item db-mail-item-menu__submenu-trigger"
                                                        onClick={toggleMailItemLabelMenu}
                                                    >
                                                        <span><img alt="" src="/img/icons/label.svg" className="svg-icon-inline" /> {t('Labels')}</span>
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
                                                        <img alt="" src="/img/icons/read.svg" className="svg-icon-inline" /> {mailItemReadLabel}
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
                                                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" /> {t('Block Sender')}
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
                                                                {folderDisplayName(t, folder)}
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
                                                            <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" /> {t('New Folder')}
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
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => openImportedMailInTab(importPreview.mail, importPreview.content)}
                                                    title={t('Move to tab')}
                                                >
                                                    <img alt="" src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />
                                                </button>
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => detachImportedMailToWindow(importPreview.mail, importPreview.content)}
                                                    title={t('Move to window')}
                                                >
                                                    <img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />
                                                </button>
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => {
                                                        openImportedMailInCompose(importPreview.content)
                                                        setImportPreview(null)
                                                    }}
                                                    title={t('Edit')}
                                                >
                                                    <img alt="" src="/img/icons/new-mail.svg" className="svg-icon-inline" />
                                                </button>
                                                <button
                                                    className="db-mail-action-btn"
                                                    onClick={() => setImportPreview(null)}
                                                    title={t('Close')}
                                                >
                                                    <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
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
                                        {!!importError && (
                                            <div className="db-mail-meta" style={{ color: '#c0392b' }}>
                                                {importError}
                                            </div>
                                        )}
                                        <hr className="db-mail-divider" />
	                                        {importPreview?.content?.html_body ? (
	                                            <div className="db-mail-body-html">
	                                                <ResizableHtmlIframe title={t('Imported message')} html={importPreview.content.html_body} onLinkClick={onExternalLink} accountId={accountId} />
	                                            </div>
	                                        ) : (
	                                            <div className="db-mail-body">{importPreview?.content?.plain_body || t('(No content)')}</div>
	                                        )}
                                        {importPreview?.content?.attachments?.length > 0 && (
                                            <div className="db-attachments">
                                                <div className="db-attachments__header">{t('Attachments (')}{importPreview.content.attachments.length})</div>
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
                                                    {renderCreateItemButtons(selectedMail, mailContent)}
                                                    <button
                                                        type="button"
                                                        className={`db-mail-action-btn db-mail-action-btn--text ${conversationOpen ? 'is-active' : ''}`}
                                                        onClick={() => setConversationOpen((open) => !open)}
                                                        aria-pressed={conversationOpen}
                                                        title={t('Show the whole conversation across folders')}
                                                    >
                                                        <img alt="" src="/img/icons/all-mails.svg" className="svg-icon-inline" />
                                                        {t('Conversation')}
                                                    </button>
                                                    {folderKind(selectedMail?.mailbox || selectedFolder || '', mailboxRoles) === 'sent' && (
                                                        <button
                                                            type="button"
                                                            className="db-mail-action-btn db-mail-action-btn--text"
                                                            onClick={() => { void handleTrackReply(selectedMail, mailContent) }}
                                                            disabled={trackingReplyKey === mailKey(selectedMail, selectedFolder)}
                                                            title={t('Remind me if nobody replies')}
                                                        >
                                                            <img alt="" src="/img/icons/clock.svg" className="svg-icon-inline" />
                                                            {t('Track reply')}
                                                        </button>
                                                    )}
                                                    <button
                                                        className="db-mail-action-btn"
                                                        onClick={() => openMailInTab(selectedMail, mailContent)}
                                                        title={t('Move to tab')}
                                                    >
                                                        <img alt="" src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />
                                                    </button>
                                                    <button
                                                        className="db-mail-action-btn"
                                                        onClick={detachMailToWindow}
                                                        title={t('Move to window')}
                                                    >
                                                        <img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />
                                                    </button>
                                                    <button
                                                        className="db-mail-action-btn"
                                                        onClick={() => {
                                                            setSelectedMail(null)
                                                            setMailContent(null)
                                                        }}
                                                        title={t('Close')}
                                                    >
                                                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                                                    </button>
                                                </div>
	                                        </div>
                                            {localAi.enabled && mailContent && (
                                                <LocalAiPanel
                                                    key={JSON.stringify([accountId, selectedMessageKey, localAi.endpoint_url, localAi.provider, localAi.model])}
                                                    preferences={localAi}
                                                    mail={selectedMail}
                                                    content={mailContent}
                                                    onInsertReply={(text) => handleQuickReplyPopOut(selectedMail, { mode: 'reply', text })}
                                                />
                                            )}
                                            {renderHeadersPanelFor(selectedMail, mailContent, selectedMail?.mailbox || selectedFolder || 'INBOX')}
                                            {renderScreenerBanner()}
                                            <FollowUpBanner
                                                key={mailKey(selectedMail, selectedFolder)}
                                                accountId={accountId}
                                                activeMail={selectedMail}
                                                // Muting is not acted on yet, so its button stays hidden.
                                                threadKey=""
                                            />
                                            {renderMailSafetyBanners(mailContent)}
                                            {conversationOpen && (
                                                <section className="db-conversation-strip" aria-label={t('Conversation')}>
                                                    <div className="db-conversation-strip__header">
                                                        <span>{t('Conversation across folders')}</span>
                                                        <button
                                                            type="button"
                                                            className="db-mail-action-btn"
                                                            onClick={() => setConversationOpen(false)}
                                                            title={t('Hide conversation')}
                                                            aria-label={t('Hide conversation')}
                                                        >
                                                            <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                                                        </button>
                                                    </div>
                                                    <div className="db-conversation-strip__body">
                                                        <ThreadConversationView
                                                            accountId={accountId}
                                                            mailbox={selectedMail?.mailbox || selectedFolder || 'INBOX'}
                                                            uid={selectedMail?.id}
                                                            mailboxRoles={mailboxRoles}
                                                            onOpenMessage={onOpenMessageAt ? (message) => {
                                                                const current = selectedMail?.mailbox || selectedFolder || 'INBOX'
                                                                if (message.mailbox === current && String(message.uid) === String(selectedMail?.id)) return
                                                                onOpenMessageAt({ mailbox: message.mailbox, uid: message.uid, uidValidity: message.uidValidity })
                                                            } : undefined}
                                                            onReply={(message) => {
                                                                void composeReplyDraft([{ id: message.uid, mailbox: message.mailbox, uid_validity: message.uidValidity ?? undefined, subject: message.subject }], 'reply')
                                                            }}
                                                        />
                                                    </div>
                                                </section>
                                            )}
	                                        {showThreadReader && selectedThread ? (
	                                            <div className="db-thread-reader" aria-label={t('Conversation')}>
	                                                {(selectedThread.mails || []).slice().reverse().map((m) => {
	                                                    const id = mailKey(m, selectedFolder)
	                                                    const isOpen = threadReaderOpenIds.has(id)
	                                                    const isLoading = threadReaderLoadingIds.has(id)
	                                                    const content = threadReaderContentByIdSafe?.[id] || null
	                                                    const fromLabel = (content?.from_name || '').trim()
	                                                        ? `${content.from_name} <${content.from_address}>`
	                                                        : (m?.name ? `${m.name} <${m.address || ''}>`.trim() : (m?.address || 'Unknown'))
                                                    const dateLabel = formatMailDateLong(content?.date || m?.date || '')
                                                    const previewTo = (m?.recipient_to || '').trim()
                                                    return (
                                                        <div key={JSON.stringify([accountId, selectedThread.id, id])} className={`db-thread-reader-mail ${isOpen ? 'open' : 'collapsed'}`}>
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
                                                                    <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline db-thread-reader-caret" />
                                                                </div>
                                                            </button>
                                                            {isOpen && (
                                                                <div className="db-thread-reader-body">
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
                                                                        <ReadingHtmlMail title={`mail-content-${id}`} html={content.html_body} onLinkClick={onExternalLink} accountId={accountId} dark={darkReader} />
                                                                    ) : (
                                                                        <QuoteFold text={content.plain_body} />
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
                                                    <ReadingHtmlMail key={JSON.stringify([accountId, selectedMessageKey])} title="mail-content" html={mailContent.html_body} onLinkClick={onExternalLink} accountId={accountId} dark={darkReader} foldQuotes />
                                                ) : (
                                                    <QuoteFold text={mailContent.plain_body} />
                                                )}
                                                {mailContent?.attachments?.length > 0 && (
                                                    <div className="db-attachments">
                                                        <div
                                                            className="db-attachments__header"
                                                            onClick={() => setAttachmentsExpanded(!attachmentsExpanded)}
                                                            style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', userSelect: 'none' }}
                                                        >
                                                            {attachmentsExpanded ? <img alt="" src="/img/icons/dock-shown.svg" className="svg-icon-inline" style={{ marginRight: "6px" }} /> : <img alt="" src="/img/icons/dock-hidden.svg" className="svg-icon-inline" style={{ marginRight: "6px" }} />}
                                                            {t('Attachments (')}{mailContent.attachments.length})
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
                                                                        <button
                                                                            type="button"
                                                                            className="db-attachments__link"
                                                                            onClick={() => (at.data_base64
                                                                                ? downloadAttachmentFromBase64(at)
                                                                                : downloadMailAttachment({
                                                                                    accountId,
                                                                                    uid: mailContent.id,
                                                                                    attachmentId: at.id,
                                                                                    mailbox: selectedMail?.mailbox || selectedFolder || 'INBOX',
                                                                                    online: canUseRemoteMail,
                                                                                    uidValidity: selectedMail?.uid_validity,
                                                                                    filename: at.filename,
                                                                                    onError: alertAttachmentDownloadFailed,
                                                                                }))}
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
                                        {!!mailContent && !!selectedMail && (() => {
                                            const quickRecipients = quickReplyRecipients(selectedMail, mailContent)
                                            return (
                                                <ComposeInline
                                                    key={`quick-reply-${mailKey(selectedMail, selectedFolder)}`}
                                                    replyRecipients={quickRecipients.reply}
                                                    replyAllRecipients={quickRecipients.replyAll}
                                                    canReplyAll={quickRecipients.canReplyAll}
                                                    onSend={(request) => handleQuickReplySend(selectedMail, request)}
                                                    onPopOut={(request) => { void handleQuickReplyPopOut(selectedMail, request) }}
                                                />
                                            )
                                        })()}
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
                                <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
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
                                        <option key={f} value={f}>{folderDisplayName(t, f)}</option>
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
