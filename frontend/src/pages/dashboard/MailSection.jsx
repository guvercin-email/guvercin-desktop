// The mail workspace: folder tree, message list, reading pane and the inline
// composer. Split out of DashboardPage.jsx, which mounts it.
import { useTranslation } from 'react-i18next'
import LocalAiPanel from '../../components/LocalAiPanel.jsx'
import { useLocalAiPreferences } from '../../utils/localAiApi.js'
import MailReadingControls, { useMailReadingSettings } from '../../components/MailReadingControls.jsx'
import ReaderTypographyPopover from '../../components/ReaderTypographyPopover.jsx'
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ReadingQueueModal, { BookmarkIcon } from '../../components/ReadingQueueModal.jsx'
import ScreenerQueueModal from '../../components/ScreenerQueueModal.jsx'
import SenderDossierCard from '../../components/SenderDossierCard.jsx'
import { buildScreenerQueue } from '../../utils/quietBundles.js'
import ReceiptRadarModal from '../../components/ReceiptRadarModal.jsx'
import SmartViewsModal from '../../components/SmartViewsModal.jsx'
import RssReaderModal from '../../components/RssReaderModal.jsx'
import AliasManagerModal from '../../components/AliasManagerModal.jsx'
import InboxHealthModal from '../../components/InboxHealthModal.jsx'
import PrivateNoteCard from '../../components/PrivateNoteCard.jsx'
import SenderTrustAlert from '../../components/SenderTrustAlert.jsx'
import ArchiveProofModal from '../../components/ArchiveProofModal.jsx'
import { evaluateSmartView, isStarterView } from '../../utils/smartViews.js'
import { analyzeSenderTrust } from '../../utils/senderTrust.js'
import { createTask } from '../../utils/todoApi.js'
import { changeReadingFolder, readingIdentity, readingKey, readingMinutes, readingQueue, setReadLater } from '../../utils/readingQueue.js'
import { changeFavoriteFolder, favoriteFolders, folderIsInside, mailboxDisplayKey, moveFavorite, readMailboxDisplay, renamedFolder, setFavorite, updateMailboxDisplay, validFolderPath } from '../../utils/favoriteFolders.js'
import { mailboxIdentity, mailKey, mailQuery, queueMailActions, sameMail } from '../../utils/mailIdentity.js'
import { MAX_SPAM_EXAMPLES, buildSpamModel, isLikelySpam, spamFeatures } from '../../utils/spamModel.js'
import { apiFetch } from '../../utils/api'
import { attachmentPath, intersectVisibleSelection } from '../../utils/mailSafety.js'
import { buildThreads } from '../../utils/threading.js'
import { MAIL_LIST_ESTIMATED_ROW_HEIGHT, computeMailListWindow, nextMailRowHeight, scrollTopForMailIndex, panelResizeDirection, resizedPanelWidth, shouldWindowMailList } from '../../utils/mailListWindow.js'
import { applyDraftMessageContext, createComposeWindowLabel, getComposeTitle, listenForComposeWindowAck, isComposeDraftDirty, isComposeDraftModified, normalizeComposeDraft, parseComposeBody, parseComposeRecipients, recallDraftMessageContext } from '../../utils/compose.js'
import { clearComposeRecovery, loadComposeRecovery, saveComposeRecovery } from '../../utils/composeRecovery.js'
import { formatAttachmentSize } from '../../utils/composeAttachments.js'
import { withComposeSubmissionId } from '../../utils/composeSend.js'
import { invoke } from '@tauri-apps/api/core'
import { requestNewCompose, subscribeMailto } from '../../utils/mailtoInbox.js'
import { autoCcRecipients, buildNewMailFields, buildReplyPlainBody, getComposeSettings } from '../../utils/composeSettings.js'
import { hasShownDefaultPrompt, isDefaultMailClient, markDefaultPromptShown, setAsDefaultMailClient } from '../../utils/defaultMailClient.js'
import { extractRfc822Headers, headersFromRawBytes, buildHeaderFallback, buildHeadersFileName, fullMessageFromRawBytes, mailHeadersKey } from '../../utils/mailHeaders.js'
import { copyTextToClipboard } from '../../utils/externalLinks.js'
import MailHeadersPanel from '../../components/MailHeadersPanel.jsx'
import { subscribeEml } from '../../utils/emlInbox.js'
import { getSystemPreferredThemeName } from '../../theme/themeManager.js'
import { defaultMailboxSidebarPriority, indexInOrderIgnoreCase } from '../../utils/mailboxes'
import { requestNewEvent, requestNewTask } from '../../utils/crossLinks.js'
import { formatCombo, getActiveComboMap } from '../../utils/keyboardShortcuts.js'
import { createShortcutMatcher, cursorGapAfterRemoval, indexFromCursorGap, isEditingEvent } from '../../utils/shortcuts.js'
import { emptyListReset, toggleUnreadFilter } from '../../utils/unreadFilterToggle.js'
import { READER_FOCUS_HIDDEN_BARS, canUseReaderFocus, readerFocusListScroll, readerFocusReturnTarget } from '../../utils/readerFocus.js'
import './ReaderFocus.css'
import EmptyState from '../../components/common/EmptyState.jsx'
import './MailSidebarExtras.css'
// The editor itself is lazy, but the format dock measures its tool groups on
// mount; load their styles up front so the first measurement is the real one.
import '../../components/ComposeEditor.css'
import ComposeFormatTools from '../../components/ComposeFormatTools.jsx'
import ComposeMailContent from '../../components/ComposeMailContent.jsx'
import OfficeAttachmentPreview from '../../components/OfficeAttachmentPreview.jsx'
import CalendarInvitation from '../../components/CalendarInvitation.jsx'
import Avatar from '../../components/Avatar.jsx'
import { ComposeEditorProvider } from '../../context/ComposeEditorContext.jsx'
import { CollapsedTab, buildAdvancedSearchPayload, EMPTY_OBJECT, LABEL_NAMESPACE_ROOTS, LayoutFrame, MAIL_FILTER_OPTIONS, MAIL_IDS_DRAG_MIME, MAIL_SORT_OPTIONS, MailDynamicLayout, MarkOpenThreadMessageRead, ROLE_SIDEBAR_PRIORITY, ResizableHtmlIframe, SubmenuBar, applyMailboxNamespace, attachmentUrl, createComposeSessionId, downloadMailAttachment, fetchMessageContent, folderDisplayName, folderInfo, getMailCategory, getMailLabels, getMailType, getMailboxNamespacePrefix, getSortDirectionLabel, isCurrentLabelMailbox, isLabelMailbox, loadArchiveProofMessage, isMailboxSectionRoot, isMoveTargetMailbox, isValidImapLabelKeyword, mailHasAttachments, mailboxPathLabel, normalizeMailText, normalizeToolbarStyle, parseDraggedMailIds, requestWindowClose, ribbonPopoverPosition, stripLabelMailboxNamespace, systemHour12Preference, toggleMailLabelState } from './dashboardShared.jsx'
import { buildExportBaseName, buildFallbackEmlContent, buildMailHtmlDocument, buildMailPlainText, buildSimplePdfBytes, buildVisualPdfBytesFromHtml, htmlToPlainText, saveBlobWithPicker } from '../../utils/mailExport.js'
import { uiLocale } from '../../utils/uiLocale.js'
import { mailListEmptyKind } from '../../utils/mailListEmptyState.js'
import { confirmDialog, promptDialog } from '../../utils/dialog.js'
import { notify } from '../../utils/notify.js'
import MailAuthBanner, { AuthEvidenceCard } from '../../components/MailAuthBanner.jsx'
import ListUnsubscribeBanner from '../../components/ListUnsubscribeBanner.jsx'
import SenderScreenerBanner from '../../components/SenderScreenerBanner.jsx'
import FollowUpBanner, { buildThreeDayReminderPayload } from '../../components/FollowUpBanner.jsx'
import { saveFollowUp } from '../../utils/followupsApi.js'
import SmartInboxTabs from '../../components/SmartInboxTabs.jsx'
import SavedSearchesList from '../../components/SavedSearchesList.jsx'
import { classifyMail } from '../../utils/smartInbox.js'
import { mailToEvent, mailToTask, suggestionToEvent, suggestionToTask } from '../../utils/mailToItem.js'
import { getSenderDecision, normalizeSenderAddress, readScreenerState, setSenderDecision } from '../../utils/senderScreener.js'
import { fetchContacts } from '../../utils/contactsApi.js'
import QuoteFold from '../../components/reader/QuoteFold.jsx'
import ComposeInline from '../../components/ComposeInline.jsx'
import IcsInviteCard from '../../components/IcsInviteCard.jsx'
import MailPrintPreviewModal from '../../components/MailPrintPreviewModal.jsx'
import HeaderForensicsModal from '../../components/HeaderForensicsModal.jsx'
import ThreadConversationView from '../../components/ThreadConversationView.jsx'
import { trackWaiting } from '../../utils/waitingApi.js'
import { folderKind } from '../../utils/threadApi.js'
import { BlockSenderDialog, ComposeExitDialog, SnoozeDialog } from './MailDialogs.jsx'
import { ImportedMailPreview } from './ImportedMailPreview.jsx'
import { PgpMessageBanner, ReadingHtmlMail } from './ReadingHtmlMail.jsx'
import { MailToolsSidebarItems, OutboxSidebarItem } from './MailSidebarTools.jsx'
import { Icon } from './MailToolbar.jsx'
import ReaderHeader, { ReaderNotices } from './ReaderHeader.jsx'

// Shortcuts that act once per key press. Holding the key down sends repeated
// keydown events, which must not archive, delete or send again.
const NON_REPEATING_SHORTCUTS = new Set(['delete', 'move_to_trash', 'archive', 'mark_spam', 'compose_send'])

// A label nobody has coloured still gets a quiet colour of its own, picked from
// its name so it stays the same everywhere it shows up.
const DEFAULT_LABEL_COLORS = ['#5b7fd6', '#3f9b78', '#c9733f', '#9a6ad1', '#2f97a8', '#c95b7a', '#7f9a3e', '#6b6fd6']
const defaultLabelColor = (label) => {
    let hash = 0x811c9dc5
    for (const char of String(label || '').toLowerCase()) {
        hash ^= char.codePointAt(0)
        hash = Math.imul(hash, 0x01000193)
    }
    hash ^= hash >>> 16
    return DEFAULT_LABEL_COLORS[(hash >>> 0) % DEFAULT_LABEL_COLORS.length]
}

// The cached plain-text opening of a message, as one line (whitespace and
// line breaks collapsed). Search results from the demo carry it as `snippet`.
const mailPreviewSnippet = (mail) => {
    const raw = typeof mail?.preview_snippet === 'string' ? mail.preview_snippet
        : typeof mail?.snippet === 'string' ? mail.snippet : ''
    return raw.replace(/\s+/g, ' ').trim()
}

// A short type badge for an attachment card: the extension, tinted by kind.
const ATTACHMENT_KINDS = [
    ['pdf', /^pdf$/],
    ['image', /^(png|jpe?g|gif|webp|heic|svg|bmp|tiff?)$/],
    ['doc', /^(docx?|odt|rtf|txt|md|pages)$/],
    ['sheet', /^(xlsx?|ods|csv|tsv|numbers)$/],
    ['slides', /^(pptx?|odp|key)$/],
    ['archive', /^(zip|rar|7z|gz|tgz|tar|bz2)$/],
]
const attachmentBadge = (filename) => {
    const match = /\.([a-z0-9]{1,8})$/i.exec(`${filename || ''}`.trim())
    const ext = match ? match[1].toLowerCase() : ''
    const kind = ATTACHMENT_KINDS.find(([, pattern]) => pattern.test(ext))?.[0] || 'file'
    return { kind, label: ext ? ext.slice(0, 4).toUpperCase() : '' }
}
// Mounted per message, so the contact list is compared once and not on every render.
function ReaderSenderTrust({ name, address, knownDomains }) {
    const analysis = useMemo(
        () => analyzeSenderTrust({ fromName: name, fromEmail: address, knownDomains }),
        [address, knownDomains, name],
    )
    return <SenderTrustAlert analysis={analysis} />
}

function InlineInvite({ accountId, mail, content, mailbox, online, attendeeEmail }) {
    const [loaded, setLoaded] = useState(null)
    const inline = content?.ics_text || content?.icsText || content?.ics || content?.ics_payload || content?.icsPayload
        || content?.calendar_body || mail?.ics_text || mail?.ics
        || content?.plain_body?.match(/BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/i)?.[0]
    const file = content?.attachments?.find(item =>
        /\.ics$/i.test(item.filename || item.name) || /^text\/calendar\b/i.test(item.content_type || item.mime_type || item.contentType || item.type))
    const payload = inline || file?.ics_text || file?.icsText || file?.text || file?.content
    const encoded = file?.data_base64
    const path = !payload && !encoded && file?.id != null && !mail?.isImported
        ? attachmentPath(accountId, content.id ?? mail.id, file.id, mailbox, online, mail.uid_validity)
        : null

    useEffect(() => {
        if (payload || (!encoded && !path)) return
        const controller = new AbortController()
        async function readInvite() {
            if (encoded) {
                return new TextDecoder().decode(Uint8Array.from(atob(encoded), char => char.charCodeAt(0)))
            }
            const response = await apiFetch(path, { signal: controller.signal })
            return response.ok ? response.text() : ''
        }
        readInvite().then(text => {
            if (!controller.signal.aborted) setLoaded({ path, encoded, text })
        }).catch(() => {
            // Keep the original attachment available if the preview cannot load.
        })
        return () => controller.abort()
    }, [payload, encoded, path])

    const text = payload || (loaded && loaded.path === path && loaded.encoded === encoded && loaded.text)
    return typeof text === 'string' && text ? <IcsInviteCard icsText={text} attendeeEmail={attendeeEmail} /> : null
}

// Only pass visible fields to the preview and its downloadable document.
function printableMessage(mail, content) {
    const { subject, from_name, from_address, name, address, to, recipient_to, cc, date,
        plain_body, html_body, attachments } = { ...mail, ...content }
    return { subject, from_name, from_address, name, address, to, recipient_to, cc, date,
        plain_body, html_body, attachments: attachments?.map(({ filename }) => ({ filename })) }
}

const AttachmentTypeBadge = ({ filename }) => {
    const { kind, label } = attachmentBadge(filename)
    return <span className="db-attachments__type" data-kind={kind} aria-hidden="true">{label || '·'}</span>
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
    messageListDensity = 'normal',
    onClearSearch,
    onSearchBySender,
    onSelectFolder,
	    ensureImapConnected,
	    folders, labels, mailboxRoles = {}, noselectMailboxes = [], selectedFolder, setSelectedFolder, mails, setMails,
    selectedMail, setSelectedMail, mailContent, setMailContent, loadingMails, loadingContent, setLoadingContent,
	    connecting, loadMailsFromCache, syncMailsFromRemote, prefetchInlineAssets, isSyncing, setIsSyncing,
    downloadingMail = false, mailDownload = null,
	    openMail, detachMailToWindow, detachMailToWindowFromList, getShortTime,
    currentPage, setCurrentPage, maxPage: _maxPage, perPage, setPerPage,
    isMailFullscreen, toggleMailFullscreen,
    deleteMailsOptimistic, moveMailsOptimistic, setMailsSeenState, onMailMutated, setMailStar, queueAction, createMailbox,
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
    onOpenSubscriptions,
    onWaitingChanged,
    followUpRequest = null,
    onFollowUpHandled,
    onOpenMessageAt,
    folderActions = null,
}) {
    const { t, i18n } = useTranslation()
    const localAi = useLocalAiPreferences()
    const readingSettings = useMailReadingSettings()
    const [darkReader, setDarkReader] = useState(false)
    useLayoutEffect(() => {
        const root = document.documentElement
        const update = () => {
            const theme = root.dataset.themeBase || root.dataset.theme
            setDarkReader(theme === 'dark' || (theme !== 'light' && getSystemPreferredThemeName() === 'dark'))
        }
        update()
        const observer = new MutationObserver(update)
        observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-theme-base'] })
        return () => observer.disconnect()
    }, [])

    const hasFolderAccess = folders.length > 0
    const hasMailSource = canUseRemoteMail || hasFolderAccess
    const safeToolbarStyle = normalizeToolbarStyle(toolbarStyle)
    const [isManualRefreshing, setIsManualRefreshing] = useState(false)
    const [expandedFolders, setExpandedFolders] = useState(['INBOX'])
    const [folderWidth, setFolderWidth] = useState(240)
    const [listWidth, setListWidth] = useState(380)
    const [minListWidth, setMinListWidth] = useState(300)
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
	    const [overlayPanel, setOverlayPanel] = useState(null) // null | 'folders'
    const isNarrow = layoutMode === 'narrow'
    // track if user manually closed each panel (so auto-expand doesn't override)
    const userClosedFolders = useRef(false)
    const userClosedMails = useRef(false)
    const [selectMode, setSelectMode] = useState(false)
    const [selectedMailIds, setSelectedMailIds] = useState(() => new Set())
    const [lastSelectedMailId, setLastSelectedMailId] = useState(null)
    const [isSelectionMenuOpen, setIsSelectionMenuOpen] = useState(false)
    const [isFilterMenuOpen, setIsFilterMenuOpen] = useState(false)
    const [isSortMenuOpen, setIsSortMenuOpen] = useState(false)
    const ribbonId = useId()
    const ribbonRef = useRef(null)
    const [ribbonSelection, setRibbonSelection] = useState({ tabId: null, section: 'home' })
    const activeRibbonTab = ribbonSelection.tabId === activeTabId ? ribbonSelection.section : 'home'
    const [isDownloadAsMenuOpen, setIsDownloadAsMenuOpen] = useState(false)
    const [downloadAsPopoverStyle, setDownloadAsPopoverStyle] = useState(null)
    const [isMoveMenuOpen, setIsMoveMenuOpen] = useState(false)
    const [isLabelMenuOpen, setIsLabelMenuOpen] = useState(false)
    const [activeFilter, setActiveFilter] = useState('all')
    // What the quick unread toggle replaced (see utils/unreadFilterToggle.js).
    // Any other way of choosing a filter forgets it.
    const [unreadToggleMemory, setUnreadToggleMemory] = useState(null)
    const chooseFilter = useCallback((key) => {
        setUnreadToggleMemory(null)
        setActiveFilter(key)
    }, [])
    const filterStatusId = useId()
    // A smart view filters the loaded list it was applied to, and nothing else.
    const [smartViewFilter, setSmartViewFilter] = useState(null)
    const smartViewContext = JSON.stringify([accountId, selectedFolder, listMode, activeSearch?.startedAt])
    const activeSmartView = smartViewFilter?.context === smartViewContext ? smartViewFilter.view : null
    const [sortBy, setSortBy] = useState('date')
    const [sortDirection, setSortDirection] = useState('desc')
    const [attachmentsExpanded, setAttachmentsExpanded] = useState(true)
    const [fileActionLoading, setFileActionLoading] = useState('')
    const [importPreview, setImportPreview] = useState(null) // { mail, content, kind, fileName }
    const [importLoading, setImportLoading] = useState(false)
    const [importError, setImportError] = useState('')
    const [layoutCols, setLayoutCols] = useState(1)
    const [movePopoverStyle, setMovePopoverStyle] = useState(null)
    const [labelPopoverStyle, setLabelPopoverStyle] = useState(null)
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
        const inSmartView = activeSmartView ? new Set(evaluateSmartView(activeSmartView, copy).items) : null
        const filtered = copy.filter((mail) => {
            if (inSmartView && !inSmartView.has(mail)) return false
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
    }, [accountEmail, activeFilter, activeSmartView, activeSnoozes, listMode, mails, selectedFolder, sortBy, sortDirection, spamLabels, spamModel])

    const [smartCategory, setSmartCategory] = useState('all')
    const showSmartTabs = listMode !== 'search' && (selectedFolder || 'INBOX').toUpperCase() === 'INBOX'
    const activeCategory = showSmartTabs ? smartCategory : 'all'
    const [screenerSnapshot, setScreenerSnapshot] = useState(null)
    const screenerState = useMemo(() => (screenerSnapshot && screenerSnapshot.accountId === accountId
        ? screenerSnapshot.value : readScreenerState(accountId)), [screenerSnapshot, accountId])
    const refreshScreener = () => setScreenerSnapshot({ accountId, value: readScreenerState(accountId) })
    // The category chosen for a sender while reviewing wins over the guess.
    const categoryOf = useCallback((mail) => (
        screenerState.addresses[normalizeSenderAddress(mail?.address)]?.splitKey || classifyMail(mail)
    ), [screenerState])
    const visibleMails = useMemo(
        () => (activeCategory === 'all'
            ? filteredMails
            : filteredMails.filter((mail) => categoryOf(mail) === activeCategory)),
        [activeCategory, categoryOf, filteredMails],
    )
    const selectSmartCategory = (category) => {
        setSmartCategory(category)
        setCurrentPage(1)
        setSelectMode(false)
        setSelectedMailIds(new Set())
    }

    // Known contacts skip the new-sender prompt, which waits until they load.
    const [contactEmails, setContactEmails] = useState(null)
    const [contactsAttempt, setContactsAttempt] = useState(0)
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
    }, [accountId, contactsAttempt])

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

    // The rows J/K walk, in the order they are displayed: messages in the flat
    // list, threads (by their latest message) in the threaded list. Keys are
    // stable across re-sorts, so the keyboard cursor survives removals.
    const keyboardRows = useMemo(() => (threadedEnabled
        ? visibleThreads.map((thread) => {
            const mails = Array.isArray(thread?.mails) ? thread.mails : []
            return { key: `thread:${thread?.id}`, mail: mails[mails.length - 1] ?? null, mails }
        })
        : visibleMails.map((mail) => ({ key: mailKey(mail, selectedFolder), mail, mails: [mail] }))
    ), [selectedFolder, threadedEnabled, visibleMails, visibleThreads])
    const keyboardRowIndex = threadedEnabled ? selectedThreadGlobalIndex : selectedGlobalIndex
    // Where the cursor sits after rows were archived or deleted without a
    // successor being opened (bulk selections, Drafts, an open tab or composer).
    const cursorGapRef = useRef(null)
    useEffect(() => {
        if (selectedMail) cursorGapRef.current = null
    }, [selectedMail])
    useEffect(() => {
        cursorGapRef.current = null
    }, [selectedFolder, listMode, threadedEnabled])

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
    const canOpenActionMail = actionableMails.length === 1
    const allActionMailsSeen = hasAnyActionMail && actionableMails.every((mail) => mail.seen === true)
    const readToggleLabel = allActionMailsSeen ? 'Mark as unread' : 'Mark as read'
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
            if (!isComposeDraftDirty(recoveredDraft)) {
                const recovered = await loadComposeRecovery({ accountId, slot: 'tab' })
                if (recovered?.draft && isComposeDraftDirty(recovered.draft)) {
                    if (await confirmDialog(t('A recovered draft is available. Restore it?'))) recoveredDraft = recovered.draft
                    else void clearComposeRecovery({ accountId, slot: 'tab' })
                }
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
            if (!isComposeDraftDirty(draft)) {
                const recovery = await loadComposeRecovery({ accountId, slot: 'inline' })
                if (recovery?.draft && isComposeDraftDirty(recovery.draft)) {
                    if (await confirmDialog(t('A recovered draft is available. Restore it?'))) composeDraft = recovery.draft
                    else void clearComposeRecovery({ accountId, slot: 'inline' })
                }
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

    const enqueueDelayedSend = useCallback(({ draft: composedDraft, target, onAfterClose, onUndoRestore, onCommitted }) => {
        // The id stays on the draft, so a draft restored after a failed or
        // undone send retries under the same id instead of sending twice.
        const draft = withComposeSubmissionId(composedDraft)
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
                    void clearComposeRecovery({ accountId, slot: target?.type === 'inline' ? 'inline' : 'tab' })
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
                void clearComposeRecovery({ accountId, slot: target?.type === 'inline' ? 'inline' : 'tab' })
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
            // The exit dialog has no Send: leaving a message is never one
            // Enter away from sending it.
            if (action === 'discard') {
                closeComposeTarget(prompt.target)
                void clearComposeRecovery({ accountId, slot: prompt.target?.type === 'inline' ? 'inline' : 'tab' })
                closeComposeExitPrompt()
                await continueComposeExitIntent(prompt)
                return
            }

            if (action === 'save') {
                await saveComposeDraft(prompt.draft)
                closeComposeTarget(prompt.target)
                void clearComposeRecovery({ accountId, slot: prompt.target?.type === 'inline' ? 'inline' : 'tab' })
                closeComposeExitPrompt()
                await continueComposeExitIntent(prompt)
            }
        } catch (error) {
            console.error('Failed to finish compose exit action:', error)
            notify.error(error?.message || t('Failed to complete compose action.'))
        } finally {
            setComposeActionBusy(false)
        }
    }, [accountId, closeComposeExitPrompt, closeComposeTarget, composeExitPrompt, continueComposeExitIntent, saveComposeDraft, t])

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

    const [printMessages, setPrintMessages] = useState(null)
    const [forensics, setForensics] = useState(null)

    async function openForensics(mail, content, mailbox) {
        const raw = content?.raw_headers || content?.rawHeaders || mail.raw_headers || mail.rawHeaders
            || content?.headers || mail.headers
        const rawHeaders = typeof raw === 'string' && raw.trim()
            ? extractRfc822Headers(raw)
            : mail.isImported ? '' : headersFromRawBytes(await fetchMailRawBytes({ ...mail, mailbox }))
        setForensics({ rawHeaders, subject: content?.subject || mail.subject })
    }

    function handlePrintMail() {
        if (activeTabId) {
            if (activeTabMail && activeTabContent) setPrintMessages([printableMessage(activeTabMail, activeTabContent)])
            return
        }
        runFileAction('print', async (mail, content) => {
            const messages = []
            const items = showThreadReader ? selectedThread.mails.slice().reverse() : [mail]
            for (const item of items) {
                const body = sameMail(item, mail, selectedFolder) && content
                    ? content
                    : threadReaderContentByIdSafe?.[mailKey(item, selectedFolder)] || await loadMailContentForDraft(item)
                if (!body) throw new Error(t('Failed to load message content.'))
                messages.push(printableMessage(item, body))
            }
            setPrintMessages(messages)
        })
    }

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
        // A label change can move a message between label mailboxes.
        if (successful.size > 0) void onMailMutated?.([...successful].map((key) => JSON.parse(key)[0]))
        return failed.length === 0
    }, [listMode, onMailMutated, queueAction, selectedFolder, setMails, setSelectedMail, setTabs, t])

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

    const selectionMenuRef = useRef(null)
    const filterMenuRef = useRef(null)
    const sortMenuRef = useRef(null)
    const containerRef = useRef(null)
    const moveMenuRef = useRef(null)
    const labelMenuRef = useRef(null)
    const downloadAsMenuRef = useRef(null)
    const importFileInputRef = useRef(null)
    const mailItemMenuRef = useRef(null)
    // { kind: 'folder' | 'list', startX, startWidth, direction } while a
    // panel edge is dragged. Widths follow the pointer's movement, so the
    // handles work wherever the panel sits (RTL, right-hand layout regions).
    const panelResizeRef = useRef(null)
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
    const mailListLayoutKey = JSON.stringify([accountId, selectedFolder, displayCols, messageListDensity])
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

    useEffect(() => {
        if (!mailItemMenu?.mail) return
        const trigger = document.activeElement
        mailItemMenuRef.current?.querySelector('button:enabled')?.focus({ preventScroll: true })
        return () => {
            if (document.activeElement === document.body && trigger?.isConnected) trigger.focus({ preventScroll: true })
        }
    }, [mailItemMenu?.mail])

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

        // Sum the controls rather than taking the last one's right edge, which
        // the title pins to the current width. The title itself can shrink, so
        // it only counts for enough room to stay readable.
        const style = window.getComputedStyle(el)
        const controls = Array.from(el.children).filter((child) => !child.classList.contains('db-list-title'))
        const needed = Math.max(300, Math.ceil(
            96 + controls.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0)
            + (parseFloat(style.columnGap) || 0) * Math.max(0, el.children.length - 1)
            + (parseFloat(style.paddingLeft) || 0)
            + (parseFloat(style.paddingRight) || 0),
        ))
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
        // to sanitized recovery storage first and then moved into its own
        // compose tab, so the latest edits survive and stay one click away.
        const session = inlineComposeSession
        const preservedDraftTabs = []
        if (session) {
            const hasMeaningfulChanges = session.baselineDraft
                ? isComposeDraftModified(session.draft, session.baselineDraft)
                : isComposeDraftDirty(session.draft)
            if (hasMeaningfulChanges) {
                if (accountId) {
                    void saveComposeRecovery({ accountId, slot: 'inline', draft: session.draft })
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
        setIsMoveMenuOpen(false)
        setIsLabelMenuOpen(false)
        setIsDownloadAsMenuOpen(false)
    }, [activeTabId])

    useLayoutEffect(() => {
        const sync = () => {
            if (isMoveMenuOpen) setMovePopoverStyle(ribbonPopoverPosition(moveMenuRef.current))
            if (isLabelMenuOpen) setLabelPopoverStyle(ribbonPopoverPosition(labelMenuRef.current))
            if (isDownloadAsMenuOpen) setDownloadAsPopoverStyle(ribbonPopoverPosition(downloadAsMenuRef.current))
        }
        if (!isMoveMenuOpen && !isLabelMenuOpen && !isDownloadAsMenuOpen) return
        sync()
        window.addEventListener('resize', sync)
        window.addEventListener('scroll', sync, true)
        return () => {
            window.removeEventListener('resize', sync)
            window.removeEventListener('scroll', sync, true)
        }
    }, [isDownloadAsMenuOpen, isLabelMenuOpen, isMoveMenuOpen, layoutRegions.tools])

    /* ─── Focus reading ───────────────────────────────────────────── */
    // The open message alone: the app rail, mailboxes, list and tabs are
    // hidden (still mounted, inert) and the reading pane, with its iframe, is
    // left exactly as it is. Nothing here is persisted.
    const [readerFocus, setReaderFocus] = useState(null) // { accountId, mailKey, returnFocus, listScroll }
    const readerFocusToggleRef = useRef(null)
    const readerFocusButtonId = useId()
    const readerFocusEligible = canUseReaderFocus({
        selectedMail,
        activeTabId,
        composing: Boolean(inlineComposeSession),
        importPreview: Boolean(importPreview),
        mailFullscreen: isMailFullscreen,
        hasMailSource,
        keyringBlocked,
    })
    const readerFocusActive = Boolean(readerFocus) && readerFocusEligible && readerFocus.accountId === accountId
    // Anything that takes the message out of the reading pane (a draft, a tab,
    // another account) ends focus reading; it does not come back by itself.
    if (readerFocus && !readerFocusActive) setReaderFocus(null)
    const readerFocusLatestRef = useRef({})
    readerFocusLatestRef.current = { accountId, mailKey: selectedMessageKey, listNode: mailListNode }
    const readerFocusSnapshotRef = useRef(null)
    const readerFocusExplicitExitRef = useRef(false)
    // Keeps the reader on the same paragraph while its width changes.
    const keepReaderScroll = () => {
        const node = containerRef.current?.querySelector('.db-right-panel > .db-mail-content')
        if (!node) return
        const range = node.scrollHeight - node.clientHeight
        const ratio = range > 0 ? node.scrollTop / range : 0
        window.requestAnimationFrame(() => {
            const next = node.scrollHeight - node.clientHeight
            if (node.isConnected && next > 0) node.scrollTop = Math.round(ratio * next)
        })
    }
    const enterReaderFocus = () => {
        if (!readerFocusEligible || readerFocusActive) return
        const active = document.activeElement
        const returnFocus = active && active !== document.body && typeof active.focus === 'function' ? active : null
        // Move focus out of the panes before they are hidden, never leave it
        // on an element that is about to disappear.
        const reader = containerRef.current?.querySelector('.db-right-panel')
        if (!reader?.contains(active)) {
            const toggle = readerFocusToggleRef.current
            if (toggle) toggle.focus({ preventScroll: true })
            else active?.blur?.()
        }
        keepReaderScroll()
        setReaderFocus({
            accountId,
            mailKey: selectedMessageKey,
            returnFocus,
            listScroll: mailListNode ? mailListNode.scrollTop : null,
        })
    }
    const exitReaderFocus = () => {
        if (!readerFocus) return
        readerFocusExplicitExitRef.current = true
        keepReaderScroll()
        setReaderFocus(null)
    }
    const toggleReaderFocus = () => (readerFocusActive ? exitReaderFocus() : enterReaderFocus())
    const readerFocusControlsRef = useRef(null)
    readerFocusControlsRef.current = { exit: exitReaderFocus, toggle: toggleReaderFocus }
    useEffect(() => {
        if (readerFocusActive) {
            readerFocusSnapshotRef.current = readerFocus
            return undefined
        }
        const snapshot = readerFocusSnapshotRef.current
        if (!snapshot) return undefined
        readerFocusSnapshotRef.current = null
        const explicit = readerFocusExplicitExitRef.current
        readerFocusExplicitExitRef.current = false
        // After the panes are laid out again: the list returns to where it was
        // if the same message is still open, and focus returns to where it was
        // only when the user left focus reading themselves (a reply that ended
        // it keeps focus in the composer).
        const frame = window.requestAnimationFrame(() => {
            const latest = readerFocusLatestRef.current
            const listScroll = readerFocusListScroll(snapshot, latest)
            if (listScroll !== null && latest.listNode?.isConnected) latest.listNode.scrollTop = listScroll
            if (explicit) readerFocusReturnTarget(snapshot, readerFocusToggleRef.current)?.focus({ preventScroll: true })
        })
        return () => window.cancelAnimationFrame(frame)
    }, [readerFocusActive, readerFocus])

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
                if (isDownloadAsMenuOpen) {
                    setIsDownloadAsMenuOpen(false)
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
                if (overlayPanel) {
                    setOverlayPanel(null)
                    return
                }
                if (readerFocusActive) {
                    e.preventDefault()
                    readerFocusControlsRef.current?.exit()
                    return
                }
                if (selectMode) {
                    setSelectMode(false)
                    setSelectedMailIds(new Set())
                    return
                }
                if (selectedMail) {
                    // Closing the message keeps the keyboard cursor on its row:
                    // J then opens the row below it and K the row above.
                    if (keyboardRowIndex >= 0) {
                        const order = keyboardRows.map((row) => row.key)
                        cursorGapRef.current = {
                            next: order[keyboardRowIndex + 1] ?? null,
                            previous: order[keyboardRowIndex - 1] ?? null,
                            removed: [],
                            folder: selectedFolder,
                            listMode,
                        }
                    }
                    setMailContent(null)
                    setSelectedMail(null)
                    return
                }
            }  
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [shortcutsBlocked, isMailFullscreen, composeExitPrompt, closeMailItemMenu, overlayPanel, isDownloadAsMenuOpen, isFilterMenuOpen, isLabelMenuOpen, isMoveMenuOpen, isSelectionMenuOpen, isSortMenuOpen, mailItemMenu, readerFocusActive, selectMode, selectedMail, setMailContent, setSelectedMail, keyboardRowIndex, keyboardRows, selectedFolder, listMode])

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
    }, [activeFilter, activeSmartView, sortBy, sortDirection, setCurrentPage])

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
            const drag = panelResizeRef.current
            if (drag?.kind === 'folder') {
                setFolderWidth(resizedPanelWidth(drag, e.clientX, 160, 500))
            } else if (drag?.kind === 'list') {
                setListWidth(resizedPanelWidth(drag, e.clientX, minListWidth, 900))
            }
        }
        const handleMouseUp = () => {
            if (!panelResizeRef.current) return
            panelResizeRef.current = null
            document.body.classList.remove('resizing')
        }
        document.addEventListener('mousemove', handleMouseMove)
        document.addEventListener('mouseup', handleMouseUp)
        return () => {
            document.removeEventListener('mousemove', handleMouseMove)
            document.removeEventListener('mouseup', handleMouseUp)
        }
    }, [minListWidth])

    const startPanelResize = (kind, event) => {
        const panel = event.currentTarget.parentElement?.querySelector(
            kind === 'folder' ? ':scope > .db-folder-panel' : ':scope > .db-center-panel',
        )
        panelResizeRef.current = {
            kind,
            startX: event.clientX,
            startWidth: panel?.getBoundingClientRect().width || (kind === 'folder' ? folderWidth : Math.max(listWidth, minListWidth)),
            direction: panelResizeDirection(panel?.getBoundingClientRect(), event.currentTarget.getBoundingClientRect()),
        }
        document.body.classList.add('resizing')
    }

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
        const sideRibbon = ['left', 'right'].includes(layoutRegions.tools) ? ribbonRef.current : null

        const compute = () => {
            const available = el.offsetWidth - (sideRibbon?.offsetWidth ?? 0)
            const listNeeds = Math.max(listWidth, minListWidth)
            const needsForFull = folderWidth + listNeeds + MIN_CONTENT
            const needsForMedium = listNeeds + MIN_CONTENT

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
                // Narrow mode: one pane at a time, the list or the open message
                setLayoutMode('narrow')
                setFoldersHidden(true)
            }
        }

        const ro = new ResizeObserver(compute)
        ro.observe(el)
        if (sideRibbon) ro.observe(sideRibbon)
        compute()
        return () => ro.disconnect()
    }, [folderWidth, layoutRegions.tools, listWidth, minListWidth])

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
    const [mailboxDisplay, setMailboxDisplay] = useState(null)
    const displayPreferences = useMemo(() => mailboxDisplay && mailboxDisplay.accountId === accountId
        ? mailboxDisplay.value : readMailboxDisplay(accountId), [mailboxDisplay, accountId])
    useEffect(() => {
        const reload = (event) => {
            if (!event.key || event.key === mailboxDisplayKey(accountId)) {
                setMailboxDisplay({ accountId, value: readMailboxDisplay(accountId) })
            }
        }
        window.addEventListener('storage', reload)
        return () => window.removeEventListener('storage', reload)
    }, [accountId])

    const hiddenFolders = Array.isArray(displayPreferences.hidden) ? displayPreferences.hidden : []
    const labelColors = displayPreferences.colors || {}
    const updateDisplayPreferences = useCallback((change) => {
        try {
            const value = updateMailboxDisplay(accountId, typeof change === 'function' ? change : () => change)
            setMailboxDisplay({ accountId, value })
            return true
        } catch {
            notify.error(t('Could not save mailbox preferences.'))
            return false
        }
    }, [accountId, t])

    const [readingListAccount, setReadingListAccount] = useState(null)
    const queue = useMemo(() => readingQueue(displayPreferences.readingQueue), [displayPreferences.readingQueue])
    const [receiptRadarAccount, setReceiptRadarAccount] = useState(null)
    const receiptRadarOpen = !!accountId && receiptRadarAccount === accountId
    // Folder rows may carry no mailbox of their own. Name it, so a row is the
    // same one in search results and the same UID elsewhere is not.
    const locatedMails = useMemo(() => (Array.isArray(mails)
        ? mails.map((mail) => (mail?.mailbox ? mail : { ...mail, mailbox: selectedFolder || 'INBOX' }))
        : []), [mails, selectedFolder])
    const [screenerAccount, setScreenerAccount] = useState(null)
    const screenerOpen = !!accountId && screenerAccount === accountId
    // null (still loading) until the inbox itself is listed, so that an empty
    // queue always means that every sender was reviewed.
    const screenerQueue = useMemo(() => {
        if (!screenerOpen || contactEmails?.accountId !== accountId) return null
        if (listMode === 'search' || mailboxIdentity(selectedFolder || 'INBOX') !== 'INBOX') return null
        if (locatedMails.length ? locatedMails.some((mail) => mailboxIdentity(mail.mailbox) !== 'INBOX') : loadingMails) return null
        const snoozed = new Set(activeSnoozes.map(({ key }) => key))
        return buildScreenerQueue(locatedMails.filter((mail) => !snoozed.has(mailKey(mail))), {
            accountId, knownContacts: contactEmails.emails, ownAddresses: [accountEmail], screenerState,
        })
    }, [accountEmail, accountId, activeSnoozes, contactEmails, listMode, loadingMails, locatedMails, screenerOpen, screenerState, selectedFolder])
    const openScreener = () => {
        refreshScreener()
        if (contactEmails?.accountId !== accountId) setContactsAttempt((attempt) => attempt + 1)
        // First-time senders are reviewed in the inbox only.
        if (listMode === 'search' || mailboxIdentity(selectedFolder || 'INBOX') !== 'INBOX') {
            if (onSelectFolder) onSelectFolder('INBOX')
            else setSelectedFolder('INBOX')
        }
        setScreenerAccount(accountId)
    }
    // One of the local tools: 'views', 'health', 'aliases' or 'feeds'.
    const [localTool, setLocalTool] = useState(null)
    const openTool = localTool && localTool.accountId === accountId ? localTool.name : null
    const closeTool = () => setLocalTool(null)
    const toolOpener = (name) => (accountId ? (event) => {
        event.currentTarget.focus()
        // Inbox health describes the inbox only.
        if (name === 'health' && (listMode === 'search' || mailboxIdentity(selectedFolder || 'INBOX') !== 'INBOX')) {
            if (onSelectFolder) onSelectFolder('INBOX')
            else setSelectedFolder('INBOX')
        }
        setLocalTool({ accountId, name })
    } : undefined)
    const inboxMails = useMemo(() => locatedMails.filter((mail) => mailboxIdentity(mail.mailbox) === 'INBOX'), [locatedMails])

    const [archiveProof, setArchiveProof] = useState(null)
    const archiveProofRequest = useRef(null)
    useEffect(() => () => {
        archiveProofRequest.current?.abort()
        setArchiveProof(null)
    }, [accountId])
    const openArchiveProof = async (mail, content, mailbox) => {
        archiveProofRequest.current?.abort()
        if (mail.isImported) {
            setArchiveProof({ ...mail, ...content })
            return
        }
        const controller = new AbortController()
        archiveProofRequest.current = controller
        try {
            const message = await loadArchiveProofMessage(accountId, mail, mailbox, controller.signal)
            if (!controller.signal.aborted) setArchiveProof(message)
        } catch (error) {
            if (!controller.signal.aborted) console.error('Could not prepare the archive proof:', error)
        }
    }
    const saveReadingEntry = (item, saved) => updateDisplayPreferences((current) => ({
        readingQueue: setReadLater(current.readingQueue, item, saved),
    }))
    const renderReadLater = (mail, { mailbox, inMenu = false, minutes } = {}) => {
        if (!accountId || !mail || mail.isImported) return null
        const item = readingIdentity(mail, mailbox || (listMode === 'search' ? null : selectedFolder))
        const saved = !!item && queue.some((entry) => readingKey(entry) === readingKey(item))
        const label = saved ? t('Remove from reading list') : t('Read later')
        const title = !item ? t('Message unavailable') : minutes ? t('{{action}} · {{minutes}} min read', { action: label, minutes }) : label
        return (
            <button type="button" disabled={!item} title={title} aria-pressed={saved}
                aria-label={inMenu ? undefined : t('Read later')}
                className={inMenu ? 'db-submenu-popover__item' : `db-mail-action-btn db-read-later${saved ? ' is-active' : ''}`}
                onClick={() => {
                    saveReadingEntry(item, !saved)
                    if (inMenu) closeMailItemMenu()
                }}>
                <BookmarkIcon saved={saved} />{inMenu && label}
            </button>
        )
    }
    const visibleFolders = folderMailboxes.filter((folder) => !hiddenFolders.some((parent) => folderIsInside(folder, parent)))
    const byPath = new Map(visibleFolders.map((path) => [mailboxIdentity(path), path]))
    const favorites = favoriteFolders(displayPreferences.favorites).map((path) => byPath.get(path)).filter(Boolean)
    // Lift top-level leaves, keeping parent nodes and their hierarchy intact.
    const folderTree = buildTree(visibleFolders, ['Folders', ...noselectMailboxes])
        .filter((node) => node.children.length || !favorites.includes(node.fullPath))
    const favoriteNodes = favorites.map((fullPath) => ({ fullPath, children: [], favorite: true }))

    const [completedRename, setCompletedRename] = useState(null)
    useEffect(() => {
        if (!completedRename) return
        setCompletedRename(null)
        if (completedRename.accountId !== accountId) return
        const { before, name } = completedRename
        const next = renamedFolder(before, folders, name)
        if (next) updateDisplayPreferences((current) => ({
            favorites: changeFavoriteFolder(current.favorites, name, next),
            readingQueue: changeReadingFolder(current.readingQueue, name, next),
        }))
    }, [accountId, completedRename, folders, updateDisplayPreferences])

    const labelTree = buildTree(labels, LABEL_NAMESPACE_ROOTS)
    const getLabelColor = (label) => {
        const color = labelColors[stripLabelMailboxNamespace(label).toLowerCase()]
        return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined
    }
    const getLabelTint = (label) => getLabelColor(label) || defaultLabelColor(stripLabelMailboxNamespace(label))
    const renderMailboxDisplaySettings = () => (
        <details className="db-mailbox-display">
            <summary className="db-folder-visibility-toggle">{t('Folder visibility and label colors')}</summary>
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
                    {mailboxPathLabel(t, folder, mailboxRoles[folder])}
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
                            <input type="color" value={color || defaultLabelColor(label)} onChange={(event) => {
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

    const renderFolderCountBadges = (fullPath, favorite) => {
        if (mailboxCountDisplayMode === 'none' || (!favorite && !mailboxCountDisplayMode)) return null
        const raw = mailboxCounts?.[fullPath]
        if (!raw || typeof raw !== 'object') return favorite
            ? <span className="db-folder-count" aria-label={t('Count not yet known')} title={t('Count not yet known')}>—</span>
            : null
        const unread = Number(raw.unread) || 0
        const total = Number(raw.total) || 0
        // One quiet number per folder; the totals stay available on hover.
        const count = mailboxCountDisplayMode === 'total_only' ? total : unread
        if (count <= 0) return null
        return (
            <span className="db-folder-count" title={`${t('Unread')}: ${unread} · ${t('Total')}: ${total}`}>
                {count}
            </span>
        )
    }

    // Folder management menu (right-click or the "⋯" button on a folder).
    const [folderMenu, setFolderMenu] = useState(null)
    const folderMenuRef = useRef(null)
    const focusFolder = useRef(null)
    // A pinned leaf changes lists, which unmounts its original menu trigger.
    useLayoutEffect(() => {
        if (folderMenu || !focusFolder.current) return
        const rows = containerRef.current?.querySelectorAll('[data-folder-path]') || []
        const row = [...rows].find((node) => node.dataset.folderPath === focusFolder.current)
        row?.focus()
        focusFolder.current = null
    }, [folderMenu])
    useEffect(() => {
        setFolderMenu(null)
        setReadingListAccount(null)
        setReceiptRadarAccount(null)
        setScreenerAccount(null)
        setLocalTool(null)
        closeMailItemMenu()
    }, [accountId, closeMailItemMenu])
    const canPin = (name) => !!accountId && visibleFolders.includes(name) && validFolderPath(name)
    const folderMenuAvailable = (name) => {
        if (canPin(name)) return true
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
        setFolderMenu({ accountId, folder: name, trigger: event.currentTarget, style: clampFloatingMenuPosition(left, top, 220, 210) })
    }
    const closeFolderMenu = useCallback(() => setFolderMenu(null), [])
    useEffect(() => {
        if (!folderMenu || !folderMenuRef.current) return undefined
        folderMenuRef.current?.querySelector('button:enabled')?.focus()
        const onPointerDown = (event) => {
            if (!folderMenuRef.current?.contains(event.target)) closeFolderMenu()
        }
        const onKeyDown = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault()
                closeFolderMenu()
                folderMenu.trigger.focus()
            } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                if (!folderMenuRef.current) return
                const buttons = [...folderMenuRef.current.querySelectorAll('button:enabled')]
                if (!buttons.length) return
                event.preventDefault()
                const index = buttons.indexOf(document.activeElement)
                const step = event.key === 'ArrowDown' ? 1 : -1
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
                    : (index + step + buttons.length) % buttons.length
                buttons[next].focus()
            }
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
    const favoriteIndex = favorites.indexOf(folderMenu?.folder)
    const runFolderMenuAction = async (kind) => {
        const name = folderMenu.folder
        closeFolderMenu()
        if (kind === 'pin' || kind === 'up' || kind === 'down') {
            const neighbour = favorites[favoriteIndex + (kind === 'up' ? -1 : 1)]
            updateDisplayPreferences((current) => ({
                favorites: kind === 'pin' ? setFavorite(current.favorites, name, favoriteIndex < 0)
                    : moveFavorite(current.favorites, name, neighbour),
            }))
            focusFolder.current = name
        } else if (kind === 'rename' && await folderActions.rename(name)) {
            setCompletedRename({ accountId, name, before: folders })
        } else if (kind === 'delete' && await folderActions.remove(name)) {
            updateDisplayPreferences((current) => ({
                favorites: changeFavoriteFolder(current.favorites, name),
                readingQueue: changeReadingFolder(current.readingQueue, name),
            }))
        } else if (kind === 'empty') await folderActions.empty(name)
    }
    const folderMenuNode = folderMenu && folderMenu.accountId === accountId ? (
        <div ref={folderMenuRef} onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) closeFolderMenu()
        }}>
            <div className="db-submenu-popover db-folder-menu" role="menu" aria-label={folderMenu.folder} style={folderMenu.style}>
                {canPin(folderMenu.folder) && (
                    <button type="button" role="menuitemcheckbox" aria-checked={favoriteIndex >= 0}
                        className="db-submenu-popover__item" onClick={() => runFolderMenuAction('pin')}>
                        <img alt="" src="/img/icons/star.svg" className="svg-icon-inline" />
                        {favoriteIndex >= 0 ? t('Unpin from Favorites') : t('Pin to Favorites')}
                    </button>
                )}
                {favoriteIndex >= 0 && favorites.length > 1 && (
                    <>
                        <button type="button" role="menuitem" className="db-submenu-popover__item"
                            disabled={favoriteIndex === 0} onClick={() => runFolderMenuAction('up')}>{t('Move up')}</button>
                        <button type="button" role="menuitem" className="db-submenu-popover__item"
                            disabled={favoriteIndex === favorites.length - 1} onClick={() => runFolderMenuAction('down')}>{t('Move down')}</button>
                    </>
                )}
                {folderActions && !folderActions.isProtected(folderMenu.folder) && (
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
                {folderActions?.canEmpty(folderMenu.folder) && (
                    <button type="button" role="menuitem" className="db-submenu-popover__item"
                        disabled={folderActions.blocked} onClick={() => runFolderMenuAction('empty')}>
                        <img alt="" src="/img/icons/trash-bin.svg" className="svg-icon-inline" /> {t('Empty folder')}
                    </button>
                )}
            </div>
        </div>
    ) : null

    const outboxSidebarNode = onOpenOutbox ? (
        <OutboxSidebarItem outboxCounts={outboxCounts} onOpenOutbox={onOpenOutbox} />
    ) : null
    const mailToolsSidebarNode = (
        <MailToolsSidebarItems
            onImportMail={onImportMail}
            onOpenAttachments={onOpenAttachments}
            onOpenReadingList={accountId ? (event) => {
                event.currentTarget.focus()
                setReadingListAccount(accountId)
            } : undefined}
            readingCount={queue.length}
            onOpenScreener={accountId ? (event) => {
                event.currentTarget.focus()
                openScreener()
            } : undefined}
            onOpenReceipts={accountId ? (event) => {
                event.currentTarget.focus()
                setReceiptRadarAccount(accountId)
            } : undefined}
            onOpenSmartViews={toolOpener('views')}
            onOpenHealth={toolOpener('health')}
            onOpenAliases={toolOpener('aliases')}
            onOpenFeeds={toolOpener('feeds')}
            onOpenWaiting={onOpenWaiting}
            onOpenSubscriptions={onOpenSubscriptions}
            waitingCounts={waitingCounts}
        />
    )

    const renderFolderItem = (node, depth = 0) => {
        const info = folderInfo(node.fullPath, mailboxRoles[node.fullPath])
        const isSelected = listMode !== 'search' && selectedFolder === node.fullPath
        const isExpanded = expandedFolders.includes(node.fullPath)
        const title = node.favorite ? mailboxPathLabel(t, node.fullPath, mailboxRoles[node.fullPath])
            : info.builtin ? t(info.label, { context: 'folder' }) : info.label
        const hasChildren = node.children.length > 0
        const labelKey = isLabelMailbox(node.fullPath) ? stripLabelMailboxNamespace(node.fullPath) : ''
        const isDroppableLabel = Boolean(labelKey)
        const isDroppableFolder = isMoveTargetMailbox(node.fullPath)
        const isDroppable = isDroppableLabel || isDroppableFolder

        return (
            <li key={node.fullPath} className="db-folder-node">
                <div className={`db-folder-item${labelKey ? ' db-folder-item--label' : ''}${isSelected ? ' selected' : ''}`} style={{ paddingInlineStart: `${depth * 12}px` }}>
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
                        <div className="db-folder-item-main" role="button" tabIndex={0} title={title}
                            data-folder-path={node.fullPath} aria-label={title} aria-current={isSelected ? 'page' : undefined}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    event.currentTarget.click()
                                } else if (hasChildren && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
                                    event.preventDefault()
                                    if (isExpanded === (event.key === 'ArrowLeft')) toggleExpand(event, node.fullPath)
                                }
                            }}>
                            {hasChildren ? (
                                <span className={`db-folder-chevron ${isExpanded ? 'expanded' : ''}`} onClick={(e) => toggleExpand(e, node.fullPath)}>
                                    <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                                </span>
                            ) : (
                                <span className="db-folder-chevron-placeholder" />
                            )}
                            {labelKey ? (
                                <span className="db-folder-icon db-folder-icon--label" aria-hidden="true">
                                    <span className="db-label-color-dot" style={{ backgroundColor: getLabelTint(labelKey) }} />
                                </span>
                            ) : (
                                <span className="db-folder-icon">{info.icon}</span>
                            )}
                            <span className="db-folder-text">{title}</span>
                        </div>
                        {renderFolderCountBadges(node.fullPath, node.favorite)}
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
                </div>
                {hasChildren && isExpanded && (
                    <ul className="db-folder-children">
                        {node.children.map(child => renderFolderItem(child, depth + 1))}
                    </ul>
                )}
            </li>
        )
    }

    const handleNewFolder = async () => {
        const name = await promptDialog(t('New folder name:'))
        if (!name?.trim()) return
        const mailboxName = applyMailboxNamespace(name.trim(), getMailboxNamespacePrefix(folders, ['Folders']))
        if (folderActions) await folderActions.create(mailboxName)
        else await createMailbox(mailboxName)
    }

    const renderFolderSection = (title, nodes, className = '') => (
        <li className={`db-folder-section ${className}`.trim()}>
            <div className="db-folder-section__header">
                <span>{title}</span>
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
            <ul className="db-folder-children" aria-label={title}>
                {nodes.map((node) => renderFolderItem(node))}
            </ul>
        </li>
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

    // Removing rows leaves the keyboard cursor in the gap they leave: J then
    // opens the row below it and K the row above, instead of starting over at
    // the top of the list. `removedKeys` are mail keys; a thread row only goes
    // once all of its messages do.
    const cursorGapForRemoval = (removedKeys) => {
        const removed = new Set(removedKeys)
        const goneRows = new Set(keyboardRows
            .filter((row) => row.mails.length > 0 && row.mails.every((mail) => removed.has(mailKey(mail, selectedFolder))))
            .map((row) => row.key))
        if (goneRows.size === 0) return null
        const order = keyboardRows.map((row) => row.key)
        const anchor = keyboardRowIndex >= 0 ? order[keyboardRowIndex] : null
        const gap = cursorGapAfterRemoval(order, goneRows, anchor)
        return gap ? { ...gap, folder: selectedFolder, listMode } : null
    }

    // Archiving or deleting the open message moves on to its neighbour in the
    // list (the next row, or the previous one when it was the last) rather than
    // leaving an empty reading pane. Only the single open message advances:
    // bulk selections, mail tabs, an open composer and Drafts (where opening a
    // row means editing it) keep the reading pane as it was. In the threaded
    // list the neighbour is the next thread row, or the rest of the same thread.
    const neighbourAfterRemoving = (mail, gap) => {
        if (!mail || !selectedMail || isBulkSelection || activeTabId || inlineComposeSession) return null
        if (!sameMail(mail, selectedMail, selectedFolder)) return null
        let neighbour = null
        const row = keyboardRowIndex >= 0 ? keyboardRows[keyboardRowIndex] : null
        const sameThreadRest = threadedEnabled && row
            ? row.mails.filter((item) => !sameMail(item, mail, selectedFolder))
            : []
        if (sameThreadRest.length > 0) {
            neighbour = sameThreadRest[sameThreadRest.length - 1]
        } else if (gap) {
            const target = gap.next ?? gap.previous
            neighbour = keyboardRows.find((item) => item.key === target)?.mail ?? null
        }
        const mailbox = neighbour?.mailbox || selectedFolder || 'INBOX'
        if (!neighbour || mailboxRoles[mailbox] === 'drafts' || folderInfo(mailbox).label === 'Drafts') return null
        return neighbour
    }

    const openNeighbour = (neighbour) => {
        if (!neighbour) return
        const thread = threadedEnabled ? threadData.threadByMailId.get(mailKey(neighbour, selectedFolder)) : null
        void attemptOpenMail(neighbour, thread?.id ?? null)
    }

    // Removing the open message advances to its neighbour, so a fast second
    // click or key press would remove that neighbour too. While a removal that
    // advances is in flight, and for a short moment after the advance, further
    // single-message removals are ignored. Bulk removals do not advance.
    const advancingRemovalRef = useRef(false)
    const removeActionMails = async (remove) => {
        if (!hasAnyActionMail) return
        if (actionableMails.length === 1 && advancingRemovalRef.current) return
        const gap = cursorGapForRemoval(actionableMailIds)
        const neighbour = actionableMails.length === 1 ? neighbourAfterRemoving(actionableMails[0], gap) : null
        if (neighbour) advancingRemovalRef.current = true
        let removed = 0
        try {
            removed = await remove()
            closeActionMenus()
            resetBulkSelection()
            if (removed > 0) {
                cursorGapRef.current = gap
                openNeighbour(neighbour)
            }
        } finally {
            if (neighbour) {
                const release = () => { advancingRemovalRef.current = false }
                if (removed > 0) window.setTimeout(release, 400)
                else release()
            }
        }
    }

    const handleDeleteAction = () => removeActionMails(
        () => deleteMailsOptimistic(actionableMailIds, bulkVisibilityGuard),
    )

    const handleMoveAction = async (destination) => {
        if (!destination) return
        await removeActionMails(() => moveMailsOptimistic(actionableMailIds, destination, bulkVisibilityGuard))
    }

    const handleArchiveAction = async () => {
        if (!hasAnyActionMail) return
        await handleMoveAction(resolveFolderDestination('Archive'))
    }

    // Saves the rule that keeps the sender's future mail out, then the decision.
    const blockSender = async (sender, { action, targetFolder, applyToExisting }) => {
        const res = await apiFetch(`/api/offline/${accountId}/blocked-senders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sender,
                action_type: action,
                target_folder: targetFolder,
                apply_to_existing: applyToExisting
            })
        })

        if (!res.ok) throw new Error('Failed to block sender')
        setSenderDecision(accountId, sender, 'blocked')
        refreshScreener()
    }

    // The review queue keeps a sender for another try when this returns false
    // or rejects. Blocking sends the sender's inbox mail to Spam.
    const handleScreenerDecision = async ({ value: address, decision, splitKey }) => {
        if (decision !== 'blocked') {
            setSenderDecision(accountId, address, decision, undefined, splitKey)
            refreshScreener()
            // A full or unavailable storage is only logged by the writer, so read back.
            return getSenderDecision(accountId, address) === decision
        }
        const targetFolder = resolveFolderDestination('Spam')
        await blockSender(address, { action: 'move', targetFolder, applyToExisting: false })
        const keys = locatedMails
            .filter((mail) => mailboxIdentity(mail.mailbox) === 'INBOX' && normalizeSenderAddress(mail.address) === address)
            .map((mail) => mailKey(mail))
        if (keys.length) moveMailsOptimistic(keys, targetFolder)
        return true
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
                notify.warning(t('Select Folder...'))
                return
            }
            targetFolder = blockSenderSelectedFolder
        }

        const action = actionType === 'Delete' ? 'delete' : 'move'

        try {
            await blockSender(sender, { action, targetFolder, applyToExisting: blockSenderApplyExisting })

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
            notify.error(t('Failed to block sender'))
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

    const handleReplyAction = async (mode = 'reply') => {
        if (!hasAnyActionMail) return
        await composeReplyDraft(actionableMails, mode)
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
    const createItemActions = (mail, content, mailbox) => [
        {
            key: 'print',
            icon: 'print',
            label: t('Print / Save as PDF'),
            onSelect: handlePrintMail,
        },
        {
            key: 'forensics',
            icon: 'mail',
            label: t('Delivery & header forensics'),
            onSelect: () => { void openForensics(mail, content, mailbox) },
        },
        {
            key: 'task',
            icon: 'todo',
            label: t('Create Task'),
            onSelect: () => requestNewTask(mailToTask(mailForItem(mail, content), { t })),
        },
        {
            key: 'event',
            icon: 'calendar',
            label: t('Create Event'),
            onSelect: () => {
                // Left out so the calendar picks its default.
                const prefill = mailToEvent(mailForItem(mail, content), { t })
                delete prefill.calendarId
                requestNewEvent(prefill)
            },
        },
        content && {
            key: 'archive-proof',
            icon: 'archive',
            label: t('Archive proof'),
            onSelect: () => { void openArchiveProof(mail, content, mailbox) },
        },
    ]
    // Lists can omit the Message-ID that the loaded message carries.
    const reminderMail = (mail, content) => ({ ...mail, message_id: content?.message_id || mail.message_id })
    const [reminderVersion, setReminderVersion] = useState(0)
    const handleRemindInThreeDays = async (mail, content) => {
        if (!accountId || !mail) return
        try {
            await saveFollowUp(accountId, buildThreeDayReminderPayload(reminderMail(mail, content)))
            notify.success(t('Follow-up reminder set for 3 days.'))
            setReminderVersion((version) => version + 1)
        } catch (error) {
            notify.error(error?.message || t('Could not save follow-up reminder.'))
        }
    }
    const closeReader = () => {
        setSelectedMail(null)
        setMailContent(null)
    }
    const [readerToggleSlot, setReaderToggleSlot] = useState(null)
    const readingOptions = <ReaderTypographyPopover value={readingSettings.typography} onChange={readingSettings.changeTypography} />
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
                    else refreshScreener()
                }}
            />
        )
    }

    const renderSenderTrust = (mail, content) => {
        const address = content?.from_address || mail?.address
        if (!address || normalizeSenderAddress(address) === normalizeSenderAddress(accountEmail)) return null
        return (
            <ReaderSenderTrust
                name={content?.from_name || mail?.name}
                address={address}
                knownDomains={contactEmails?.accountId === accountId ? contactEmails.emails : undefined}
            />
        )
    }

    const searchSender = (address) => {
        chooseFilter('all')
        resetBulkSelection()
        onSearchBySender(address)
    }
    const renderSenderDetails = (address, name) => (
        <SenderDossierCard
            senderEmail={address}
            senderName={name}
            mails={locatedMails}
            onOpenMail={(preview) => {
                if (sameMail(preview, selectedMail, selectedFolder)) return
                void openMailOrDraft(locatedMails.find((mail) => sameMail(mail, preview)) || preview)
            }}
            onFilterBySender={backendReachable && onSearchBySender ? searchSender : undefined}
        />
    )

    const handleMailItemMenuDelete = async () => {
        if (!mailItemMenu?.mail) return
        const gap = cursorGapForRemoval([mailKey(mailItemMenu.mail, selectedFolder)])
        const neighbour = neighbourAfterRemoving(mailItemMenu.mail, gap)
        const removed = await deleteMailsOptimistic([mailKey(mailItemMenu.mail, selectedFolder)])
        closeMailItemMenu()
        if (removed > 0) {
            cursorGapRef.current = gap
            openNeighbour(neighbour)
        }
    }

    const handleMailItemMenuMove = async (destination) => {
        if (!mailItemMenu?.mail || !destination) return
        const gap = cursorGapForRemoval([mailKey(mailItemMenu.mail, selectedFolder)])
        const neighbour = neighbourAfterRemoving(mailItemMenu.mail, gap)
        const removed = await moveMailsOptimistic([mailKey(mailItemMenu.mail, selectedFolder)], destination)
        closeMailItemMenu()
        if (removed > 0) {
            cursorGapRef.current = gap
            openNeighbour(neighbour)
        }
    }

    const handleMailItemMenuSpam = async () => {
        if (!mailItemMenu?.mail) return
        await handleMailItemMenuMove(resolveFolderDestination('Spam'))
    }

    const handleMailItemMenuArchive = async () => {
        if (!mailItemMenu?.mail) return
        await handleMailItemMenuMove(resolveFolderDestination('Archive'))
    }

    const handleMailItemMenuReply = async (mode) => {
        if (!mailItemMenu?.mail) return
        await composeReplyDraft([mailItemMenu.mail], mode)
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
    const minutes = useMemo(() => readingMinutes(activeTabId ? activeTabContent?.plain_body : mailContent?.plain_body),
        [activeTabId, activeTabContent?.plain_body, mailContent?.plain_body])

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
    const fileActionsDisabled = !selectedMail || loadingContent || fileActionLoading !== ''
    const mailItemMenuMail = mailItemMenu?.mail
        ? (mails.find((mail) => sameMail(mail, mailItemMenu.mail, selectedFolder)) || mailItemMenu.mail)
        : null
    const mailItemReadLabel = mailItemMenuMail?.seen === true ? 'Mark as unread' : 'Mark as read'

    const getTabTitle = useCallback((tab) => {
        if (!tab) return ''
        if (tab.kind === 'compose') {
            return getComposeTitle(tab.linkedPanel && inlineComposeSession ? inlineComposeSession.draft : tab.draft, t)
        }
        return tab.mail?.subject || t('(No Subject)')
    }, [inlineComposeSession, t])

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

    const handleActiveTabReplyAction = async (mode = 'reply') => {
        if (!activeTabMail) return
        const mailbox = activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX'
        await composeReplyDraft([{ ...activeTabMail, mailbox }], mode)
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
        const timer = window.setInterval(() => {
            const session = inlineComposeSessionRef.current
            if (!session || !isComposeDraftDirty(session.draft)) return
            void saveComposeRecovery({ accountId, slot: 'inline', draft: session.draft })
        }, 1500)
        return () => window.clearInterval(timer)
    }, [accountId, inlineComposeSession?.id])

    useEffect(() => {
        const tabId = activeComposeTab?.id
        if (!tabId || !accountId) return undefined
        const timer = window.setInterval(() => {
            const tab = activeComposeTabRef.current
            if (!tab || !isComposeDraftDirty(tab.draft)) return
            void saveComposeRecovery({ accountId, slot: 'tab', draft: tab.draft })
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
        reply_all: () => { void handleReplyAction('reply_all') },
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
        filter_unread: () => {
            const next = toggleUnreadFilter({
                activeFilter,
                memory: unreadToggleMemory,
                context: { accountId, folder: selectedFolder, listMode },
            })
            setUnreadToggleMemory(next.memory)
            setActiveFilter(next.filter)
        },
        reader_focus: () => readerFocusControlsRef.current?.toggle(),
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

    // J/K move through the visible rows (across pages, in displayed order) and
    // open the message. With nothing open after a removal, they continue from
    // the gap the removed rows left.
    const stepSelectedMail = (delta) => {
        if (activeTabId || keyboardRows.length === 0) return
        const order = keyboardRows.map((row) => row.key)
        let nextIndex
        if (keyboardRowIndex >= 0) {
            nextIndex = keyboardRowIndex + delta
        } else {
            const gap = cursorGapRef.current
            const gapIndex = gap && gap.folder === selectedFolder && gap.listMode === listMode
                ? indexFromCursorGap(order, gap, delta)
                : -1
            nextIndex = gapIndex >= 0 ? gapIndex : (delta > 0 ? 0 : keyboardRows.length - 1)
        }
        if (nextIndex < 0 || nextIndex >= keyboardRows.length) return
        const nextMail = keyboardRows[nextIndex].mail
        if (!nextMail) return
        const nextPage = Math.floor(nextIndex / perPageValue) + 1
        if (nextPage !== currentPage) setCurrentPage(nextPage)
        const thread = threadedEnabled ? threadData.threadByMailId.get(mailKey(nextMail, selectedFolder)) : null
        void attemptOpenMail(nextMail, thread?.id ?? null)
    }

    // Every shortcut, including the single-key mail actions (J/K/E/S/R/A/F/#/C)
    // and the G-chord folder jumps (G I / G S / G D / G T / G A), comes from the
    // one user-editable keymap, so disabling or rebinding one in Settings takes
    // its key away here too. The matcher ignores editable targets for plain keys.
    const shortcutMatcherRef = useRef(null)
    if (!shortcutMatcherRef.current) shortcutMatcherRef.current = createShortcutMatcher()
    // Shortcuts that only apply in some states. A guard returning false lets
    // the key through untouched (no preventDefault), so a field, a draft or a
    // tab keeps its own meaning for it. Ctrl+Shift+U is also Unicode entry in
    // GTK text fields, which matchChord does not skip because of the modifier.
    const shortcutGuardsRef = useRef({})
    shortcutGuardsRef.current = {
        filter_unread: (event) => !isEditingEvent(event) && !inlineComposeSession && !activeTabId,
        reader_focus: () => readerFocusActive || readerFocusEligible,
    }
    const jumpToFolderShortcut = (folder) => {
        if (activeTabId) setActiveTabId(null)
        const target = folder === 'INBOX'
            ? (folders.find((name) => name.toUpperCase() === 'INBOX' || mailboxRoles[name] === 'inbox') || 'INBOX')
            : resolveFolderDestination(folder)
        if (!folders.includes(target)) return
        if (onSelectFolder) onSelectFolder(target)
        else setSelectedFolder(target)
    }
    shortcutActionsRef.current.go_inbox = () => jumpToFolderShortcut('INBOX')
    shortcutActionsRef.current.go_sent = () => jumpToFolderShortcut('Sent')
    shortcutActionsRef.current.go_drafts = () => jumpToFolderShortcut('Drafts')
    shortcutActionsRef.current.go_trash = () => jumpToFolderShortcut('Trash')
    shortcutActionsRef.current.go_archive = () => jumpToFolderShortcut('Archive')

    const [shortcutComboMap, setShortcutComboMap] = useState(() => getActiveComboMap())
    const readerFocusHint = formatCombo(Object.keys(shortcutComboMap).find((key) => shortcutComboMap[key] === 'reader_focus') || '')
    useEffect(() => {
        const reload = () => setShortcutComboMap(getActiveComboMap())
        window.addEventListener('guvercin-shortcuts-changed', reload)
        return () => window.removeEventListener('guvercin-shortcuts-changed', reload)
    }, [])

    useEffect(() => {
        const matcher = shortcutMatcherRef.current
        const onKeyDown = (event) => {
            if (shortcutsBlocked || composeExitPrompt || event.defaultPrevented
                || document.querySelector('dialog[open]')) {
                matcher.reset()
                return
            }
            // Sequences resolve before single keys, so "G S" reaches Sent even
            // though a bare S is also bound to "toggle star".
            const actionId = matcher.match(event, shortcutComboMap)
            const run = actionId ? shortcutActionsRef.current[actionId] : null
            if (!run) return
            const guard = shortcutGuardsRef.current[actionId]
            if (guard && !guard(event)) return
            event.preventDefault()
            // Holding E or # must move one message, not empty the folder.
            if (event.repeat && NON_REPEATING_SHORTCUTS.has(actionId)) return
            run()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [shortcutComboMap, shortcutsBlocked, composeExitPrompt])

    const activeFolderKey = selectedFolder || 'INBOX'
    const activeFolderInfo = folderInfo(activeFolderKey, mailboxRoles[activeFolderKey])
    const activeFolderTitle = activeFolderInfo.builtin ? t(activeFolderInfo.label, { context: 'folder' }) : activeFolderInfo.label
    const tabsBarNode = (
            <div className="mail-tab-bar">
                <button
                    className={`mail-tab-item main-tab ${!activeTabId ? 'active' : ''}`}
                    onClick={() => setActiveTabId(null)}
                >
                    {activeFolderInfo.icon} {activeFolderTitle}
                </button>
                {tabs.map(tab => (
                    <button
                        key={tab.id}
                        className={`mail-tab-item ${activeTabId === tab.id ? 'active' : ''}`}
                        onClick={() => setActiveTabId(tab.id)}
                    >
                        <span className="mail-tab-label">{getTabTitle(tab)}</span>
                        <span className="mail-tab-close" title={t('Close tab')} onClick={(e) => closeTab(e, tab.id)}><img alt="" src="/img/icons/close.svg" className="svg-icon-inline" /></span>
                    </button>
                ))}
            </div>
    )

    const showMailboxes = () => {
        // Docked when there is room; otherwise a drawer, so the message is not squeezed.
        if (layoutMode === 'full') {
            userClosedFolders.current = false
            setOverlayPanel(null)
            setFoldersHidden(false)
        } else {
            setOverlayPanel((panel) => (panel === 'folders' ? null : 'folders'))
        }
    }
    const hideMailboxes = () => {
        setOverlayPanel(null)
        if (foldersHidden) return
        userClosedFolders.current = true
        setFoldersHidden(true)
    }
    const toggleListPane = () => {
        userClosedMails.current = !mailsHidden
        setMailsHidden(!mailsHidden)
    }

    const toolbarInTab = Boolean(activeTabId)
    const toolbarMails = toolbarInTab ? [activeTabMail].filter(Boolean) : actionableMails
    const toolbarImported = Boolean(activeTabMail?.isImported)
    const toolbarBlocked = toolbarMails.length === 0
    useEffect(() => {
        if (!toolbarBlocked) return
        setIsMoveMenuOpen(false)
        setIsLabelMenuOpen(false)
    }, [toolbarBlocked])
    const toolbarReadLabel = toolbarInTab
        ? t(activeTabMail?.seen ? 'Mark as unread' : 'Mark as read')
        : t(readToggleLabel)
    const guardMailRemoval = (action) => (event) => {
        // A double-click can land on the next message after the first click advances
        // the selection. Keyboard activation has a click count of zero.
        if (event.detail > 1) return
        const trigger = event.detail === 0 ? event.currentTarget : null
        void action().then(() => {
            if (!trigger) return
            requestAnimationFrame(() => {
                if (document.activeElement !== document.body || (trigger.isConnected && !trigger.disabled)) return
                const ribbon = ribbonRef.current
                const fallback = ribbon?.querySelector('.db-ribbon-actions__visible .db-new-mail-btn')
                    || ribbon?.querySelector('[role="tab"][aria-selected="true"]')
                fallback?.focus()
            })
        })
    }
    const newMailAction = { key: 'new', icon: 'new-mail', label: t('New Mail'), onClick: handleNewMail }
    const sourceAction = {
        key: 'source', icon: 'mail', label: t('Source'),
        disabled: toolbarInTab ? !activeTabMail : !canOpenActionMail,
        onClick: () => {
            const mail = toolbarInTab ? activeTabMail : actionableMails[0]
            const content = toolbarInTab ? activeTabContent : sameMail(selectedMail, mail, selectedFolder) ? mailContent : null
            openHeadersPanel(mail, content, (toolbarInTab && activeTab?.mailbox) || mail?.mailbox || selectedFolder || 'INBOX')
        },
    }
    const closeTabAction = {
        key: 'close', icon: 'close', label: t('Close tab'),
        onClick: (event) => closeTab(event, activeTabId),
    }
    const messageActions = [
        {
            key: 'reply', icon: 'reply', label: t('Reply'),
            onClick: () => toolbarInTab ? handleActiveTabReplyAction() : handleReplyAction(),
        },
        {
            key: 'reply_all', icon: 'reply-all', label: t('Reply all'),
            onClick: () => toolbarInTab ? handleActiveTabReplyAction('reply_all') : handleReplyAction('reply_all'),
        },
        {
            key: 'forward', icon: 'forward', label: t('Forward'),
            onClick: () => toolbarInTab ? handleActiveTabForwardAction() : handleForwardAction(),
        },
        {
            key: 'archive', icon: 'archive', label: t('Archive'),
            onClick: guardMailRemoval(toolbarInTab ? handleActiveTabArchiveAction : handleArchiveAction),
        },
        // Delete already moves to Trash outside Trash (and deletes for good
        // inside it), so the ribbon carries no separate "Move to Trash". That
        // stays on the keyboard shortcut and in the Move menu.
        {
            key: 'delete', icon: 'trash-bin', label: t('Delete'),
            onClick: guardMailRemoval(toolbarInTab ? handleActiveTabDeleteAction : handleDeleteAction),
        },
        {
            key: 'move', icon: 'folder', label: t('Move'), wrapRef: moveMenuRef, open: isMoveMenuOpen,
            onClick: () => {
                closeActionMenus()
                setIsMoveMenuOpen(!isMoveMenuOpen)
            },
            close: () => setIsMoveMenuOpen(false),
            popover: (
                <div className="db-submenu-popover" style={movePopoverStyle || undefined} onWheel={(event) => event.stopPropagation()}>
                    {moveFolderOptions.map((folder) => (
                        <button
                            key={folder}
                            type="button"
                            className="db-submenu-popover__item"
                            onClick={() => { void (toolbarInTab ? handleActiveTabMoveAction(folder) : handleMoveAction(folder)) }}
                        >
                            {folderDisplayName(t, folder)}
                        </button>
                    ))}
                    <hr className="db-submenu-popover__divider" />
                    <button
                        type="button"
                        className="db-submenu-popover__item"
                        onClick={() => { void (toolbarInTab ? handleCreateFolderAndMoveFromTab() : handleCreateFolderAndMove()) }}
                    >
                        <Icon name="plus" /> {t('New Folder')}
                    </button>
                </div>
            ),
        },
        {
            key: 'labels', icon: 'label', label: t('Labels'), wrapRef: labelMenuRef, open: isLabelMenuOpen,
            onClick: () => {
                closeActionMenus()
                setIsLabelMenuOpen(!isLabelMenuOpen)
            },
            close: () => setIsLabelMenuOpen(false),
            popover: isLabelMenuOpen && renderLabelChecklist(
                toolbarMails,
                toolbarInTab ? handleActiveTabLabelToggleAction : handleLabelToggleAction,
                toolbarInTab ? handleActiveTabCreateLabelAction : handleCreateLabelAction,
                { style: labelPopoverStyle || undefined },
            ),
        },
        {
            key: 'read', icon: 'read', label: toolbarReadLabel,
            onClick: () => toolbarInTab ? handleActiveTabReadToggleAction() : handleReadToggleAction(),
        },
        !toolbarInTab && { key: 'event', icon: 'calendar', label: t('Add to Calendar'), onClick: handleMailToCalendar },
        !toolbarInTab && { key: 'task', icon: 'todo', label: t('New task'), onClick: handleMailToTask },
        !toolbarInTab && { key: 'block', icon: 'close', label: t('Block Sender'), onClick: () => setBlockSenderModal(actionableMails) },
    ].filter(Boolean).map((action) => ({ ...action, disabled: toolbarBlocked, title: toolbarBlocked ? selectionRequiredTitle : action.label }))

    let homeActions
    if (activeComposeTab) {
        homeActions = [
            { key: 'send', icon: 'sentbox', label: t('Send'), onClick: handleActiveComposeTabSend },
            { key: 'discard', icon: 'close', label: t('Discard'), onClick: handleActiveComposeTabDiscard },
            { key: 'window', icon: 'open-in-new-window', label: t('Open in Window'), onClick: handleActiveComposeTabWindow },
        ]
    } else if (inlineComposeSession && !toolbarInTab && toolbarBlocked) {
        // Inline compose in the reading pane: offer its actions rather than a
        // ribbon of disabled mail buttons.
        homeActions = [
            { key: 'send', icon: 'sentbox', label: t('Send'), onClick: () => { closeActionMenus(); void handleInlineComposeSend() } },
            { key: 'discard', icon: 'close', label: t('Discard'), onClick: () => { closeActionMenus(); handleInlineComposeDiscard() } },
            {
                key: 'window', icon: 'open-in-new-window', label: t('Open in Window'),
                onClick: () => { closeActionMenus(); void openComposeWindow(inlineComposeSession, inlineComposeSession.source) },
            },
        ]
    } else if (toolbarImported) {
        homeActions = [
            {
                key: 'edit', icon: 'new-mail', label: t('Edit'), disabled: !activeTabContent,
                onClick: () => openImportedMailInCompose(activeTabContent),
            },
            sourceAction,
            closeTabAction,
        ]
    } else if (linkedComposeTab) {
        homeActions = [newMailAction, closeTabAction]
    } else {
        homeActions = [
            newMailAction,
            ...messageActions,
            ...(!toolbarInTab ? [
                { key: 'open-tab', icon: 'open-in-new-tab', label: t('Open in Tab'), disabled: !canOpenActionMail, title: openActionTitle, onClick: handleOpenActionMailInTab },
                { key: 'open-window', icon: 'open-in-new-window', label: t('Open in Window'), disabled: !canOpenActionMail, title: openActionTitle, onClick: handleOpenActionMailInWindow },
            ] : [sourceAction, closeTabAction]),
        ]
    }

    const fileActions = [
        { key: 'import', icon: 'plus', label: t('Import'), disabled: importLoading, onClick: handleOpenImportPicker },
        !toolbarInTab && {
            key: 'download', icon: 'save', label: t('Download as'), disabled: fileActionsDisabled,
            wrapRef: downloadAsMenuRef, open: isDownloadAsMenuOpen,
            onClick: () => setIsDownloadAsMenuOpen(!isDownloadAsMenuOpen),
            close: () => setIsDownloadAsMenuOpen(false),
            popover: (
                <div className="db-submenu-popover" style={downloadAsPopoverStyle || undefined} onWheel={(event) => event.stopPropagation()}>
                    {[
                        { key: 'html', icon: 'save', label: t('HTML'), saving: t('Saving HTML...'), download: handleDownloadHtml },
                        { key: 'eml', icon: 'mail', label: t('EML'), saving: t('Saving EML...'), download: handleDownloadEml },
                        { key: 'pdf', icon: 'all-mails', label: t('PDF'), saving: t('Saving PDF...'), download: handleDownloadPdf },
                    ].map(({ key, icon, label, saving, download }) => (
                        <button key={key} type="button" className="db-submenu-popover__item" disabled={fileActionsDisabled} onClick={download}>
                            <Icon name={icon} /> {fileActionLoading === key ? saving : label}
                        </button>
                    ))}
                </div>
            ),
        },
        !toolbarInTab && { key: 'print', icon: 'print', label: t('Print / Save as PDF'), disabled: fileActionsDisabled, onClick: handlePrintMail },
        (!toolbarInTab || activeTabMail) && sourceAction,
    ].filter(Boolean)
    // Only one pane fits in a narrow window: the open message, or the list.
    const readerHasContent = Boolean(selectedMail || inlineComposeSession || importPreview || linkedComposeTab)
    const showListPane = isMailFullscreen || (isNarrow ? !readerHasContent : !mailsHidden)
    const viewActions = [
        { key: 'view-apps', icon: 'more-choice', label: t('App menu'), checked: Boolean(appMenuVisible), onClick: () => setAppMenuVisible((visible) => !visible) },
        {
            key: 'view-folders', icon: 'folder', label: t('Mailboxes'), checked: !foldersHidden || overlayPanel === 'folders',
            onClick: () => (foldersHidden && overlayPanel !== 'folders' ? showMailboxes() : hideMailboxes()),
        },
        {
            key: 'view-list', icon: 'mail', label: t('Mail list'), checked: showListPane,
            disabled: isNarrow || isMailFullscreen, onClick: toggleListPane,
        },
        { key: 'view-full', icon: 'mails-fullscreen', label: t('Mails fullscreen'), checked: Boolean(isMailFullscreen), onClick: toggleMailFullscreen },
        {
            key: 'view-focus', icon: 'columns-1', label: t('Focus reading'), checked: readerFocusActive,
            disabled: !readerFocusActive && !readerFocusEligible, onClick: toggleReaderFocus,
        },
    ]
    const helpActions = [
        { key: 'help', icon: 'settings', label: t('Help'), onClick: () => requestNewCompose({ to: 'support@guvercin.email' }) },
        { key: 'contact', icon: 'mail', label: t('Contact Us'), onClick: () => requestNewCompose({ to: 'hello@guvercin.email' }) },
        { key: 'feedback', icon: 'new-mail', label: t('Feedback'), onClick: () => requestNewCompose({ to: 'hello@guvercin.email' }) },
        { key: 'bug', icon: 'notification', label: t('Report Bug'), onClick: () => requestNewCompose({ to: 'support@guvercin.email' }) },
    ]
    const ribbonTabs = [
        { key: 'home', label: t('Home', { context: 'ribbon' }), actions: homeActions },
        { key: 'file', label: t('File'), actions: fileActions },
        { key: 'view', label: t('View'), actions: viewActions },
        { key: 'help', label: t('Help'), actions: helpActions },
    ]
    const selectRibbonTab = (section) => {
        closeActionMenus()
        setRibbonSelection({ tabId: activeTabId, section })
    }
    const handleRibbonKeyDown = (event, index) => {
        const tabs = event.currentTarget.querySelectorAll('[role="tab"]')
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
        let next
        switch (event.key) {
            case 'Home': next = 0; break
            case 'End': next = tabs.length - 1; break
            case 'ArrowLeft': next = index + (rtl ? 1 : -1); break
            case 'ArrowRight': next = index + (rtl ? -1 : 1); break
            default: return
        }
        event.preventDefault()
        event.stopPropagation()
        const target = (next + tabs.length) % tabs.length
        selectRibbonTab(ribbonTabs[target].key)
        tabs[target].focus()
    }
    const renderRibbonAction = (action, { measuring, overflow, closeOverflow }) => {
        const isNewMail = action.key === 'new'
        const showIcon = safeToolbarStyle !== 'text_small'
        const showText = overflow || isNewMail || !['icon_small', 'icon_large'].includes(safeToolbarStyle)
        return (
            <li key={action.key} className="db-submenu-menu-wrap" ref={measuring ? undefined : action.wrapRef}
                onKeyDown={!measuring && action.open ? (event) => {
                    if (event.key !== 'Escape') return
                    event.preventDefault()
                    event.stopPropagation()
                    action.close()
                    event.currentTarget.firstElementChild.focus()
                } : undefined}>
                <button
                    type="button"
                    className={`db-submenu-main-btn${isNewMail ? ' db-new-mail-btn' : ''}${action.open ? ' submenu-open' : ''}`}
                    disabled={action.disabled}
                    title={action.title || action.label}
                    aria-label={action.label}
                    aria-pressed={action.checked}
                    aria-expanded={action.open}
                    onClick={measuring ? undefined : (event) => {
                        if (overflow && !action.popover) closeOverflow(event)
                        void action.onClick(event)
                    }}
                >
                    {showIcon && <span className="db-submenu-main-btn__icon"><Icon name={action.icon} /></span>}
                    {showText && <span className="db-submenu-main-btn__text">{action.label}</span>}
                </button>
                {!measuring && action.open && action.popover}
            </li>
        )
    }
    const toolsBarNode = (
        <div className="db-tools-bar db-mail-ribbon" ref={ribbonRef}>
            <div className="db-main-menu" role="tablist" aria-label={t('Toolbar')} onKeyDown={(event) => {
                const index = ribbonTabs.findIndex(({ key }) => event.target.id === `${ribbonId}-${key}`)
                if (index !== -1) handleRibbonKeyDown(event, index)
            }}>
                {ribbonTabs.map(({ key, label }) => (
                    <button key={key} id={`${ribbonId}-${key}`} type="button" role="tab"
                        aria-selected={activeRibbonTab === key} aria-controls={`${ribbonId}-panel`}
                        tabIndex={activeRibbonTab === key ? 0 : -1} title={label}
                        onClick={() => selectRibbonTab(key)}>
                        {label}
                    </button>
                ))}
            </div>
            <div className={`db-submenu db-submenu--${safeToolbarStyle}`} id={`${ribbonId}-panel`} role="tabpanel"
                aria-labelledby={`${ribbonId}-${activeRibbonTab}`}>
                <SubmenuBar
                    key={JSON.stringify([activeTabId, activeRibbonTab])}
                    items={ribbonTabs.find(({ key }) => key === activeRibbonTab).actions}
                    renderItem={renderRibbonAction}
                />
            </div>
            <input ref={importFileInputRef} type="file" accept=".eml,.msg" hidden onChange={handleImportFilePicked} />
        </div>
    )
    const withComposeFormatDock = (composer) => (
        <div className="db-compose-shell">
            {composer}
            <div className="db-compose-format-dock">
                <ComposeFormatTools />
            </div>
        </div>
    )


    const rowAvatarSize = messageListDensity === 'compact' ? 24 : 32
    const renderRowAvatar = (mail, isChecked) => (
        <div className="db-mail-avatar-wrap">
            <Avatar email={mail.address} name={mail.name} accountId={accountId} size={rowAvatarSize} className="db-mail-avatar" />
            <button
                type="button"
                className={`db-mail-avatar-toggle ${selectMode ? 'visible' : ''} ${isChecked ? 'checked' : ''}`}
                onClick={(event) => handleMailSelectionToggle(event, mailKey(mail, selectedFolder))}
                aria-pressed={isChecked}
                aria-label={isChecked ? t('Unselect mail') : t('Select mail')}
                title={selectMode ? t('Select mail') : t('Enter selection mode')}
            >
                {/* An unchecked row is an empty ring; only a checked row shows the check. */}
                {isChecked && <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />}
            </button>
        </div>
    )
    const renderRowContent = (mail, row = {}) => {
        const labelsForRow = row.labels || (mail ? getMailLabels(mail) : [])
        const hiddenLabelCount = Math.max(0, labelsForRow.length - 2)
        const snippet = messageListDensity === 'compact' ? '' : mailPreviewSnippet(mail)
        return (
            <div className="db-mail-item-content">
                <div className="db-mail-item-head">
                    <span className="db-mail-sender">{row.sender || mail?.name || mail?.address || t('Unknown')}</span>
                    {row.count > 1 && (
                        <span className="db-thread-count" title={t('{{count}} messages', { count: row.count })}>{row.count}</span>
                    )}
                    {(row.attachments ?? mailHasAttachments(mail)) && (
                        <svg className="db-mail-clip" viewBox="0 0 16 16" role="img" aria-label={t('Has attachments')}>
                            <title>{t('Has attachments')}</title>
                            <path d="M13 7.2 7.9 12.3a3 3 0 0 1-4.3-4.2l5.5-5.5a2 2 0 0 1 2.9 2.8l-5.4 5.4a1 1 0 0 1-1.5-1.4l4.7-4.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                        </svg>
                    )}
                    <span className="db-mail-time">{row.time ?? getShortTime(mail?.date)}</span>
                </div>
                <div className="db-mail-item-line">
                    {mail?.flagged && (
                        <svg className="db-mail-star" viewBox="0 0 16 16" role="img" aria-label={t('Starred')}>
                            <title>{t('Starred')}</title>
                            <path d="m8 1.6 1.9 4 4.4.5-3.3 3 .9 4.3L8 11.2l-3.9 2.2.9-4.3-3.3-3 4.4-.5z" fill="currentColor" />
                        </svg>
                    )}
                    <span className="db-mail-subject">
                        {row.subject || mail?.subject || t('(No Subject)')}
                    </span>
                    {labelsForRow.length > 0 && (
                        <span className="db-mail-labels" title={labelsForRow.join(', ')}>
                            {labelsForRow.slice(0, 2).map((label) => (
                                <span key={label} className="db-mail-label-chip" style={{ '--label-color': getLabelTint(label) }}>
                                    <span className="db-label-color-dot" />
                                    <span className="db-mail-label-chip__text">{label}</span>
                                </span>
                            ))}
                            {hiddenLabelCount > 0 && <span className="db-mail-label-chip db-mail-label-chip--more">+{hiddenLabelCount}</span>}
                        </span>
                    )}
                </div>
                {/* Normal and Comfortable show one line of plain-text preview;
                    Compact stays a single scan line. */}
                {snippet && <div className="db-mail-snippet" dir="auto">{snippet}</div>}
            </div>
        )
    }
    // A conversation row acts on every message in it, like its checkbox does.
    const renderRowActions = (rowMails, menuMail) => {
        const keys = rowMails.map((mail) => mailKey(mail, selectedFolder))
        const markSeen = rowMails.some((mail) => mail.seen !== true)
        const actions = [
            { icon: 'archive', label: t('Archive'), run: () => moveMailsOptimistic(keys, resolveFolderDestination('Archive')) },
            { icon: 'recycle-bin', label: t('Delete'), run: () => deleteMailsOptimistic(keys) },
            {
                icon: markSeen ? 'read' : 'unreaed',
                label: t(markSeen ? 'Mark as read' : 'Mark as unread'),
                run: () => setMailsSeenState(keys, markSeen, rowMails.length === 1 ? (menuMail.uid_validity ?? 0) : undefined),
            },
        ]
        return (
            <div className="db-mail-hover-actions">
                {actions.map((action) => (
                    <button
                        key={action.icon}
                        type="button"
                        className="db-mail-hover-action-btn"
                        title={action.label}
                        aria-label={action.label}
                        onClick={(event) => {
                            event.stopPropagation()
                            // After a removal the next row slides under the pointer; the
                            // second click of a double-click must not act on it.
                            if (event.detail > 1) return
                            void action.run()
                        }}
                    >
                        <img alt="" src={`/img/icons/${action.icon}.svg`} className="svg-icon-inline" />
                    </button>
                ))}
                <button
                    type="button"
                    className="db-mail-hover-action-btn"
                    title={t('More actions')}
                    aria-label={t('More actions')}
                    onClick={(event) => openMailItemMenuFromButton(event, menuMail)}
                >
                    <img alt="" src="/img/icons/three-point.svg" className="svg-icon-inline" />
                </button>
            </div>
        )
    }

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
                    ) : activeComposeTab ? withComposeFormatDock(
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
                            <ReaderHeader
                                key={activeTabId}
                                accountId={accountId}
                                accountEmail={accountEmail}
                                subject={activeTabContent?.subject || activeTabMail?.subject || t('(No Subject)')}
                                mail={activeTabMail}
                                content={activeTabContent}
                                dateLabel={formatMailDateLong(activeTabContent?.date || activeTabMail?.date)}
                                shortDate={getShortTime(activeTabContent?.date || activeTabMail?.date)}
                                onReply={activeTabMail?.isImported ? null : () => { void handleActiveTabReplyAction() }}
                                onForward={activeTabMail?.isImported ? null : () => { void handleActiveTabForwardAction() }}
                                toggleSlotRef={setReaderToggleSlot}
                                actions={<>{renderReadLater(activeTabMail, { mailbox: activeTab.mailbox, minutes })}{readingOptions}</>}
                                menuGroups={[
                                    activeTabMail && createItemActions(activeTabMail, activeTabContent, activeTab.mailbox || activeTabMail.mailbox || 'INBOX'),
                                    [{ key: 'reading', node: <MailReadingControls settings={readingSettings} /> }],
                                    [{ key: 'close', icon: 'close', label: t('Close tab'), onSelect: () => closeTab({ stopPropagation: () => { } }, activeTabId) }],
                                ]}
                            >
                                <ReaderNotices
                                    resetKey={activeTabContent?.id}
                                    trust={<>
                                        <MailAuthBanner authStatus={activeTabContent?.auth_status} />
                                        {renderSenderTrust(activeTabMail, activeTabContent)}
                                    </>}
                                >
                                    <ListUnsubscribeBanner key={activeTabContent?.id} unsubscribe={activeTabContent?.list_unsubscribe} />
                                    {activeTabContent && <AuthEvidenceCard authStatus={activeTabContent.auth_status} />}
                                </ReaderNotices>
                            </ReaderHeader>
                            {!activeTabMail?.isImported && (
                                <PrivateNoteCard accountId={accountId} mailbox={activeTab.mailbox || activeTabMail?.mailbox}
                                    uid={activeTabMail?.id} uidValidity={activeTabMail?.uid_validity} keyringBlocked={keyringBlocked} />
                            )}
                            <InlineInvite accountId={accountId} mail={activeTabMail} content={activeTabContent} mailbox={activeTab.mailbox || activeTabMail?.mailbox || 'INBOX'} online={canUseRemoteMail} attendeeEmail={accountEmail} />
                            {renderHeadersPanelFor(activeTabMail, activeTabContent, activeTab?.mailbox || activeTabMail?.mailbox || selectedFolder || 'INBOX')}
                            {activeTabContent && (
                                <PgpMessageBanner
                                    key={JSON.stringify(['tab-pgp', accountId, activeTabId])}
                                    accountId={accountId}
                                    plainBody={activeTabContent.plain_body}
                                    htmlBody={activeTabContent.html_body}
                                />
                            )}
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
                                    mailbox={activeTab.mailbox}
                                    uid={activeTabContent.id ?? activeTabMail?.id}
                                    uidValidity={activeTabMail?.uid_validity}
                                    attachments={activeTabContent.attachments}
                                    dark={darkReader}
                                    typography={readingSettings.typography}
                                    toggleHost={readerToggleSlot}
                                    suppressPgpBanner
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
                                                <AttachmentTypeBadge filename={at.filename} />
                                                <div className="db-attachments__info">
                                                    <span className="db-attachments__name" title={at.filename} dir="auto">{at.filename}</span>
                                                    <span className="db-attachments__meta" title={at.content_type}>
                                                        {Number.isFinite(at.size) ? formatAttachmentSize(at.size, i18n.language) : at.content_type}
                                                    </span>
                                                </div>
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
                                                <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={attachmentUrl(accountId, activeTabContent.id, at.id, activeTab.mailbox, canUseRemoteMail, activeTab.mail?.uid_validity)} />
                                                <CalendarInvitation attachment={at} href={attachmentUrl(accountId, activeTabContent.id, at.id, activeTab.mailbox, canUseRemoteMail, activeTab.mail?.uid_validity)} accountId={accountId} email={accountEmail} />
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                    ) : null}
                </div>
    ) : null;

    // With the list hidden too there is no list header to reopen things from.
    const foldedTabsNode = !isNarrow && mailsHidden ? (
        <div className={`db-dock-tabs ${isMailboxesRight ? 'db-dock-tabs--right' : 'db-dock-tabs--left'}`}>
            {foldersHidden && (
                <CollapsedTab label={t('Mailboxes')} title={t('Show mailboxes')} onClick={showMailboxes} />
            )}
            <CollapsedTab label={t('Mails')} title={t('Show mails')} onClick={toggleListPane} />
        </div>
    ) : null

    const savedSearchesNode = (
        <SavedSearchesList
            accountId={accountId}
            currentQuery={listMode === 'search' && activeSearch?.criteria
                ? buildAdvancedSearchPayload(activeSearch.criteria)
                : null}
            onApply={onApplySavedSearch}
        />
    )

    const renderFolderPanel = (overlay) => (
        <div
            className={`db-folder-panel${overlay ? ' db-folder-panel--overlay' : ''}${isMailboxesRight ? ' db-folder-panel--right' : ''}`}
            style={{ width: folderWidth }}
        >
            <div className="db-panel-header">
                <span className="db-panel-title">{t('Mailboxes')}</span>
                <button
                    type="button"
                    className="db-panel-hide-btn"
                    disabled={!!folderActions?.blocked}
                    onClick={handleNewFolder}
                    title={t('New folder')}
                    aria-label={t('New folder')}
                >
                    <img alt="" src="/img/icons/plus.svg" className="svg-icon-inline" />
                </button>
                <button
                    type="button"
                    className="db-panel-hide-btn"
                    onClick={hideMailboxes}
                    title={t('Hide mailboxes')}
                    aria-label={t('Hide mailboxes')}
                >
                    <img alt="" src="/img/icons/dock-shown.svg" className="svg-icon-inline" />
                </button>
            </div>
            {hasFolderAccess || (!keyringBlocked && queue.length > 0) ? (
                <div className="db-folder-scroll-area">
                    <ul className="db-folder-list">
                        {favoriteNodes.length > 0 && renderFolderSection(t('Favorites'), favoriteNodes, 'db-favorites')}
                        {listMode === 'search' && (
                            <li className="db-folder-item selected">
                                <div className="db-folder-item-content">
                                    <span className="db-folder-chevron-placeholder" />
                                    <span className="db-folder-icon"><img alt="" src="/img/icons/search.svg" className="svg-icon-inline" /></span>
                                    <span className="db-folder-text">{t('Search results')}</span>
                                </div>
                            </li>
                        )}
                        {folderTree.length > 0 && (
                            <li className="db-folder-section">
                                <ul className="db-folder-children" aria-label={t('Folders')}>
                                    {folderTree.map((node) => renderFolderItem(node))}
                                </ul>
                            </li>
                        )}
                        {outboxSidebarNode}
                        {mailToolsSidebarNode}
                        {labelTree.length > 0 && renderFolderSection(t('Labels'), labelTree, folderTree.length ? 'db-folder-section--divided' : '')}
                    </ul>
                    {folderMenuNode}
                    {savedSearchesNode}
                    {renderMailboxDisplaySettings()}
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
    )
    const folderResizerNode = (
        <div
            className="db-resizer"
            onMouseDown={(event) => startPanelResize('folder', event)}
            title={t('Resize mailboxes')}
        />
    )
    const mailboxesBarNode = foldersHidden ? (
        // Too narrow to dock, or hidden by the user: a drawer over the list.
        overlayPanel === 'folders' && (
            <>
                <div className="db-panel-backdrop" onClick={() => setOverlayPanel(null)} />
                {renderFolderPanel(true)}
            </>
        )
    ) : (
        <>
            {isMailboxesRight && folderResizerNode}
            {renderFolderPanel(false)}
            {!isMailboxesRight && folderResizerNode}
        </>
    )

    const listTitle = listMode === 'search' ? t('Search results') : activeFolderTitle
    // While messages are checked, the list title says how many.
    const selectedCount = isBulkSelection ? actionableMails.length : 0
    // Counted over the same visible, actionable rows the bulk actions use.
    const selectedUnreadCount = selectedCount > 0
        ? actionableMails.reduce((count, mail) => count + Number(mail.seen !== true), 0)
        : 0
    const activeSmartViewName = activeSmartView && (isStarterView(activeSmartView.id)
        ? t(activeSmartView.name) : activeSmartView.name)
    const activeFilterLabel = MAIL_FILTER_OPTIONS.find((option) => option.key === activeFilter)?.label || 'All'
    // "Nothing matches": offer to undo what narrowed the list. After the quick
    // unread toggle that is the filter it replaced, not always "All".
    const emptyReset = emptyListReset({
        activeFilter,
        activeCategory,
        memory: unreadToggleMemory,
        context: { accountId, folder: selectedFolder, listMode },
    })
    const emptyResetLabel = emptyReset?.kind === 'filter'
        ? MAIL_FILTER_OPTIONS.find((option) => option.key === emptyReset.filter)?.label || 'All'
        : 'All'
    const applyEmptyReset = () => {
        if (emptyReset?.kind === 'category') selectSmartCategory('all')
        else if (emptyReset) chooseFilter(emptyReset.filter)
    }
    const maillistBarNode = (
        <React.Fragment>
                        {showListPane && (
                            <>
                                {isMaillistRight && !isMailFullscreen && !isNarrow && (
                                    <div
                                        className="db-resizer"
                                        onMouseDown={(event) => startPanelResize('list', event)}
                                        title={t('Resize mails')}
                                    />
                                )}
                                <div
                                    className={`db-center-panel${isMaillistRight ? ' db-center-panel--right' : ''}`}
                                    style={
                                        isMailFullscreen || isNarrow
                                            ? { flex: 1, width: 'auto', minWidth: 0 }
                                            : { width: Math.max(listWidth, minListWidth), '--db-list-min': `${minListWidth}px` }
                                    }
                                >
                                    {isManualRefreshing && (
                                        <div className="db-mail-refresh-indicator">
                                            <div className="db-spinner-small" />
                                            <span>{t('Loading...')}</span>
                                        </div>
                                    )}
                                    <div className="db-mail-toolbar" ref={mailToolbarRef}>
                                            {foldersHidden && (
                                                <button
                                                    type="button"
                                                    className="db-mail-toolbar-btn"
                                                    onClick={showMailboxes}
                                                    title={t('Show mailboxes')}
                                                    aria-label={t('Show mailboxes')}
                                                    aria-expanded={overlayPanel === 'folders'}
                                                >
                                                    <img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" />
                                                </button>
                                            )}
                                    {selectedCount > 0 ? (
                                        <h2
                                            className="db-list-title db-list-title--selection"
                                            title={`${t('{{count}} messages', { count: selectedCount })} · ${t('{{unread}} unread', { unread: selectedUnreadCount })}`}
                                            aria-live="polite"
                                        >
                                            <span className="db-list-selection-count">
                                                <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline" />
                                                {t('{{count}} messages', { count: selectedCount })}
                                            </span>
                                            <span className="db-list-selection-unread">
                                                {t('{{unread}} unread', { unread: selectedUnreadCount })}
                                            </span>
                                        </h2>
                                    ) : (
                                        <h2 className="db-list-title" title={listTitle}>{listTitle}</h2>
                                    )}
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
                                            aria-label={t('Filter')}
                                            aria-describedby={filterStatusId}
                                            onClick={() => {
                                                setIsSortMenuOpen(false)
                                                setIsFilterMenuOpen((prev) => !prev)
                                            }}
                                            aria-haspopup="menu"
                                            aria-expanded={isFilterMenuOpen}
                                        >
                                            <img alt="" src="/img/icons/search.svg" className="svg-icon-inline" />
                                        </button>
                                        <span id={filterStatusId} hidden>{t(activeFilterLabel)}</span>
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
                                                            chooseFilter(option.key)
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
                                                    <div className="db-toolbar-popover__divider" />
                                                    <label className="db-toolbar-popover__field">
                                                        <span>{t('Count')}</span>
                                                        <select value={perPageValue} onChange={(event) => {
                                                            setPerPage(Number(event.target.value))
                                                            setCurrentPage(1)
                                                        }}>
                                                            {[...new Set([10, 20, 50, 100, 150, 200, 250, perPageValue])].sort((a, b) => a - b).map((value) => (
                                                                <option key={value} value={value}>{value}</option>
                                                            ))}
                                                        </select>
                                                    </label>
                                            </div>
                                        )}
                                    </div>
                                        <button
                                            type="button"
                                            className="db-mail-toolbar-btn"
                                            onClick={handleManualRefresh}
                                            title={t('Refresh')}
                                            aria-label={t('Refresh')}
                                            disabled={isSyncing}
                                        >
                                            <img alt="" src="/img/icons/reload.svg" className={`svg-icon-inline${isSyncing ? ' spinning' : ''}`} />
                                        </button>
                                        {filteredMaxPage > 1 && (
                                            <div className="db-pagination-controls">
                                                <button
                                                    type="button"
                                                    className="db-pagination-btn"
                                                    aria-label={t('Previous page')}
                                                    title={t('Previous page')}
                                                    disabled={displayPage <= 1 || loadingMails}
                                                    onClick={() => setCurrentPage(displayPage - 1)}
                                                >
                                                    <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline db-pagination-btn__prev" />
                                                </button>
                                                <span className="db-page-num">{displayPage}/{filteredMaxPage}</span>
                                                <button
                                                    type="button"
                                                    className="db-pagination-btn"
                                                    aria-label={t('Next page')}
                                                    title={t('Next page')}
                                                    disabled={displayPage >= filteredMaxPage || loadingMails}
                                                    onClick={() => setCurrentPage(displayPage + 1)}
                                                >
                                                    <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                                                </button>
                                            </div>
                                        )}
                                        {isMailFullscreen && (
                                            <>
                                                <div className="db-layout-controls">
                                                    {[1, 2, 3, 4].map((cols) => (
                                                        <button
                                                            key={cols}
                                                            type="button"
                                                            className={`db-mail-toolbar-btn ${layoutCols === cols ? 'active' : ''}`}
                                                            onClick={() => setLayoutCols(cols)}
                                                            title={t(cols === 1 ? '1 Column' : `${cols} Columns`)}
                                                            aria-label={t(cols === 1 ? '1 Column' : `${cols} Columns`)}
                                                            aria-pressed={layoutCols === cols}
                                                        >
                                                            <img alt="" src={`/img/icons/columns-${cols}.svg`} className="svg-icon-inline" />
                                                        </button>
                                                    ))}
                                                </div>
                                                <button
                                                    type="button"
                                                    className="db-mail-toolbar-btn active"
                                                    onClick={toggleMailFullscreen}
                                                    title={t('Exit mails fullscreen')}
                                                    aria-label={t('Exit mails fullscreen')}
                                                >
                                                    <img alt="" src="/img/icons/mails-fullscreen.svg" className="svg-icon-inline" />
                                                </button>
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
                                {activeSmartView && (
                                    <div className="db-smart-view-bar">
                                        <span role="status">{t('Smart views')} · <bdi>{activeSmartViewName}</bdi></span>
                                        <button type="button" className="db-advanced-search-btn db-advanced-search-btn--secondary"
                                            aria-label={`${t('Clear')} · ${activeSmartViewName}`}
                                            onClick={() => setSmartViewFilter(null)}>{t('Clear')}</button>
                                    </div>
                                )}
                                {showSmartTabs && (
                                    <SmartInboxTabs mails={filteredMails} active={activeCategory} onSelect={selectSmartCategory} classify={categoryOf} />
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
                                    {
                                        none: null,
                                        'no-results': (
                                            <EmptyState
                                                icon={<img alt="" src="/img/icons/search.svg" style={{ width: '120px', height: 'auto' }} />}
                                                title={t('No results found.')}
                                                actionLabel={onClearSearch ? t('Clear search') : ''}
                                                onAction={onClearSearch || null}
                                            />
                                        ),
                                        // A new account's first sync must not look like an empty mailbox.
                                        downloading: (
                                            <div className="db-loading" role="status" aria-live="polite">
                                                <div className="db-spinner" />
                                                {Number.isFinite(mailDownload?.total) && Number.isFinite(mailDownload?.done)
                                                    ? t('Downloading your mail… {{done}} of {{total}}', { done: mailDownload.done, total: mailDownload.total })
                                                    : t('Downloading your mail…')}
                                            </div>
                                        ),
                                        empty: (
                                            <EmptyState
                                                icon={<img alt="" src="/img/icons/inbox.svg" style={{ width: '120px', height: 'auto' }} />}
                                                title={t('This folder is empty')}
                                            />
                                        ),
                                    }[mailListEmptyKind({
                                        listMode,
                                        searchFailed: Boolean(activeSearch?.failed),
                                        downloading: downloadingMail,
                                        syncing: isSyncing,
                                    })]
                                ) : visibleMails.length === 0 ? (
                                    <EmptyState
                                        icon={<img alt="" src="/img/icons/search.svg" style={{ width: '120px', height: 'auto' }} />}
                                        title={t('No mails match the current filter.')}
                                        actionLabel={emptyReset ? t(emptyResetLabel) : ''}
                                        onAction={emptyReset ? applyEmptyReset : null}
                                    />
                                ) : (
                                    <>
                                        <ul
                                            className="db-mail-list"
                                            data-cols={displayCols}
                                            data-density={messageListDensity}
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
                                                                onContextMenu={(event) => latestMail && openMailItemMenuFromContext(event, latestMail)}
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
                                                                        aria-expanded={isExpanded}
                                                                        title={isExpanded ? t('Collapse thread') : t('Expand thread')}
                                                                    >
                                                                        <img alt="" src="/img/icons/arrow-no-tail.svg" className="svg-icon-inline" />
                                                                    </button>
                                                                )}
                                                                <div className="db-mail-avatar-wrap">
                                                                    <Avatar
                                                                        email={latestMail?.address || ''}
                                                                        name={latestMail?.name || threadSender}
                                                                        accountId={accountId}
                                                                        size={rowAvatarSize}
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
                                                                        {allSelected && <img alt="" src="/img/icons/choice-choosen.svg" className="svg-icon-inline db-mail-avatar-toggle__icon" />}
                                                                        {anySelected && !allSelected && <span className="db-mail-avatar-toggle__partial" aria-hidden="true" />}
                                                                    </button>
                                                                </div>
                                                                {renderRowContent(latestMail, {
                                                                    sender: threadSender,
                                                                    time: threadTime,
                                                                    subject: threadSubject,
                                                                    count: mailsInThread.length,
                                                                    attachments: mailsInThread.some(mailHasAttachments),
                                                                })}
                                                                {latestMail && renderRowActions(mailsInThread, latestMail)}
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
                                                                        {renderRowAvatar(mail, isChecked)}
                                                                        {renderRowContent(mail, { labels: [] })}
                                                                        {renderRowActions([mail], mail)}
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
                                                            {renderRowAvatar(mail, isChecked)}
                                                            {renderRowContent(mail)}
                                                            {renderRowActions([mail], mail)}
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
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => handleMailItemMenuReply('reply')}>
                                                        <img alt="" src="/img/icons/reply.svg" className="svg-icon-inline" /> {t('Reply')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => handleMailItemMenuReply('reply_all')}>
                                                        <Icon name="reply-all" /> {t('Reply all')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuForward}>
                                                        <img alt="" src="/img/icons/forward.svg" className="svg-icon-inline" /> {t('Forward')}
                                                    </button>
                                                    <hr className="db-submenu-popover__divider" />
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuArchive}>
                                                        <img alt="" src="/img/icons/archive.svg" className="svg-icon-inline" /> {t('Archive')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuDelete}>
                                                        <img alt="" src="/img/icons/recycle-bin.svg" className="svg-icon-inline" /> {t('Delete')}
                                                    </button>
                                                    {folderKind(mailItemMenuMail.mailbox || selectedFolder || '', mailboxRoles) !== 'junk' && (
                                                        <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuSpam}>
                                                            <img alt="" src="/img/icons/spambox.svg" className="svg-icon-inline" /> {t('Move to Spam')}
                                                        </button>
                                                    )}
                                                    <hr className="db-submenu-popover__divider" />
                                                    {renderReadLater(mailItemMenuMail, { inMenu: true })}
                                                    <button type="button" className="db-submenu-popover__item" onClick={handleMailItemMenuReadToggle}>
                                                        <img alt="" src="/img/icons/read.svg" className="svg-icon-inline" /> {t(mailItemReadLabel)}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        void setMailStar(mailItemMenuMail, !mailItemMenuMail.flagged)
                                                        closeMailItemMenu()
                                                    }}>
                                                        <img alt="" src="/img/icons/star.svg" className="svg-icon-inline" /> {t(mailItemMenuMail.flagged ? 'Remove star' : 'Star message')}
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
                                                        <img alt="" src="/img/icons/clock.svg" className="svg-icon-inline" /> {t('Snooze message')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item db-mail-item-menu__submenu-trigger" onClick={toggleMailItemMoveMenu}>
                                                        <span><img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" /> {t('Move')}</span>
                                                        <span className="db-mail-item-menu__chevron">›</span>
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item db-mail-item-menu__submenu-trigger" onClick={toggleMailItemLabelMenu}>
                                                        <span><img alt="" src="/img/icons/label.svg" className="svg-icon-inline" /> {t('Labels')}</span>
                                                        <span className="db-mail-item-menu__chevron">›</span>
                                                    </button>
                                                    <hr className="db-submenu-popover__divider" />
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        closeMailItemMenu()
                                                        void openMailInTab(mailItemMenuMail)
                                                    }}>
                                                        <img alt="" src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" /> {t('Open in new tab')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        closeMailItemMenu()
                                                        void detachMailToWindowFromList({ stopPropagation: () => {} }, mailItemMenuMail)
                                                    }}>
                                                        <img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" /> {t('Open in new window')}
                                                    </button>
                                                    {mailItemMenuMail.address?.trim() && (
                                                        <button
                                                            type="button"
                                                            className="db-submenu-popover__item"
                                                            disabled={!backendReachable}
                                                            onClick={() => {
                                                                closeMailItemMenu()
                                                                searchSender(mailItemMenuMail.address)
                                                            }}
                                                        >
                                                            <img src="/img/icons/search.svg" alt="" className="svg-icon-inline" /> {t('Find emails from this sender')}
                                                        </button>
                                                    )}
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        setBlockSenderModal([mailItemMenuMail])
                                                        closeMailItemMenu()
                                                    }}>
                                                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" /> {t('Block Sender')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        trainSpamFilter(mailItemMenuMail, 'spam')
                                                        closeMailItemMenu()
                                                    }}>
                                                        <span className="db-action-menu__icon-gap" /> {t('Train filter: spam')}
                                                    </button>
                                                    <button type="button" className="db-submenu-popover__item" onClick={() => {
                                                        trainSpamFilter(mailItemMenuMail, 'clean')
                                                        closeMailItemMenu()
                                                    }}>
                                                        <span className="db-action-menu__icon-gap" /> {t('Train filter: not spam')}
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

                                {!isMaillistRight && !isMailFullscreen && !isNarrow && (
                                    <div
                                        className="db-resizer"
                                        onMouseDown={(event) => startPanelResize('list', event)}
                                        title={t('Resize mails')}
                                    />
                                )}
                            </>
                        )}
        </React.Fragment>
    )

    // Two variants of the same mark; CSS shows the one for the theme.
    const emptyLogoNode = (
        <div className="db-empty-icon">
            <img src="/img/logo/guvercin-notext-nobackground-light.svg" alt="" className="db-empty-logo-img db-empty-logo-img--light" />
            <img src="/img/logo/guvercin-notext-nobackground.svg" alt="" className="db-empty-logo-img db-empty-logo-img--dark" />
        </div>
    )
    const centerPlanePanelNode = (
        <React.Fragment>
                        {!isMailFullscreen && (
                            <div className="db-right-panel">
                                {keyringBlocked ? null : !hasMailSource ? (
                                    <div className="db-empty-state" style={{ paddingTop: 100 }}>
                                        {emptyLogoNode}
                                        <div className="db-empty-text">
                                            {connecting
                                                ? t('Connecting...')
                                                : canUseRemoteMail
                                                    ? t('No messages loaded yet.')
                                                    : t('Offline cache is not available yet.')}
                                        </div>
                                    </div>
                                ) : inlineComposeSession ? withComposeFormatDock(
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
                                    <ImportedMailPreview
                                        importPreview={importPreview}
                                        setImportPreview={setImportPreview}
                                        importError={importError}
                                        readingSettings={readingSettings}
                                        accountId={accountId}
                                        accountEmail={accountEmail}
                                        onExternalLink={onExternalLink}
                                        formatMailDateLong={formatMailDateLong}
                                        openImportedMailInTab={openImportedMailInTab}
                                        detachImportedMailToWindow={detachImportedMailToWindow}
                                        openImportedMailInCompose={openImportedMailInCompose}
                                        downloadAttachmentFromBase64={downloadAttachmentFromBase64}
                                    />
                                ) : !selectedMail ? (
                                    <div className="db-empty-state db-empty-state--reader">
                                        {emptyLogoNode}
                                        <div className="db-empty-text">{t('Select an email')}</div>
                                        <ul className="db-empty-hints">
                                            {[['C', t('New Mail')], ['/', t('Search')], ['?', t('Keyboard Shortcuts')]].map(([key, label]) => (
                                                <li key={key}><kbd>{key}</kbd> {label}</li>
                                            ))}
                                        </ul>
                                    </div>
                                ) : loadingContent ? (
                                    <div className="db-loading" style={{ paddingTop: 60 }}><div className="db-spinner" />{t('Loading content...')}</div>
                                ) : (
                                    <div className="db-mail-content" style={readingSettings.style}>
                                        <ReaderHeader
                                            key={mailKey(selectedMail, selectedFolder)}
                                            accountId={accountId}
                                            accountEmail={accountEmail}
                                            subject={(showThreadReader && selectedThread)
                                                ? (selectedThread.subject_display || t('(No Subject)'))
                                                : (mailContent?.subject || selectedMail.subject || t('(No Subject)'))}
                                            mail={selectedMail}
                                            content={mailContent}
                                            dateLabel={formatMailDateLong(mailContent?.date || selectedMail.date)}
                                            shortDate={getShortTime(mailContent?.date || selectedMail.date)}
                                            onBack={isNarrow ? closeReader : null}
                                            onReply={() => { void composeReplyDraft([selectedMail], 'reply') }}
                                            onForward={() => { void composeForwardDraft([selectedMail]) }}
                                            toggleSlotRef={setReaderToggleSlot}
                                            renderSenderDetails={renderSenderDetails}
                                            focusMode={{
                                                id: readerFocusButtonId,
                                                active: readerFocusActive,
                                                onToggle: toggleReaderFocus,
                                                buttonRef: readerFocusToggleRef,
                                                hint: readerFocusHint,
                                                // Nothing to read without the body; entering would
                                                // only hide the list.
                                                disabledReason: !readerFocusActive && !mailContent
                                                    ? (remoteMailAvailable ? t('Failed to load message content.') : t('Message not downloaded for offline use.'))
                                                    : '',
                                            }}
                                            actions={<>
                                                {renderReadLater(selectedMail, { minutes })}
                                                {readingOptions}
                                                <button
                                                    type="button"
                                                    className={`db-mail-action-btn ${conversationOpen ? 'is-active' : ''}`}
                                                    onClick={() => setConversationOpen((open) => !open)}
                                                    aria-pressed={conversationOpen}
                                                    aria-label={t('Conversation')}
                                                    title={t('Show the whole conversation across folders')}
                                                >
                                                    <img alt="" src="/img/icons/all-mails.svg" className="svg-icon-inline" />
                                                </button>
                                            </>}
                                            menuGroups={[
                                                [
                                                    { key: 'tab', icon: 'open-in-new-tab', label: t('Move to tab'), onSelect: () => openMailInTab(selectedMail, mailContent) },
                                                    { key: 'window', icon: 'open-in-new-window', label: t('Move to window'), onSelect: detachMailToWindow },
                                                ],
                                                createItemActions(selectedMail, mailContent, selectedMail?.mailbox || selectedFolder || 'INBOX'),
                                                [
                                                    { key: 'remind', icon: 'clock', label: t('Remind me in 3 days'), onSelect: () => { void handleRemindInThreeDays(selectedMail, mailContent) } },
                                                    folderKind(selectedMail?.mailbox || selectedFolder || '', mailboxRoles) === 'sent' && {
                                                        key: 'track',
                                                        icon: 'clock',
                                                        label: t('Track reply'),
                                                        title: t('Remind me if nobody replies'),
                                                        disabled: trackingReplyKey === mailKey(selectedMail, selectedFolder),
                                                        onSelect: () => { void handleTrackReply(selectedMail, mailContent) },
                                                    },
                                                ],
                                                [{ key: 'reading', node: <MailReadingControls settings={readingSettings} /> }],
                                                !isNarrow && [{ key: 'close', icon: 'close', label: t('Close'), onSelect: closeReader }],
                                            ]}
                                        >
                                            <ReaderNotices
                                                resetKey={mailContent?.id}
                                                trust={<>
                                                    <MailAuthBanner authStatus={mailContent?.auth_status} />
                                                    {renderSenderTrust(selectedMail, mailContent)}
                                                </>}
                                            >
                                                {renderScreenerBanner()}
                                                <FollowUpBanner
                                                    key={`${mailKey(selectedMail, selectedFolder)}:${reminderVersion}`}
                                                    accountId={accountId}
                                                    activeMail={reminderMail(selectedMail, mailContent)}
                                                    showQuickActions={false}
                                                />
                                                <ListUnsubscribeBanner key={mailContent?.id} unsubscribe={mailContent?.list_unsubscribe} />
                                                {mailContent && <AuthEvidenceCard authStatus={mailContent.auth_status} />}
                                            </ReaderNotices>
                                        </ReaderHeader>
                                            <PrivateNoteCard accountId={accountId} mailbox={selectedMail?.mailbox || selectedFolder || 'INBOX'}
                                                uid={selectedMail?.id} uidValidity={selectedMail?.uid_validity} keyringBlocked={keyringBlocked} />
                                            {localAi.enabled && mailContent && (
                                                <LocalAiPanel
                                                    key={JSON.stringify([accountId, selectedMessageKey, localAi.endpoint_url, localAi.provider, localAi.model])}
                                                    preferences={localAi}
                                                    mail={selectedMail}
                                                    content={mailContent}
                                                    onInsertReply={(text) => handleQuickReplyPopOut(selectedMail, { mode: 'reply', text })}
                                                    onCreateTask={(task) => createTask(accountId, suggestionToTask(mailForItem(selectedMail, mailContent), task, { t }))}
                                                    onCreateEvent={(event) => {
                                                        const prefill = suggestionToEvent(mailForItem(selectedMail, mailContent), event, { t })
                                                        delete prefill.calendarId
                                                        requestNewEvent(prefill)
                                                        return false
                                                    }}
                                                />
                                            )}
                                            {renderHeadersPanelFor(selectedMail, mailContent, selectedMail?.mailbox || selectedFolder || 'INBOX')}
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
	                                        {!showThreadReader && <InlineInvite accountId={accountId} mail={selectedMail} content={mailContent} mailbox={selectedMail?.mailbox || selectedFolder || 'INBOX'} online={canUseRemoteMail} attendeeEmail={accountEmail} />}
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
                                                                    <InlineInvite accountId={accountId} mail={m} content={content} mailbox={m.mailbox || selectedFolder || 'INBOX'} online={canUseRemoteMail} attendeeEmail={accountEmail} />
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
                                                                        <>
                                                                            <PgpMessageBanner
                                                                                key={JSON.stringify(['thread-pgp', accountId, id])}
                                                                                accountId={accountId}
                                                                                plainBody={content.plain_body}
                                                                                htmlBody={content.html_body}
                                                                            />
                                                                            <ReadingHtmlMail
                                                                                title={`mail-content-${id}`}
                                                                                html={content.html_body}
                                                                                onLinkClick={onExternalLink}
                                                                                accountId={accountId}
                                                                                mailbox={m.mailbox || selectedFolder || 'INBOX'}
                                                                                uid={content.id ?? m.id}
                                                                                uidValidity={m.uid_validity}
                                                                                attachments={content.attachments}
                                                                                dark={darkReader}
                                                                                typography={readingSettings.typography}
                                                                                suppressPgpBanner
                                                                            />
                                                                        </>
                                                                    ) : (
                                                                        <>
                                                                            <PgpMessageBanner
                                                                                key={JSON.stringify(['thread-pgp', accountId, id])}
                                                                                accountId={accountId}
                                                                                plainBody={content.plain_body}
                                                                                htmlBody={content.html_body}
                                                                            />
                                                                            <QuoteFold text={content.plain_body} />
                                                                        </>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    )
                                                })}
                                            </div>
                                        ) : (
                                            <>
                                                {mailContent && (
                                                    <PgpMessageBanner
                                                        key={JSON.stringify(['mail-pgp', accountId, selectedMessageKey])}
                                                        accountId={accountId}
                                                        plainBody={mailContent.plain_body}
                                                        htmlBody={mailContent.html_body}
                                                    />
                                                )}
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
                                                    <ReadingHtmlMail
                                                        key={JSON.stringify([accountId, selectedMessageKey])}
                                                        title="mail-content"
                                                        html={mailContent.html_body}
                                                        onLinkClick={onExternalLink}
                                                        accountId={accountId}
                                                        mailbox={selectedMail?.mailbox || selectedFolder || 'INBOX'}
                                                        uid={mailContent.id ?? selectedMail?.id}
                                                        uidValidity={selectedMail?.uid_validity}
                                                        attachments={mailContent.attachments}
                                                        dark={darkReader}
                                                        typography={readingSettings.typography}
                                                        foldQuotes
                                                        toggleHost={readerToggleSlot}
                                                        suppressPgpBanner
                                                    />
                                                ) : (
                                                    <QuoteFold text={mailContent.plain_body} />
                                                )}
                                                {mailContent?.attachments?.length > 0 && (
                                                    <div className="db-attachments">
                                                        <button
                                                            type="button"
                                                            className="db-attachments__header"
                                                            aria-expanded={attachmentsExpanded}
                                                            onClick={() => setAttachmentsExpanded((expanded) => !expanded)}
                                                        >
                                                            <img alt="" src={attachmentsExpanded ? '/img/icons/dock-shown.svg' : '/img/icons/dock-hidden.svg'} className="svg-icon-inline" />
                                                            {t('Attachments (')}{mailContent.attachments.length})
                                                        </button>
                                                        {attachmentsExpanded && (
                                                            <ul className="db-attachments__list">
                                                                {mailContent.attachments.map((at) => (
                                                                    <li key={at.id} className="db-attachments__item">
                                                                        <AttachmentTypeBadge filename={at.filename} />
                                                                        <div className="db-attachments__info">
                                                                            <span className="db-attachments__name" title={at.filename} dir="auto">{at.filename}</span>
                                                                            <span className="db-attachments__meta" title={at.content_type}>
                                                                                {Number.isFinite(at.size) ? formatAttachmentSize(at.size, i18n.language) : at.content_type}
                                                                            </span>
                                                                        </div>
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
                                                                        <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={attachmentUrl(accountId, mailContent.id, at.id, selectedMail?.mailbox || selectedFolder || 'INBOX', canUseRemoteMail, selectedMail?.uid_validity)} />
                                                                        <CalendarInvitation attachment={at} href={attachmentUrl(accountId, mailContent.id, at.id, selectedMail?.mailbox || selectedFolder || 'INBOX', canUseRemoteMail, selectedMail?.uid_validity)} accountId={accountId} email={accountEmail} />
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
                                                <div className="db-reader-reply-actions" key={`quick-reply-${mailKey(selectedMail, selectedFolder)}`}>
                                                    <ComposeInline
                                                        replyRecipients={quickRecipients.reply}
                                                        replyAllRecipients={quickRecipients.replyAll}
                                                        canReplyAll={quickRecipients.canReplyAll}
                                                        onSend={(request) => handleQuickReplySend(selectedMail, request)}
                                                        onPopOut={(request) => { void handleQuickReplyPopOut(selectedMail, request) }}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="guv-quick-reply__start"
                                                        onClick={() => { void composeForwardDraft([selectedMail]) }}
                                                    >
                                                        <img alt="" src="/img/icons/forward.svg" className="svg-icon-inline" />
                                                        {t('Forward')}
                                                    </button>
                                                </div>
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
            {linkedComposeTab ? (
                <div className="db-linked-compose">{centerPlanePanelNode}{centerPlaneTabNode}</div>
            ) : activeTabId ? centerPlaneTabNode : centerPlanePanelNode}
        </React.Fragment>
    );

    return (
        <ComposeEditorProvider>
        <React.Fragment>
            {printMessages && <MailPrintPreviewModal messages={printMessages} onClose={() => setPrintMessages(null)} />}
            {forensics && <HeaderForensicsModal {...forensics} onClose={() => setForensics(null)} />}
            <LayoutFrame region={mainBarRegion} bar={injectedMainBar}>
                <LayoutFrame region={appsBarRegion} bar={injectedAppsBar} hidden={readerFocusActive}>
                    <MailDynamicLayout
                        className={readerFocusActive ? 'db-reader-focus' : ''}
                        hiddenBars={readerFocusActive ? READER_FOCUS_HIDDEN_BARS : undefined}
                        layoutData={innerLayoutData}
                        containerRef={containerRef}
                        mailboxesBar={activeTabId ? null : (isMailboxesRight ? <>{mailboxesBarNode}{foldedTabsNode}</> : <>{foldedTabsNode}{mailboxesBarNode}</>)}
                        maillistBar={activeTabId ? null : maillistBarNode}
                        tabsBar={tabs.length > 0 ? tabsBarNode : null}
                        toolsBar={toolsBarNode}
                        centerPlane={finalCenterPlane}
                        hideCenterPlane={!activeTabId && (isMailFullscreen || (isNarrow && !readerHasContent))}
                    />
                </LayoutFrame>
            </LayoutFrame>
            {accountId && readingListAccount === accountId && (
                <ReadingQueueModal key={accountId} accountId={accountId} entries={queue}
                    onClose={() => setReadingListAccount(null)}
                    onRemove={(item) => saveReadingEntry(item, false)}
                    onOpen={(target) => {
                        setReadingListAccount(null)
                        setOverlayPanel(null)
                        onOpenMessageAt?.(target)
                    }} />
            )}
            <ScreenerQueueModal open={screenerOpen} accountId={accountId} queue={screenerQueue}
                onClose={() => setScreenerAccount(null)}
                onDecision={handleScreenerDecision} />
            <SmartViewsModal open={openTool === 'views'} accountId={accountId} mails={locatedMails}
                onClose={closeTool}
                onApplyView={(view) => {
                    closeTool()
                    chooseFilter('all')
                    selectSmartCategory('all')
                    setSmartViewFilter({ context: smartViewContext, view })
                }}
                onViewsChange={(views) => setSmartViewFilter((current) => {
                    const view = current && views.find((item) => item.id === current.view.id)
                    return view ? { ...current, view } : null
                })} />
            <InboxHealthModal open={openTool === 'health'} mails={inboxMails}
                onClose={closeTool}
                onFilterSender={backendReachable && onSearchBySender ? (address) => {
                    closeTool()
                    searchSender(address)
                } : undefined} />
            <AliasManagerModal open={openTool === 'aliases'} accountId={accountId} accountEmail={accountEmail} onClose={closeTool} />
            <RssReaderModal open={openTool === 'feeds'} accountId={accountId} onClose={closeTool} />
            <ArchiveProofModal open={!!archiveProof} message={archiveProof} onClose={() => setArchiveProof(null)} />
            <ReceiptRadarModal open={receiptRadarOpen} accountId={accountId} mails={locatedMails}
                onClose={() => setReceiptRadarAccount(null)}
                onOpenMessage={(mail) => {
                    setReceiptRadarAccount(null)
                    setOverlayPanel(null)
                    void openMailOrDraft(mail)
                }}
                onCreateTask={(card) => createTask(accountId, card)} />
            {snoozeDraft && snoozeDraft.accountId === accountId && (
                <SnoozeDialog snoozeDialog={snoozeDialog} snoozeDraft={snoozeDraft} setSnoozeDraft={setSnoozeDraft} saveSnooze={saveSnooze} />
            )}
            {composeExitPrompt && (
                <ComposeExitDialog handleComposeExitAction={handleComposeExitAction} composeActionBusy={composeActionBusy} />
            )}
            {blockSenderModal && (
                <BlockSenderDialog
                    blockSenderModal={blockSenderModal}
                    setBlockSenderModal={setBlockSenderModal}
                    blockSenderApplyExisting={blockSenderApplyExisting}
                    setBlockSenderApplyExisting={setBlockSenderApplyExisting}
                    blockSenderSelectedFolder={blockSenderSelectedFolder}
                    setBlockSenderSelectedFolder={setBlockSenderSelectedFolder}
                    folders={folders}
                    handleBlockSenderAction={handleBlockSenderAction}
                />
            )}
        </React.Fragment>
        </ComposeEditorProvider>
    )
}
