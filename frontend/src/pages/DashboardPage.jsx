// Renders nothing in the desktop build; the browser demo's "Demo" pill otherwise.
import DemoBadge from 'guvercin:demo-badge'
import { Suspense, lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { useOfflineSync } from '../context/OfflineSyncContext.jsx'
import { currentPlatform, dismissNotificationForMail, notifyMailSync, subscribeNotificationOpen } from '../utils/notifications.js'
import { getGeneralSettings } from '../utils/generalSettings.js'
import { formatIsoLocalDate } from '../utils/calendarApi.js'
import { getMailMuteUntil, getNotificationSettings, isWithinQuietHours, setMailMuteUntil } from '../utils/notificationSettings.js'
import { buildDraftSavePayload, closeLinkedDraftEditors, normalizeComposeDraft, rememberDraftMessageContext } from '../utils/compose.js'
import { getUIPreferences } from '../utils/uiPreferences.js'
import { copyTextToClipboard, getLinkClickBehavior, getUrlDomain, openExternalUrl, setDomainLinkBehavior, setLinkClickBehavior } from '../utils/externalLinks.js'
import { dedupeMailboxes, mailKey, mailQuery, mailboxIdentity, queueMailActions, sameMail } from '../utils/mailIdentity.js'
import { refreshAfterMailMutation } from '../utils/mailMutationRefresh.js'
import { markAuthenticationComplete, saveWindowPreferences, shouldUseFullscreen } from '../utils/windowPreferences.js'
import { SHORTCUT_DEFINITIONS, comboFromEvent, formatCombo, getActiveComboMap, isMac, matchShortcut } from '../utils/keyboardShortcuts.js'
import { createShortcutMatcher, isEditingEvent } from '../utils/shortcuts.js'
import { subscribeNavigate } from '../utils/crossLinks.js'
import { apiFetch } from '../utils/api'
import CommandPaletteV2 from '../components/CommandPaletteV2.jsx'
import AttachmentHubDrawer from '../components/AttachmentHubDrawer.jsx'
import AttachmentPreviewModal from '../components/AttachmentPreviewModal.jsx'
import ScheduledSendDrawer from '../components/ScheduledSendDrawer.jsx'
import ShortcutChordHud from '../components/ShortcutChordHud.jsx'
import ColdVaultModal from '../components/ColdVaultModal.jsx'
import { buildAttachmentIndex } from '../utils/attachmentHub.js'
import { downloadAttachment, listAttachments } from '../utils/attachmentsApi.js'
import { DEFAULT_CHORDS } from '../utils/chordShortcuts.js'
import { setStoredThemePreference } from '../theme/themeManager.js'
import { normalizeMailboxResponse } from '../utils/mailboxes'
import { requestNewCompose } from '../utils/mailtoInbox.js'
import { bulkSendConfirmMessage, queueComposeSend } from '../utils/composeSend.js'
import { invoke } from '@tauri-apps/api/core'
import Avatar from '../components/Avatar.jsx'
import UnifiedInbox from '../components/UnifiedInbox.jsx'
import ExternalLinkPrompt from '../components/ExternalLinkPrompt.jsx'
import UpdateBanner from '../components/UpdateBanner.jsx'
import { LayoutFrame, buildAdvancedSearchPayload, createDefaultAdvancedSearchDraft, fetchMessageContent, folderDisplayName, folderInfo, isMailboxSectionRoot, normalizeToolbarStyle, systemHour12Preference, useSnoozedMail } from './dashboard/dashboardShared.jsx'
import { MailSection } from './dashboard/MailSection.jsx'
import './DashboardPage.css'
import { uiLocale } from '../utils/uiLocale.js'
import { confirmDialog, promptDialog } from '../utils/dialog.js'
import { notify } from '../utils/notify.js'
import { intersectVisibleSelection, partitionDeleteKeys } from '../utils/mailSafety.js'
import OutboxPanel from '../components/OutboxPanel.jsx'
import AttachmentsHub from '../components/AttachmentsHub.jsx'
import WaitingForPanel from '../components/WaitingForPanel.jsx'
import SubscriptionsModal from '../components/SubscriptionsModal.jsx'
import MailImportModal from '../components/MailImportModal.jsx'
import { createFocusTrap } from '../utils/focusTrap.js'
import { groupWaiting, listWaiting } from '../utils/waitingApi.js'
import ShortcutHelpModal from '../components/ShortcutHelpModal.jsx'
import WorkspaceSwitcherModal from '../components/WorkspaceSwitcherModal.jsx'
import WorkflowTourModal from '../components/WorkflowTourModal.jsx'
import { clearAccountPrivateNotes } from '../utils/privateNotes.js'
import { listOutboxItems, summarizeOutboxCounts } from '../utils/outboxApi.js'
import { createFolder, deleteFolder, emptyFolder, renameFolder } from '../utils/foldersApi.js'
import { createReminderScheduler } from '../utils/reminderScheduler.js'
import { OPEN_MAIL_DEEPLINK, mailDeepLink } from '../utils/multiAccountNotifications.js'
import { clearAccountSession, hydrateAccountSession } from '../utils/accountStorage.js'

// Hand focus back to the control that opened a dialog. That control may be gone
// (the sidebar hides an empty Outbox) or hidden (the sync popover only shows
// while it has focus), so fall back to its owner or to the folder list.
function AccountAttachmentHub({ accountId, onClose, onOpenMessage }) {
    const { t } = useTranslation()
    const [attachments, setAttachments] = useState([])
    const [preview, setPreview] = useState(null)
    const container = useRef(null)

    useLayoutEffect(() => createFocusTrap(container.current), [])
    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        async function load() {
            let offset = 0
            const rows = []
            do {
                const page = await listAttachments(accountId, { offset, limit: 100, signal })
                if (signal.aborted) return
                for (const file of page.attachments) {
                    const [item] = buildAttachmentIndex([{ ...file, messageId: rows.length, attachments: [file] }])
                    if (item) rows.push({ ...item, file: { ...file, account_id: accountId } })
                }
                if (!(page.next_offset > offset)) break
                offset = page.next_offset
            } while (!signal.aborted)
            setAttachments(rows)
        }
        load().catch(() => {
            if (!signal.aborted) notify.error(t('Could not load attachments'))
        })
        return () => controller.abort()
    }, [accountId, t])

    return (
        <div ref={container}>
            <AttachmentHubDrawer open attachments={attachments} onClose={preview ? undefined : onClose}
                onPreview={({ file }) => setPreview(file)}
                onOpenMessage={({ file }) => onOpenMessage(file)}
                onDownload={async ({ file }) => {
                    try {
                        await downloadAttachment(file)
                    } catch (error) {
                        notify.error(error.message)
                    }
                }} />
            {preview && <AttachmentPreviewModal attachment={preview} onClose={() => setPreview(null)} onOpenMessage={onOpenMessage} />}
        </div>
    )
}

function restoreDialogFocus(previousFocus) {
    const candidates = [
        previousFocus?.isConnected ? previousFocus : null,
        previousFocus?.closest?.('.db-sync-indicator')?.querySelector('.db-sync-indicator__btn'),
        document.querySelector('.db-folder-item-content'),
    ]
    for (const element of candidates) {
        element?.focus?.({ preventScroll: true })
        if (element && document.activeElement === element) return
    }
}

// The non-mail sections and the settings overlay are each mounted only when the
// user opens them, so they are split out of the dashboard bundle.
const ContactsSection = lazy(() => import('../components/ContactsSection.jsx'))
const CalendarSection = lazy(() => import('../components/CalendarSection.jsx'))
const TodoSection = lazy(() => import('../components/TodoSection.jsx'))
const SettingsPage = lazy(() => import('./SettingsPage.jsx'))

export function MailMuteControl({ accountId }) {
    const { t, i18n } = useTranslation()
    const [until, setUntil] = useState(() => getMailMuteUntil(accountId))
    const refresh = useCallback(() => setUntil(getMailMuteUntil(accountId)), [accountId])

    useEffect(() => {
        window.addEventListener('storage', refresh)
        window.addEventListener('focus', refresh)
        const timer = until ? window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(0, until - Date.now()))) : null
        return () => {
            window.clearTimeout(timer)
            window.removeEventListener('storage', refresh)
            window.removeEventListener('focus', refresh)
        }
    }, [refresh, until])

    const toggle = () => {
        const next = getMailMuteUntil(accountId) ? 0 : Date.now() + 3_600_000
        if (!setMailMuteUntil(accountId, next)) notify.error(t('Failed to save.'))
        refresh()
    }

    return (
        <div style={{ padding: '8px 4px', fontSize: 13, color: 'var(--c-text-1)' }}>
            <div role="status">
                {until > 0 && t('New mail muted until {{time}}', {
                    time: new Date(until).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }),
                })}
            </div>
            <button type="button" role="menuitem" className="db-advanced-search-btn db-advanced-search-btn--secondary"
                style={{ width: '100%', whiteSpace: 'normal' }} onClick={toggle}>
                {until ? t('End temporary mute') : t('Mute new mail for this account for 1 hour')}
            </button>
        </div>
    )
}

export function SearchDatePresets({ setAdvancedSearchDraft }) {
    const { t } = useTranslation()
    const apply = (days) => {
        let dateStart = ''
        let dateEnd = ''
        if (days) {
            const end = new Date()
            const start = new Date(end)
            start.setDate(start.getDate() - (days - 1))
            dateStart = formatIsoLocalDate(start)
            dateEnd = formatIsoLocalDate(end)
        }
        setAdvancedSearchDraft((prev) => ({ ...prev, dateStart, dateEnd }))
    }
    return (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, flexBasis: '100%' }}>
            {[[7, t('Last 7 days')], [30, t('Last 30 days')], [0, t('Clear dates')]].map(([days, label]) => (
                <button key={days} type="button" className="db-advanced-search-btn db-advanced-search-btn--secondary"
                    onClick={() => apply(days)}>{label}</button>
            ))}
        </div>
    )
}

const DashboardPage = () => {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const location = useLocation()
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
        subscribeNewMail,
        reportMailboxCounts,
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
    const [commandTool, setCommandTool] = useState(null)
    const closeCommandTool = useCallback(() => setCommandTool(null), [])
    const [chordPrefix, setChordPrefix] = useState(null)
    const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
    const mailRefreshRef = useRef(null)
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
    const { activeSnoozes, saveSnoozes } = useSnoozedMail(accountId, t)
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
    const [outboxCounts, setOutboxCounts] = useState(null)
    const outboxDialogRef = useRef(null)
    const [importMailOpen, setImportMailOpen] = useState(false)
    const [attachmentsOpen, setAttachmentsOpen] = useState(false)
    const attachmentsDialogRef = useRef(null)
    const [waitingOpen, setWaitingOpen] = useState(false)
    const [subscriptionsOpen, setSubscriptionsOpen] = useState(false)
    const subscriptionsReturnFocusRef = useRef(null)
    const commandPaletteReturnFocusRef = useRef(null)
    const [waitingCounts, setWaitingCounts] = useState(null)
    const [waitingRefreshKey, setWaitingRefreshKey] = useState(0)
    // Header slot in the Waiting for reply dialog; the panel portals Refresh into it.
    const [waitingActionsTarget, setWaitingActionsTarget] = useState(null)
    const [followUpRequest, setFollowUpRequest] = useState(null)
    const waitingDialogRef = useRef(null)
    const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false)
    const [workflowTourOpen, setWorkflowTourOpen] = useState(false)
    const [workspacesOpen, setWorkspacesOpen] = useState(false)
    const [workspaceAccounts, setWorkspaceAccounts] = useState([])
    // Counts workspace changes, so that the unified inbox applies them at once.
    const [workspaceRevision, setWorkspaceRevision] = useState(0)
    useEffect(() => {
        if (!workspacesOpen) return undefined
        const controller = new AbortController()
        apiFetch('/api/auth/accounts', { cache: 'no-store', signal: controller.signal })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
            .then((data) => { if (!controller.signal.aborted) setWorkspaceAccounts(Array.isArray(data?.accounts) ? data.accounts : []) })
            .catch((error) => { if (!controller.signal.aborted) console.error('Failed to load accounts for workspaces:', error) })
        return () => controller.abort()
    }, [workspacesOpen])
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
    const advancedSearchFieldId = useId()
    const advancedField = (name) => `${advancedSearchFieldId}-${name}`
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
    // Notification center: recent new-mail arrivals of every account. Only the
    // active account's are shown.
    const [allNotifications, setNotifications] = useState([])
    const notifications = allNotifications.filter((entry) => entry.accountId === String(accountId ?? ''))
    const [notifOpen, setNotifOpen] = useState(false)
    const [settingsPageOpen, setSettingsPageOpen] = useState(false)
    const { threadViewEnabled, messageListDensity, markAsReadDelaySeconds } = getUIPreferences(accountId)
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
    const accountRequestRef = useRef(null)
    useEffect(() => () => accountRequestRef.current?.abort(), [])
    const selectedFolderRef = useRef(selectedFolder)
    const listModeRef = useRef(listMode)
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

    useLayoutEffect(() => {
        accountIdRef.current = accountId
    }, [accountId])

    useEffect(() => {
        selectedFolderRef.current = selectedFolder
    }, [selectedFolder])

    useEffect(() => {
        listModeRef.current = listMode
    }, [listMode])

    useEffect(() => {
        mailsRef.current = mails
    }, [mails])

    const accountButtonRef = useRef(null)
    const accountMenuRef = useRef(null)
    const accountWrapperRef = useRef(null)
    const notifWrapperRef = useRef(null)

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
    // Queue flushes started by queueAction that have not settled yet. A move
    // or delete only reaches its destination folder's cache once they do.
    const pendingFlushesRef = useRef(new Set())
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
        markAuthenticationComplete()

        let timeoutId = null
        let cleanup = null
        let disposed = false

        const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

        if (isTauri()) {
            (async () => {
                try {
                    const { getCurrentWindow } = await import('@tauri-apps/api/window')
                    if (disposed) return
                    const win = getCurrentWindow()

                    if (firstLaunch) {
                        try { await win.maximize() } catch { /* ignore */ }
                    }

                    if (disposed) return
                    const saveWindowState = () => {
                        if (timeoutId) clearTimeout(timeoutId)
                        timeoutId = setTimeout(async () => {
                            try {
                                const size = await win.outerSize()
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

    useLayoutEffect(() => {
        if (!notifOpen) return
        const menu = notifWrapperRef.current?.querySelector('.db-notif-popover')
        if (!menu) return
        const fitMenu = () => {
            menu.style.translate = 'none'
            const { left, right } = menu.getBoundingClientRect()
            const shift = left < 8 ? 8 - left : Math.min(0, window.innerWidth - 8 - right)
            menu.style.translate = `${shift}px`
        }
        fitMenu()
        window.addEventListener('resize', fitMenu)
        return () => window.removeEventListener('resize', fitMenu)
    }, [notifOpen])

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
            if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) setAccountMenuOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [accountMenuOpen])

    /* ─── Global (navigation/search/app) keyboard shortcuts ────────── */
    // Mail- and compose-scoped shortcuts are dispatched inside MailSection; the
    // navigation, search and app-level ones live here where their state exists.
    // Reuse MailSection's account-scoped tools after its sidebar has mounted.
    const openMailTool = (name) => {
        setActiveSection('mail')
        setCommandTool(name)
    }
    useEffect(() => {
        if (!['smart-views', 'health', 'reading'].includes(commandTool)) return
        document.querySelector(`.db-folder-item--${commandTool} [role="button"]`)?.click()
        closeCommandTool()
    }, [commandTool, closeCommandTool])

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
        cold_vault: () => setCommandTool('vault'),
        inbox_health: () => openMailTool('health'),
        reading_list: () => openMailTool('reading'),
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
        const onKeyDown = (event) => {
            const primary = isMac ? event.metaKey : event.ctrlKey
            if (!primary || (isMac ? event.ctrlKey : event.metaKey) || event.isComposing || event.keyCode === 229
                || event.repeat || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return
            if (event.defaultPrevented || commandTool || settingsPageOpen || isAdvancedSearchOpen || externalLinkPromptUrl) return
            // A modal dialog would cover the palette.
            if (document.querySelector('dialog[open], [aria-modal="true"]:not(.cp-v2):not(dialog)') || matchShortcut(event, globalShortcutComboMap)) return
            event.preventDefault()
            if (!commandPaletteOpen) commandPaletteReturnFocusRef.current = document.activeElement
            setCommandPaletteOpen((open) => !open)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [commandTool, commandPaletteOpen, settingsPageOpen, isAdvancedSearchOpen, externalLinkPromptUrl, globalShortcutComboMap])

    // '?' opens the keyboard shortcut reference and '/' goes to the mail search
    // (both ignored while typing).
    useEffect(() => {
        const onKeyDown = (event) => {
            const isSearchKey = event.key === '/' && activeSection === 'mail' && !shortcutHelpOpen
            if ((event.key !== '?' && !isSearchKey) || event.defaultPrevented || event.isComposing || event.repeat
                || event.ctrlKey || event.metaKey || event.altKey) return
            if (commandTool || commandPaletteOpen || settingsPageOpen || isAdvancedSearchOpen || externalLinkPromptUrl) return
            const path = event.composedPath?.() || [event.target]
            if (path.some((node) => node?.isContentEditable || node?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))) return
            if (document.querySelector('dialog[open], [aria-modal="true"]:not(.cp-v2):not(dialog)') || matchShortcut(event, globalShortcutComboMap)) return
            event.preventDefault()
            if (isSearchKey) globalShortcutActionsRef.current.search()
            else setShortcutHelpOpen((open) => !open)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [activeSection, commandTool, shortcutHelpOpen, commandPaletteOpen, settingsPageOpen, isAdvancedSearchOpen, externalLinkPromptUrl, globalShortcutComboMap])

    const shortcutsBlocked = !!(commandTool || commandPaletteOpen || settingsPageOpen || isAdvancedSearchOpen
        || externalLinkPromptUrl || shortcutHelpOpen || outboxOpen || attachmentsOpen || waitingOpen
        || subscriptionsOpen || workspacesOpen || workflowTourOpen)
    const navigationChords = useMemo(() => {
        const configured = Object.entries(globalShortcutComboMap)
            .filter(([keys]) => keys.startsWith('G '))
            .map(([keys, action]) => ({
                keys, action, label: SHORTCUT_DEFINITIONS.find((entry) => entry.id === action)?.label ?? action,
            }))
        // Respect disabled character shortcuts, remaps and MailSection's G T (Trash).
        if (!configured.length || globalShortcutComboMap.G) return []
        const destinations = {
            calendar: 'go_calendar', contacts: 'go_contacts', tasks: 'go_todo', settings: 'open_settings',
            ...(accountId && { cold_vault: 'cold_vault', inbox_health: 'inbox_health', reading_list: 'reading_list' }),
        }
        const extra = DEFAULT_CHORDS.filter(({ keys, action }) => destinations[action] && !globalShortcutComboMap[keys.toUpperCase()])
            .map((chord) => ({ ...chord, action: destinations[chord.action], supplemental: true }))
        return [...configured, ...extra]
    }, [accountId, globalShortcutComboMap])

    useEffect(() => {
        const matcher = createShortcutMatcher()
        let timer
        let armed = false
        const clearPrefix = () => {
            clearTimeout(timer)
            armed = false
            setChordPrefix(null)
        }
        const reset = () => {
            matcher.reset()
            clearPrefix()
        }
        const blocked = (event) => shortcutsBlocked || event.defaultPrevented || event.isComposing
            || document.querySelector('dialog[open], [aria-modal="true"]:not(dialog)')
        // Consume only missing sequences before MailSection can run a bare C or K.
        const capture = (event) => {
            if (!armed || event.repeat || blocked(event) || isEditingEvent(event)) return
            const keys = 'G ' + comboFromEvent(event)
            const match = navigationChords.find((entry) => entry.supplemental && entry.keys.toUpperCase() === keys)
            if (!match) return
            event.preventDefault()
            reset()
            globalShortcutActionsRef.current[match.action]()
        }
        const onKeyDown = (event) => {
            if (blocked(event)) return reset()
            const actionId = matcher.match(event, globalShortcutComboMap)
            if (!matcher.isPending()) clearPrefix()
            else if (!event.repeat && comboFromEvent(event) === 'G' && navigationChords.length) {
                clearTimeout(timer)
                armed = true
                setChordPrefix('g')
                timer = setTimeout(reset, 1000)
            }
            const action = globalShortcutActionsRef.current[actionId]
            if (!action) return
            event.preventDefault()
            action()
        }
        window.addEventListener('keydown', capture, true)
        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('blur', reset)
        return () => {
            reset()
            window.removeEventListener('keydown', capture, true)
            window.removeEventListener('keydown', onKeyDown)
            window.removeEventListener('blur', reset)
        }
    }, [globalShortcutComboMap, navigationChords, shortcutsBlocked])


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
                reportMailboxCounts?.(accountId, data.counts)
            }
        } catch {
            /* keep previous */
        }
    }, [accountId, backendReachable, reportMailboxCounts])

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
                } catch (e) {}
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
            // Declared further down; the effect only runs after render, by which
            // point it exists.
            // eslint-disable-next-line react-hooks/immutability
            fetchAccount(storedId)
            refreshStatus(storedId)
        } else {
            // No account chosen yet (for example a reload or a link straight
            // to /dashboard): let the start screen decide, which signs in
            // directly when there is a single account.
            navigate('/', { replace: true })
        }
    }, [navigate, refreshStatus])

    useEffect(() => {
        setMailboxCounts({})
    }, [accountId])

    const fetchAccount = async (id) => {
        if (!id || String(id) !== localStorage.getItem('current_account_id')) return
        accountRequestRef.current?.abort()
        const controller = new AbortController()
        accountRequestRef.current = controller
        const { signal } = controller
        try {
            const res = await apiFetch('/api/auth/accounts', { cache: 'no-store', signal })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const data = await res.json()
            if (signal.aborted || String(id) !== localStorage.getItem('current_account_id')) return
            const accounts = Array.isArray(data?.accounts) ? data.accounts : []
            const acc = accounts.find((a) => a.account_id?.toString() === id.toString())
            if (!acc) return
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
                } catch (error) {
                    console.warn('[Dashboard] Invalid account layout:', error)
                }
            }
        } catch (error) {
            if (!signal.aborted) console.warn('[Dashboard] Failed to load account:', error)
        } finally {
            if (accountRequestRef.current === controller) accountRequestRef.current = null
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
    // The menu item is gone once the menu closes, so focus returns to its button.
    const openFromAccountMenu = (open) => {
        accountButtonRef.current?.focus({ preventScroll: true })
        closeAccountMenu()
        open(true)
    }
    const handleLogout = () => {
        closeAccountMenu()
        clearAccountPrivateNotes(accountId)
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
            let localMailboxes = []
            let localLabels = []
            // First load from local cache (always available, no backendReachable required)
            const localRes = await apiFetch(`/api/offline/${accountId}/local-mailboxes`, { cache: 'no-store' })
            if (localRes.ok) {
                const data = await localRes.json()
                if (accountIdRef.current !== accountId) return
                const normalized = normalizeMailboxResponse(data)
                localMailboxes = normalized.allMailboxes
                localLabels = normalized.labels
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
                        const allMailboxes = dedupeMailboxes([...normalized.allMailboxes, ...localMailboxes])
                        const allLabels = dedupeMailboxes([...normalized.labels, ...localLabels])
                        setFolders(prev => (JSON.stringify(prev) === JSON.stringify(allMailboxes) ? prev : allMailboxes))
                        setLabels(prev => (JSON.stringify(prev) === JSON.stringify(allLabels) ? prev : allLabels))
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

    const retryOfflineActions = async () => {
        try {
            const response = await apiFetch(`/api/offline/${accountId}/retry-actions`, { method: 'POST' })
            if (!response.ok) throw new Error(t('Could not retry mail actions.'))
            if (accountIdRef.current !== accountId) return
            await flushQueue(accountId)
        } catch (error) {
            notify.error(error.message)
        }
    }

    // Outbox badge: pending + scheduled + failed (+ uncertain) sends for the
    // active account. Re-read whenever the offline queue depth changes, and on
    // a slow timer so scheduled sends that went out drop off the badge.
    const outboxRequestRef = useRef(null)
    const refreshOutboxCounts = useCallback(async () => {
        if (accountIdRef.current !== accountId) return
        outboxRequestRef.current?.abort()
        if (!accountId || !backendReachable) {
            setOutboxCounts(null)
            return
        }
        const controller = new AbortController()
        outboxRequestRef.current = controller
        const { signal } = controller
        try {
            const items = await listOutboxItems(accountId, { signal })
            if (signal.aborted || accountIdRef.current !== accountId) return
            setOutboxCounts({ accountId, scheduledItems: items.filter((item) => item.scheduled_at || item.scheduled_send_at), ...summarizeOutboxCounts(items) })
        } catch (error) {
            if (!signal.aborted) console.warn('[Outbox] Failed to load outbox counts:', error)
        } finally {
            if (outboxRequestRef.current === controller) outboxRequestRef.current = null
        }
    }, [accountId, backendReachable])

    useEffect(() => {
        void refreshOutboxCounts()
        const timer = window.setInterval(() => {
            if (!outboxRequestRef.current) void refreshOutboxCounts()
        }, 30_000)
        return () => {
            outboxRequestRef.current?.abort()
            window.clearInterval(timer)
        }
    }, [refreshOutboxCounts, queueDepth, retryableFailures])

    const activeOutboxCounts = outboxCounts?.accountId === accountId ? outboxCounts : null

    useEffect(() => {
        const dialog = outboxDialogRef.current
        if (!outboxOpen || !dialog) return undefined
        const previousFocus = document.activeElement
        if (!dialog.open) dialog.showModal()
        return () => {
            if (dialog.open) dialog.close()
            restoreDialogFocus(previousFocus)
        }
    }, [outboxOpen])

    const closeOutbox = useCallback(() => {
        setOutboxOpen(false)
        void refreshOutboxCounts()
    }, [refreshOutboxCounts])

    // "Waiting for reply" badge: overdue + still-waiting sent messages.
    const waitingCountsRequestRef = useRef(0)
    const refreshWaitingCounts = useCallback(async (signal) => {
        if (accountIdRef.current !== accountId) return
        const requestId = ++waitingCountsRequestRef.current
        if (!accountId || !backendReachable) {
            setWaitingCounts(null)
            return
        }
        try {
            const items = await listWaiting(accountId)
            if (signal?.aborted || accountIdRef.current !== accountId || requestId !== waitingCountsRequestRef.current) return
            const { overdue, waiting } = groupWaiting(items)
            setWaitingCounts({ accountId, overdue: overdue.length, waiting: waiting.length })
        } catch (error) {
            if (!signal?.aborted) console.warn('[WaitingFor] Failed to load waiting counts:', error)
        }
    }, [accountId, backendReachable])

    useEffect(() => {
        const controller = new AbortController()
        void refreshWaitingCounts(controller.signal)
        const timer = window.setInterval(() => void refreshWaitingCounts(controller.signal), 5 * 60_000)
        return () => {
            controller.abort()
            window.clearInterval(timer)
        }
    }, [refreshWaitingCounts])

    const activeWaitingCounts = waitingCounts?.accountId === accountId ? waitingCounts : null

    const handleWaitingChanged = useCallback(() => {
        setWaitingRefreshKey((key) => key + 1)
        void refreshWaitingCounts()
    }, [refreshWaitingCounts])

    const closeWaiting = useCallback(() => {
        setWaitingOpen(false)
        void refreshWaitingCounts()
    }, [refreshWaitingCounts])

    // Attachments and Waiting For dialogs: modal, with a focus trap that hands
    // focus back to the sidebar button on close.
    useEffect(() => {
        const dialog = attachmentsDialogRef.current
        if (!attachmentsOpen || !dialog) return undefined
        const previousFocus = dialog.ownerDocument.activeElement
        if (!dialog.open) dialog.showModal()
        const releaseFocus = createFocusTrap(dialog, { onEscape: () => setAttachmentsOpen(false) })
        return () => {
            releaseFocus()
            if (dialog.open) dialog.close()
            restoreDialogFocus(previousFocus)
        }
    }, [attachmentsOpen])

    useEffect(() => {
        const dialog = waitingDialogRef.current
        if (!waitingOpen || !dialog) return undefined
        const previousFocus = dialog.ownerDocument.activeElement
        if (!dialog.open) dialog.showModal()
        const releaseFocus = createFocusTrap(dialog, { onEscape: closeWaiting })
        return () => {
            releaseFocus()
            if (dialog.open) dialog.close()
            restoreDialogFocus(previousFocus)
        }
    }, [waitingOpen, closeWaiting])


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
        if (!accountId || accountIdRef.current !== accountId) return 0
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

    // New mail is observed in OfflineSyncContext, whichever section is open.
    // Keep a bounded history per account, newest first.
    useEffect(() => subscribeNewMail?.((entries) => {
        const arrivedIn = entries[0].accountId
        setNotifications((prev) => [
            ...[...entries, ...prev.filter((entry) => entry.accountId === arrivedIn)].slice(0, 30),
            ...prev.filter((entry) => entry.accountId !== arrivedIn),
        ])
    }), [subscribeNewMail])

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

    // Switches to the message's mailbox and opens it in the reading pane.
    const openMessageAt = useCallback(({ mailbox, uid, uidValidity }) => {
        const targetMailbox = `${mailbox || ''}` || 'INBOX'
        if (uid == null || uid === '') return
        setActiveSection('mail')
        handleSelectFolder(targetMailbox)
        void openMailRef.current?.({
            id: String(uid),
            uid: String(uid),
            mailbox: targetMailbox,
            ...(uidValidity != null ? { uid_validity: uidValidity } : {}),
        })
    }, [handleSelectFolder])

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
            if (kind === 'snooze' || kind === 'digest') { setActiveSection('mail'); return }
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


    // Background calendar / task reminders for every account. Calendar and
    // Todo fire their own reminders while open, so a reminder whose section is
    // on screen is acknowledged without a second toast.
    const activeSectionRef = useRef(activeSection)
    activeSectionRef.current = activeSection
    const reminderAccountIdsRef = useRef([])
    useEffect(() => {
        if (!accountId) return undefined
        reminderAccountIdsRef.current = [accountId]
        let cancelled = false
        void (async () => {
            try {
                const res = await apiFetch('/api/auth/accounts', { cache: 'no-store' })
                const data = await res.json()
                const ids = (Array.isArray(data?.accounts) ? data.accounts : [])
                    .map((account) => account?.account_id)
                    .filter((id) => id !== undefined && id !== null)
                    .map(String)
                if (!cancelled && ids.length) reminderAccountIdsRef.current = [...new Set([String(accountId), ...ids])]
            } catch {
                // Keep polling the active account only.
            }
        })()

        const scheduler = createReminderScheduler({
            getAccountIds: () => reminderAccountIdsRef.current,
            onReminder: (reminder) => {
                const isTask = reminder.kind === 'task'
                if (activeSectionRef.current === (isTask ? 'todo' : 'calendar')) return
                const parts = [reminder.title || t('Reminder')]
                if (!reminder.allDay && Number.isFinite(Number(reminder.startMs))) {
                    // startMs is "naive" local wall-clock time stored as UTC.
                    parts.push(new Intl.DateTimeFormat(uiLocale(), {
                        hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
                    }).format(new Date(Number(reminder.startMs))))
                }
                if (reminder.location) parts.push(reminder.location)
                notify.info(parts.join(' · '), { title: t('Reminder'), duration: 10_000 })
            },
            onError: (error) => {
                if (error?.name !== 'AbortError') console.warn('[Reminders] poll failed:', error?.message || error)
            },
        })
        void scheduler.start()
        return () => {
            cancelled = true
            scheduler.stop()
        }
    }, [accountId, t])

    // Passive-account notification clicks (multiAccountNotifications.js):
    // switch to that account, select the mailbox, then open the message.
    // The Unified Inbox reuses the same handler (through the ref) when no
    // separate mail window can be opened, e.g. in the browser demo.
    const [pendingDeepLink, setPendingDeepLink] = useState(null)
    const mailDeepLinkHandlerRef = useRef(null)
    useEffect(() => {
        let openingAccount
        const onDeepLink = async (event) => {
            const detail = event?.detail
            if (!detail?.accountId || !detail.mailbox || !detail.uid) return
            openingAccount?.abort()
            const controller = new AbortController()
            openingAccount = controller
            const { signal } = controller
            const targetId = String(detail.accountId)
            setActiveSection('mail')
            setSettingsPageOpen(false)
            if (targetId !== String(accountIdRef.current ?? '')) {
                try {
                    const res = await apiFetch('/api/auth/accounts', { cache: 'no-store', signal })
                    if (!res.ok) throw new Error(`HTTP ${res.status}`)
                    const data = await res.json()
                    const account = (Array.isArray(data?.accounts) ? data.accounts : [])
                        .find((candidate) => String(candidate?.account_id) === targetId)
                    if (signal.aborted || !account) return
                    hydrateAccountSession(account)
                } catch (error) {
                    if (!signal.aborted) console.error('Failed to switch account for notification:', error)
                    return
                }
                foldersLoadedRef.current = null
                setConnected(false)
                setFolders([])
                setLabels([])
                setMailboxRoles({})
                setNoselectMailboxes([])
                setInlineComposeSession(null)
                setImportMailOpen(false)
                closeCommandTool()
                setOutboxOpen(false)
                setAttachmentsOpen(false)
                setSubscriptionsOpen(false)
                setSectionSearch('')
                setTabs([])
                setActiveTabId(null)
                setTabContents({})
                setAccountId(targetId)
                // Declared earlier in the component; the listener runs after render.
                void fetchAccount(targetId)
                void refreshStatus(targetId)
            }
            setPendingDeepLink({ ...detail, accountId: targetId })
        }
        const listener = (event) => { void onDeepLink(event) }
        mailDeepLinkHandlerRef.current = listener
        window.addEventListener(OPEN_MAIL_DEEPLINK, listener)
        return () => {
            openingAccount?.abort()
            if (mailDeepLinkHandlerRef.current === listener) mailDeepLinkHandlerRef.current = null
            window.removeEventListener(OPEN_MAIL_DEEPLINK, listener)
        }
    }, [refreshStatus, closeCommandTool])

    useEffect(() => {
        if (!pendingDeepLink || String(accountId) !== pendingDeepLink.accountId) return
        const { mailbox, uid, uidValidity, mail } = pendingDeepLink
        setPendingDeepLink(null)
        handleSelectFolder(mailbox)
        void openMailRef.current?.({
            ...(mail || {}),
            id: uid,
            uid,
            mailbox,
            ...(uidValidity ? { uid_validity: uidValidity } : {}),
        })
    }, [accountId, handleSelectFolder, pendingDeepLink])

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
            const indexedResults = source === 'remote' && /(?:^|\s)text:/i.test(payload.keywords || '')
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
                throw new Error(errBody?.error || errBody?.message || 'Search failed.')
            }

            const data = await res.json()
            if (signal.aborted) return
            const cached = source === 'remote' && indexedResults ? await indexedResults : null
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
        accountId,
        advancedSearchDraft,
        backendReachable,
        canUseRemoteMail,
        ensureImapConnected,
        networkOnline,
        selectedFolder,
        setSelectedMail,
    ])



    // The header search box: a query runs a keyword search. An empty box
    // opens Advanced search, unless results are on screen, in which case it
    // returns to the folder the search started from.
    const runHeaderSearch = () => {
        const trimmed = searchText.trim()
        if (trimmed) {
            void executeAdvancedSearch({ draft: { ...createDefaultAdvancedSearchDraft(), keywords: trimmed } })
        } else if (listModeRef.current === 'search') {
            clearAdvancedSearch()
        } else {
            setIsAdvancedSearchOpen(true)
        }
    }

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
        async (uid, mailbox, uidValidity, signal) => {
            if (!accountId || !backendReachable || !networkOnline) return null
            try {
                const res = await apiFetch(
                    `/api/offline/${accountId}/local-content/${encodeURIComponent(uid)}/prefetch-inline?${mailQuery(mailbox, uidValidity)}`,
                    { method: 'POST', cache: 'no-store', signal },
                )
                if (!res.ok) return null
                const data = await res.json().catch(() => null)
                return data?.cached_count > 0 ? data.html_body : null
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

            if (data.html_body && data.attachments?.some((attachment) => attachment.content_id)
                && /\bcid:/i.test(data.html_body)) {
                void prefetchInlineAssets(mail.id, mailbox, mail.uid_validity, signal).then((html) => {
                    if (html && !signal.aborted) {
                        setMailContent((prev) => (prev === data ? { ...prev, html_body: html } : prev))
                    }
                })
            }
        } catch (error) {
            if (!signal.aborted) console.error('Failed to load message:', error)
        } finally {
            if (!signal.aborted) setLoadingContent(false)
        }
    }
    openMailRef.current = openMail

    const queueAction = useCallback(async (actionType, targetUid, payload = {}, targetFolderOverride = null, uidValidity) => {
        if (!accountId || !backendReachable) throw new Error('Mail service is unavailable.')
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
            throw new Error(errorBody?.error || errorBody?.message || `Failed to queue ${actionType}`)
        }
        const responseBody = await response.json().catch(() => null)
        refreshStatus(accountId)
        if (networkOnline) {
            const flushes = pendingFlushesRef.current
            const flush = Promise.resolve(flushQueue(accountId))
                .catch(() => {})
                .finally(() => flushes.delete(flush))
            flushes.add(flush)
        }
        return responseBody
    }, [accountId, backendReachable, flushQueue, networkOnline, refreshStatus, selectedFolder])

    const dismissActionNotice = useCallback((noticeId) => {
        setActionNotices((prev) => prev.filter((notice) => notice.id !== noticeId))
    }, [])

    const enqueueUndoableAction = useCallback(({ label, apply, undo, commit, variant = 'default', commitLabel = '', undoLabel = '', durationMs = 10_000 }) => {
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

    // Called once mail actions are queued, so the sidebar counts and an open
    // source or destination folder update now instead of on the next tick.
    const refreshMailState = useCallback((mailboxes = []) => refreshAfterMailMutation({
        accountId,
        currentAccountId: () => accountIdRef.current,
        mailboxes,
        pendingFlushes: pendingFlushesRef.current,
        fetchCounts: fetchMailboxCounts,
        selectedFolder: () => selectedFolderRef.current,
        isSearching: () => listModeRef.current === 'search',
        reloadFolder: loadMailsFromCache,
    }), [accountId, fetchMailboxCounts, loadMailsFromCache])

    // `destination` moves to that folder. Without one, the action is a
    // permanent (targeted UID EXPUNGE) delete and requires `permanent: true`,
    // which callers only pass after an explicit user confirmation. Returns how
    // many messages left the list.
    const removeMailsOptimistic = (keys, destination, { permanent = false } = {}) => {
        if (!destination && !permanent) return 0
        const affected = new Set(keys.filter((key) => key && (!destination || JSON.parse(key)[0] !== destination)))
        if (affected.size === 0) return 0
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
                ? t('Moved {{count}} messages to {{folder}}', { count, folder: folderDisplayName(t, destination) })
                : t('Permanently deleted {{count}} messages', { count }),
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
                    notify.error(t('Could not queue {{count}} message actions.', { count: failed.length }))
                }
                if (failed.length < affected.size) {
                    void refreshMailState([...[...affected].map((key) => JSON.parse(key)[0]), destination])
                }
            },
        })
        return count
    }

    // Normal Delete: move to Trash. Messages already in Trash/Spam (or on an
    // account without a Trash folder) are only expunged after confirmation.
    // `getVisibleKeys` lets bulk callers re-check, after the confirmation
    // dialog, that the targets are still visible under the active filter.
    // Both resolve to the number of messages removed (0 when cancelled).
    const deleteMailsOptimistic = async (keys, { getVisibleKeys } = {}) => {
        const restrict = (list) => (getVisibleKeys ? intersectVisibleSelection(list, getVisibleKeys()) : list)
        const { moves, permanent } = partitionDeleteKeys(restrict(keys), {
            folders,
            roles: mailboxRoles,
            fallbackMailbox: selectedFolder || 'INBOX',
        })
        let removed = 0
        for (const [destination, moveKeys] of moves) removed += removeMailsOptimistic(moveKeys, destination)
        if (permanent.length === 0) return removed
        const confirmed = await confirmDialog(
            t('Permanently delete {{count}} messages? This cannot be undone.', { count: permanent.length }),
            t('Permanently delete'),
        )
        if (!confirmed) return removed
        const confirmedKeys = restrict(permanent)
        if (confirmedKeys.length > 0) removed += removeMailsOptimistic(confirmedKeys, null, { permanent: true })
        return removed
    }
    const moveMailsOptimistic = (keys, destination, { getVisibleKeys } = {}) => {
        if (!destination) return 0
        return removeMailsOptimistic(getVisibleKeys ? intersectVisibleSelection(keys, getVisibleKeys()) : keys, destination)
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
            setNotifications((prev) => prev.filter((mail) => mail.accountId !== String(accountId) || !successful.has(mailKey(mail))))
            for (const key of successful) {
                const [mailbox, uid] = JSON.parse(key)
                if (mailbox === 'INBOX') dismissNotificationForMail(uid)
            }
        }
        if (failed.length > 0) notify.error(t('Could not queue {{count}} message actions.', { count: failed.length }))
        if (successful.size > 0) void refreshMailState([...successful].map((key) => JSON.parse(key)[0]))
    }, [accountId, queueAction, refreshMailState, selectedFolder, setSelectedMail, t])

    const setMailStar = useCallback(async (mail, flagged) => {
        const key = mailKey(mail, selectedFolder)
        const failed = await queueMailActions([key], queueAction, flagged ? 'star' : 'unstar')
        if (accountIdRef.current !== accountId) return
        if (failed.length) {
            notify.error(t('Could not queue {{count}} message actions.', { count: failed.length }))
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

    // Folder management (create / rename / delete / empty) via the folders
    // API. INBOX and SPECIAL-USE folders (and parents that contain one) are
    // protected server-side; the UI hides those actions for them up front.
    const isProtectedFolder = useCallback((name) => {
        if (!name) return true
        if (name.toUpperCase() === 'INBOX' || mailboxRoles[name]) return true
        const prefix = `${name}/`
        return folders.some((folder) => folder.startsWith(prefix) && mailboxRoles[folder])
    }, [folders, mailboxRoles])

    const canEmptyFolder = useCallback((name) => {
        const role = mailboxRoles[name]
        if (role === 'trash' || role === 'junk') return true
        if (role) return false
        const label = folderInfo(name || '').label
        return label === 'Trash' || label === 'Spam' || label === 'Junk'
    }, [mailboxRoles])

    const folderActionsBlocked = !accountId || !backendReachable || !networkOnline

    const runFolderAction = useCallback(async (action, successMessage) => {
        if (!accountId || !backendReachable || !networkOnline) {
            notify.warning(t('Mail server connection unavailable. Check account settings or reconnect.'))
            return false
        }
        try {
            if (!canUseRemoteMail) {
                const ok = await ensureImapConnected({ force: true })
                if (!ok) throw new Error(t('Mail server connection unavailable. Check account settings or reconnect.'))
            }
            await action()
            notify.success(successMessage)
            return true
        } catch (error) {
            notify.error(error?.message || t('An error occurred.'))
            return false
        } finally {
            await loadFolders()
        }
    }, [accountId, backendReachable, canUseRemoteMail, ensureImapConnected, loadFolders, networkOnline, t])

    const createFolderAction = useCallback(async (name) => {
        const folderName = (name || '').trim()
        if (!folderName) return false
        if (folders.includes(folderName)) {
            notify.info(t('Folder "{{name}}" already exists.', { name: folderName }))
            return false
        }
        return runFolderAction(
            () => createFolder(accountId, folderName),
            t('Folder "{{name}}" created.', { name: folderName }),
        )
    }, [accountId, folders, runFolderAction, t])

    const renameFolderAction = useCallback(async (name) => {
        if (!name || isProtectedFolder(name)) return false
        const slash = name.lastIndexOf('/')
        const parent = slash >= 0 ? name.slice(0, slash + 1) : ''
        const leaf = slash >= 0 ? name.slice(slash + 1) : name
        const input = await promptDialog(t('New folder name:'), leaf)
        const nextLeaf = (input || '').trim()
        if (!nextLeaf || nextLeaf === leaf) return false
        const nextName = `${parent}${nextLeaf}`
        if (folders.includes(nextName)) {
            notify.info(t('Folder "{{name}}" already exists.', { name: nextName }))
            return false
        }
        const ok = await runFolderAction(
            () => renameFolder(accountId, name, nextName),
            t('Folder renamed to "{{name}}".', { name: nextLeaf }),
        )
        if (ok) {
            const current = selectedFolderRef.current || ''
            if (current === name || current.startsWith(`${name}/`)) {
                handleSelectFolder(`${nextName}${current.slice(name.length)}`)
            }
        }
        return ok
    }, [accountId, folders, handleSelectFolder, isProtectedFolder, runFolderAction, t])

    const deleteFolderAction = useCallback(async (name) => {
        if (!name || isProtectedFolder(name)) return false
        const label = folderInfo(name).label
        if (!(await confirmDialog(t('Delete the folder "{{name}}" and all messages in it? This cannot be undone.', { name: label })))) return false
        const ok = await runFolderAction(
            () => deleteFolder(accountId, name),
            t('Folder "{{name}}" deleted.', { name: label }),
        )
        if (ok) {
            const current = selectedFolderRef.current || ''
            if (current === name || current.startsWith(`${name}/`)) handleSelectFolder('INBOX')
        }
        return ok
    }, [accountId, handleSelectFolder, isProtectedFolder, runFolderAction, t])

    const emptyFolderAction = useCallback(async (name) => {
        if (!name || !canEmptyFolder(name)) return false
        const label = folderDisplayName(t, name, mailboxRoles[name])
        if (!(await confirmDialog(t('Permanently delete every message in "{{name}}"? This cannot be undone.', { name: label })))) return false
        const ok = await runFolderAction(
            () => emptyFolder(accountId, name, true),
            t('"{{name}}" emptied.', { name: label }),
        )
        if (ok && selectedFolderRef.current === name) {
            setMails([])
            setSelectedMail(null)
            setMailContent(null)
            void mailRefreshRef.current?.()
        }
        void fetchMailboxCounts()
        return ok
    }, [accountId, canEmptyFolder, fetchMailboxCounts, mailboxRoles, runFolderAction, setSelectedMail, t])

    const folderActions = useMemo(() => ({
        blocked: folderActionsBlocked,
        isProtected: isProtectedFolder,
        canEmpty: canEmptyFolder,
        create: createFolderAction,
        rename: renameFolderAction,
        remove: deleteFolderAction,
        empty: emptyFolderAction,
    }), [canEmptyFolder, createFolderAction, deleteFolderAction, emptyFolderAction, folderActionsBlocked, isProtectedFolder, renameFolderAction])

    const sendComposedMail = async (composed) => {
        try {
            const ok = await queueComposeSend({
                draft: composed,
                accountEmail: email || accountEmailLabel,
                queueAction,
                confirm: async (normalized, context = {}) => {
                    const message = bulkSendConfirmMessage(t, normalized, context)
                    return message ? confirmDialog(message) : true
                },
            })
            if (ok) closeLinkedDraftEditors(accountId, composed.syncId)
            return ok
        } catch (error) {
            console.error('Failed to queue send action:', error)
            notify.error(error?.message || t('Failed to send email.'))
            return false
        }
    }

    const saveComposeDraft = useCallback(async (composed) => {
        const payload = buildDraftSavePayload(composed, email || accountEmailLabel)
        const response = await queueAction('save_draft', payload.draft_id, payload, composed.draftMailbox || 'Drafts', composed.draftUidValidity)
        if (response?.draft_id) {
            rememberDraftMessageContext({
                accountId,
                draftId: response.draft_id,
                previousDraftId: payload.draft_id,
                draft: composed,
            })
        }
        await loadFolders()
        if (mailboxRoles[selectedFolder] === 'drafts' || folderInfo(selectedFolder || '').label === 'Drafts') {
            await loadMailsFromCache(selectedFolder || 'Drafts', 1, perPage)
        }
        return response?.draft_id ? {
            draftId: response.draft_id,
            draftMailbox: response.draft_mailbox,
            draftUidValidity: response.draft_uid_validity,
        } : null
    }, [accountEmailLabel, accountId, email, loadFolders, loadMailsFromCache, mailboxRoles, perPage, queueAction, selectedFolder])

    // Opens a Unified Inbox row in its own window on desktop. Where that is
    // not possible (the browser demo, or the window call fails), the message
    // opens in the Mail section's reading pane instead, switching account
    // first when it belongs to another one.
    const openUnifiedMessageInline = (mail, mailbox) => {
        const uid = `${mail?.uid ?? mail?.id ?? ''}`
        if (!uid) return false
        if (mail.accountId == null || String(mail.accountId) === String(accountIdRef.current ?? '')) {
            setActiveSection('mail')
            setSettingsPageOpen(false)
            handleSelectFolder(mailbox)
            void openMailRef.current?.({ ...mail, id: uid, uid, mailbox })
            return true
        }
        const detail = mailDeepLink(mail.accountId, mailbox, mail)
        const handler = mailDeepLinkHandlerRef.current
        if (!detail || !handler) return false
        handler({ detail: { ...detail, mail: { ...mail, mailbox } } })
        return true
    }

    const openUnifiedMessage = async (mail) => {
        if (!mail) return
        const mailbox = mail.mailbox || 'INBOX'
        try {
            nextMailWindowId.current += 1
            await invoke('open_mail_window', {
                label: `mail-${nextMailWindowId.current}`,
                mailDataJson: JSON.stringify({
                    mail,
                    accountId: mail.accountId,
                    accountEmail: mail.accountEmail,
                    mailbox,
                    preferOffline: true,
                }),
            })
        } catch (error) {
            if (openUnifiedMessageInline(mail, mailbox)) return
            console.error('Failed to open unified message:', error)
            notify.error(t('Could not open the message.'))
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
            if (e.key !== 'Escape' || e.defaultPrevented || settingsPageOpen || externalLinkPromptUrl
                || document.querySelector('dialog[open]')) return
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
        if (sameDay) {
            const hour12 = systemHour12Preference()
            const timeOptions = { hour: '2-digit', minute: '2-digit' }
            if (typeof hour12 === 'boolean') timeOptions.hour12 = hour12
            return new Intl.DateTimeFormat(uiLocale(), timeOptions).format(dt)
        }
        const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
        if (dt >= yesterday && dt < now) return t('Yesterday')
        const dateOptions = { day: 'numeric', month: 'short' }
        if (dt.getFullYear() !== now.getFullYear()) dateOptions.year = 'numeric'
        return new Intl.DateTimeFormat(uiLocale(), dateOptions).format(dt)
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

    // The navbar search follows the active workspace: mail search on the Mail
    // page, otherwise a live filter over the current page's own content.
    // The placeholder stays "Search..." everywhere so the bar looks the same.
    const isMailSection = activeSection === 'mail'

    const mainBarNode = (
            <div className={`db-navbar db-navbar--${mainBarRegion}`}>
                <div className="db-navbar-start">
                    <span className="db-logo">
                        {/* Two variants of the same mark; CSS picks one per theme. */}
                        <img
                            src="/img/logo/guvercin-notext-nobackground-light.svg"
                            alt=""
                            className="db-logo-img db-logo-img--light"
                        />
                        <img
                            src="/img/logo/guvercin-notext-nobackground.svg"
                            alt=""
                            aria-hidden="true"
                            className="db-logo-img db-logo-img--dark"
                        />
                    </span>
                </div>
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
                            <img src="/img/icons/search.svg" alt="" className="svg-icon-inline db-search-icon" />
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
                        <img alt="" src="/img/icons/search.svg" className="svg-icon-inline" />
                    </button>
                ) : (
                    <div className="db-search">
                        <button
                            type="button"
                            className="db-search-btn"
                            onClick={runHeaderSearch}
                            aria-label={t('Search')}
                            title={t('Search')}
                        >
                            <img alt="" src="/img/icons/search.svg" className="svg-icon-inline" />
                        </button>
                        <input
                            type="text"
                            placeholder={t('Search...')}
                            aria-label={t('Search mail')}
                            value={searchText}
                            onChange={(e) => {
                                const value = e.target.value
                                setSearchText(value)
                                // Emptying the box while results are shown returns to the folder.
                                if (!value.trim() && listModeRef.current === 'search') clearAdvancedSearch()
                            }}
                            onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                    if (listModeRef.current === 'search') {
                                        e.preventDefault()
                                        clearAdvancedSearch()
                                    } else if (searchText) {
                                        e.preventDefault()
                                        setSearchText('')
                                    }
                                    return
                                }
                                if (e.key === 'Enter') runHeaderSearch()
                            }}
                        />
                        {/* '/' jumps here from anywhere in Mail; the hint hides while typing. */}
                        {!searchText && <kbd className="db-search-kbd" aria-hidden="true">/</kbd>}
                        <button
                            type="button"
                            className="db-search-filters-btn"
                            onClick={() => setIsAdvancedSearchOpen(true)}
                            title={t('Advanced search')}
                        >
                            <img alt="" src="/img/icons/more-choice.svg" className="svg-icon-inline" />
                        </button>
                    </div>
                )}
                <div className="db-navbar-right">
                    <DemoBadge />
                    <div className="db-navbar-right__top">
                        <div className={`db-sync-indicator ${syncState === 'syncing' ? 'is-syncing' : ''}`}>
                            <button type="button" className="db-icon-btn db-sync-indicator__btn" aria-label={t('Sync and network status: {{status}}', { status: syncSummary })}>
                                {networkOnline && canUseRemoteMail ? <img alt="" src="/img/icons/online.svg" className="svg-icon-inline" /> : (networkOnline ? <img alt="" src="/img/icons/online-but-problem.svg" className="svg-icon-inline" /> : <img alt="" src="/img/icons/offline.svg" className="svg-icon-inline" />)}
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
                                <div className="db-sync-popover__row">{t('IMAP:')} {imapReachable ? t('Reachable') : t('Unavailable')}</div>
                                <div className="db-sync-popover__row">{t('SMTP:')} {smtpReachable ? t('Configured') : t('Not configured')}</div>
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
                                <button type="button" className="db-sync-popover__action" onClick={() => setOutboxOpen(true)}>
                                    {t('Outbox')}{activeOutboxCounts?.total ? ` (${activeOutboxCounts.total})` : ''}
                                </button>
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
                                <img alt="" src="/img/icons/notification.svg" className="svg-icon-inline" />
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
                                        position: 'absolute', top: 'calc(100% + 6px)', insetInlineEnd: 0,
                                        width: 'min(320px, 100vw - 16px)', boxSizing: 'border-box', overflowWrap: 'anywhere',
                                        maxHeight: 'min(420px, 75vh)', overflowY: 'auto', zIndex: 1000,
                                        background: 'var(--c-surface-2, #fff)', color: 'var(--c-text-1, #111)',
                                        border: '1px solid var(--c-border-1, rgba(0,0,0,0.12))',
                                        borderRadius: 10, boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
                                        padding: 8,
                                    }}
                                >
                                    <div style={{
                                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                                        padding: '4px 8px 8px', borderBottom: '1px solid var(--c-border-1, rgba(0,0,0,0.08))',
                                    }}>
                                        <strong style={{ fontSize: 13 }}>{t('Notifications')}</strong>
                                        {notifications.length > 0 && (
                                            <button
                                                type="button"
                                                onClick={() => setNotifications((prev) => prev.filter((x) => !notifications.includes(x)))}
                                                style={{
                                                    background: 'none', border: 'none', cursor: 'pointer',
                                                    color: 'var(--c-text-2, #666)', fontSize: 12,
                                                }}
                                            >
                                                {t('Clear all')}
                                            </button>
                                        )}
                                    </div>
                                    {accountId != null && <MailMuteControl key={accountId} accountId={accountId} />}
                                    {notifications.length === 0 ? (
                                        <div style={{ padding: '18px 8px', textAlign: 'center', color: 'var(--c-text-2, #888)', fontSize: 13 }}>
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
                                                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--overlay-hover-1, rgba(0,0,0,0.05))' }}
                                                onMouseLeave={(e) => { e.currentTarget.style.background = 'none' }}
                                            >
                                                <button
                                                    type="button"
                                                    role="menuitem"
                                                    onClick={() => {
                                                        setNotifOpen(false)
                                                        setNotifications((prev) => prev.filter((x) => x !== n))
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
                                                    <div style={{ fontSize: 12, color: 'var(--c-text-2, #666)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                                        {n.subject || t('(no subject)')}
                                                    </div>
                                                </button>
                                                <button
                                                    type="button"
                                                    aria-label={t('Dismiss')}
                                                    title={t('Dismiss')}
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        setNotifications((prev) => prev.filter((x) => x !== n))
                                                    }}
                                                    style={{
                                                        flex: '0 0 auto', width: 24, height: 24, marginRight: 4,
                                                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                                                        background: 'none', border: 'none', cursor: 'pointer',
                                                        color: 'var(--c-text-2, #888)', fontSize: 16, lineHeight: 1,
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
                                        <button type="button" className="account-popover__action-item" aria-haspopup="dialog" onClick={() => openFromAccountMenu(setWorkspacesOpen)}>
                                            <img src="/img/icons/columns-2.svg" className="svg-icon-inline account-popover__action-icon" alt="" />
                                            <span>{t('Workspaces')}</span>
                                        </button>
                                        <div className="account-popover__group" role="group" aria-labelledby="db-account-help">
                                            <div id="db-account-help" className="account-popover__group-title">{t('Help')}</div>
                                            <button type="button" className="account-popover__action-item" aria-haspopup="dialog" onClick={() => openFromAccountMenu(setWorkflowTourOpen)}>
                                                <img src="/img/icons/clock.svg" className="svg-icon-inline account-popover__action-icon" alt="" />
                                                <span>{t('guvercin in 60 seconds')}</span>
                                            </button>
                                            <button type="button" className="account-popover__action-item" aria-haspopup="dialog" onClick={() => openFromAccountMenu(setShortcutHelpOpen)}>
                                                <img src="/img/icons/note.svg" className="svg-icon-inline account-popover__action-icon" alt="" />
                                                <span>{t('Keyboard Shortcuts')}</span>
                                            </button>
                                        </div>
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
                        { key: 'mail', icon: <img src="/img/icons/mail.svg" alt="Mail" className="svg-icon-inline" />, label: t('Mail') },
                        { key: 'unified', icon: <img src="/img/icons/all-mails.svg" alt="" className="svg-icon-inline" />, label: t('Unified inbox') },
                        { key: 'calendar', icon: <img src="/img/icons/calendar.svg" alt="Calendar" className="svg-icon-inline" />, label: t('Calendar') },
                        { key: 'contacts', icon: <img src="/img/icons/contacts.svg" alt="Contacts" className="svg-icon-inline" />, label: t('Contacts') },
                        { key: 'todo', icon: <img src="/img/icons/todo.svg" alt="Todo" className="svg-icon-inline" />, label: t('Todo') }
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

    const toggleTheme = () => {
        const root = document.documentElement
        const next = (root.dataset.themeBase || root.dataset.theme) === 'dark' ? 'light' : 'dark'
        setStoredThemePreference('manual', next)
        window.dispatchEvent(new Event('guvercin-theme-changed'))
    }

    const comboLabel = (actionId) => formatCombo(
        Object.keys(globalShortcutComboMap).find((combo) => globalShortcutComboMap[combo] === actionId),
    )

    const commandActions = !commandPaletteOpen ? [] : [
        {
            id: 'compose',
            label: t('New Mail'),
            shortcut: comboLabel('compose_new'),
            onSelect: () => {
                setActiveSection('mail')
                requestNewCompose()
            },
        },
        {
            id: 'search',
            label: t('Search mail'),
            shortcut: comboLabel('search'),
            onSelect: () => globalShortcutActionsRef.current.search(),
        },
        ...[['mail', t('Mail')], ['calendar', t('Calendar')], ['contacts', t('Contacts')], ['todo', t('Tasks')]]
            .map(([key, label]) => ({ id: `section-${key}`, label, onSelect: () => setActiveSection(key) })),
        { id: 'settings', label: t('Settings'), quickJump: true, onSelect: () => navigate('/settings') },
        ...(accountId ? [
            { id: 'attachment-hub', label: t('Attachment Hub'), onSelect: () => setCommandTool('attachments') },
            { id: 'scheduled-send', label: t('Scheduled Send Queue'), onSelect: () => {
                void refreshOutboxCounts()
                setCommandTool('scheduled')
            } },
            { id: 'smart-views', label: t('Smart Views'), onSelect: () => openMailTool('smart-views') },
            { id: 'cold-vault', label: t('Cold Vault'), onSelect: () => setCommandTool('vault') },
            { id: 'inbox-health', label: t('Inbox Health'), onSelect: () => openMailTool('health') },
        ].map((action) => ({ ...action, quickJump: true })) : []),
        ...folders.filter((folder) => !noselectMailboxes.includes(folder)).map((folder, index) => ({
            id: `folder-${index}`,
            label: folderDisplayName(t, folder, Object.keys(mailboxRoles).find((role) => mailboxRoles[role] === folder)),
            category: t('Mailboxes'),
            keywords: [folder],
            onSelect: () => {
                setActiveSection('mail')
                handleSelectFolder(folder)
            },
        })),
        ...(accountId ? [{
            id: 'subscriptions',
            label: t('Subscriptions'),
            keywords: [t('Newsletters'), t('Unsubscribe'), t('Mailing list')],
            onSelect: () => {
                subscriptionsReturnFocusRef.current = commandPaletteReturnFocusRef.current
                setActiveSection('mail')
                setSubscriptionsOpen(true)
            },
        }] : []),
        { id: 'theme', label: t('Toggle theme'), onSelect: toggleTheme },
        { id: 'workspaces', label: t('Workspaces'), onSelect: () => setWorkspacesOpen(true) },
        { id: 'tour', label: t('guvercin in 60 seconds'), keywords: [t('Help')], onSelect: () => setWorkflowTourOpen(true) },
        ...(activeSection === 'mail' ? [{
            id: 'refresh',
            label: t('Refresh / sync'),
            shortcut: comboLabel('refresh'),
            onSelect: () => { void mailRefreshRef.current?.() },
        }] : []),
    ]

    const dashboardContent = activeSection === 'mail' ? (
                            <MailSection
                                quickReplyRequested={quickReplyRequested}
                                setQuickReplyRequested={setQuickReplyRequested}
                                injectedMainBar={mainBarNode}
                                injectedAppsBar={appsBarNode}
                                appLayout={appLayout}
                                onExternalLink={handleExternalLink}
                                shortcutsBlocked={shortcutsBlocked}
                                outboxCounts={activeOutboxCounts}
                                onOpenOutbox={() => setOutboxOpen(true)}
                                onImportMail={accountId && backendReachable ? () => setImportMailOpen(true) : undefined}
                                onOpenAttachments={() => setAttachmentsOpen(true)}
                                waitingCounts={activeWaitingCounts}
                                onOpenWaiting={() => setWaitingOpen(true)}
                                onOpenSubscriptions={accountId ? (event) => {
                                    subscriptionsReturnFocusRef.current = event.currentTarget
                                    setSubscriptionsOpen(true)
                                } : undefined}
                                onWaitingChanged={handleWaitingChanged}
                                followUpRequest={followUpRequest}
                                onFollowUpHandled={() => setFollowUpRequest(null)}
                                onOpenMessageAt={openMessageAt}
                                folderActions={folderActions}
                                refreshRef={mailRefreshRef}
                                onApplySavedSearch={(query) => {
                                    const draft = { ...createDefaultAdvancedSearchDraft(), ...query }
                                    setAdvancedSearchDraft(draft)
                                    void executeAdvancedSearch({ draft })
                                }}
                                accountId={accountId}
                                accountEmail={accountEmailLabel}
                                activeSnoozes={activeSnoozes}
                                saveSnoozes={saveSnoozes}
                                backendReachable={backendReachable}
                                keyringBlocked={keyringBlocked}
                                networkOnline={networkOnline}
                                listMode={listMode}
                                threadViewEnabled={threadViewEnabled}
                                messageListDensity={messageListDensity}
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
                                downloadingMail={downloadingMail}
                                mailDownload={transfer?.receiving ?? null}
                                openMail={openMail}
                                detachMailToWindow={detachMailToWindow}
                                detachMailToWindowFromList={detachMailToWindowFromList}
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
                                onMailMutated={refreshMailState}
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
                <div className="db-main-container">
                    <div className="db-content-area">
                        <div className="db-section-area">
                            <Suspense fallback={null}>
                                {activeSection === 'unified' && <UnifiedInbox onOpen={openUnifiedMessage}
                                    online={networkOnline && backendReachable} searchQuery={sectionSearch}
                                    workspaceRevision={workspaceRevision} onOpenWorkspaces={() => setWorkspacesOpen(true)}
                                    onChanged={() => void fetchMailboxCounts()} />}
                                {activeSection === 'calendar' && <CalendarSection key={accountId} accountId={accountId} toolbarStyle={toolbarStyle} searchQuery={sectionSearch} />}
                                {activeSection === 'contacts' && <ContactsSection key={accountId} accountId={accountId} toolbarStyle={toolbarStyle} searchQuery={sectionSearch} />}
                                {activeSection === 'todo' && <TodoSection key={accountId} accountId={accountId} toolbarStyle={toolbarStyle} searchQuery={sectionSearch} />}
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
            <UpdateBanner />
            <ShortcutChordHud prefix={chordPrefix} chords={navigationChords} />
            <CommandPaletteV2
                accountId={accountId}
                limit={10}
                isOpen={commandPaletteOpen}
                onClose={() => setCommandPaletteOpen(false)}
                actions={commandActions}
            />
            {dashboardContent}
            {accountId && commandTool === 'attachments' && (
                <AccountAttachmentHub key={accountId} accountId={accountId} onClose={closeCommandTool}
                    onOpenMessage={(file) => {
                        closeCommandTool()
                        setActiveSection('mail')
                        openMessageAt({ mailbox: file.mailbox, uid: file.uid, uidValidity: file.uid_validity })
                    }} />
            )}
            {accountId && commandTool === 'scheduled' && (
                <ScheduledSendDrawer open items={activeOutboxCounts?.scheduledItems}
                    isOnline={networkOnline && backendReachable} onClose={closeCommandTool}
                    onAction={() => {
                        // Outbox cancellation deletes the send and cannot restore a draft.
                        closeCommandTool()
                        notify.error(t('This action is unavailable. No changes were made.'))
                        setOutboxOpen(true)
                    }} />
            )}
            {accountId && commandTool === 'vault' && (
                <ColdVaultModal open accountId={accountId} accountLabel={accountEmailLabel}
                    messages={mails} onClose={closeCommandTool} />
            )}
            {outboxOpen && (
                <dialog ref={outboxDialogRef} className="db-outbox-dialog" aria-label={t('Outbox')}
                    onCancel={(event) => { event.preventDefault(); closeOutbox() }}>
                    <OutboxPanel
                        accountId={accountId}
                        networkOnline={networkOnline}
                        backendReachable={backendReachable}
                        onClose={closeOutbox}
                        onChanged={() => {
                            void refreshOutboxCounts()
                            if (accountId) void refreshStatus(accountId)
                        }}
                    />
                </dialog>
            )}
            <MailImportModal
                open={importMailOpen && !!accountId}
                accountId={accountId}
                mailboxes={folders}
                onClose={() => {
                    setImportMailOpen(false)
                    void loadFolders()
                    void loadMailsFromCache(selectedFolderRef.current)
                }}
            />
            {attachmentsOpen && (
                <dialog ref={attachmentsDialogRef} className="db-outbox-dialog db-sidebar-dialog db-sidebar-dialog--wide" aria-label={t('Attachments')}
                    onCancel={(event) => { event.preventDefault(); setAttachmentsOpen(false) }}>
                    <div className="db-sidebar-dialog__panel">
                        <div className="db-sidebar-dialog__header">
                            <h2 className="db-sidebar-dialog__title">{t('Attachments')}</h2>
                            <button type="button" className="db-sidebar-dialog__close" onClick={() => setAttachmentsOpen(false)} aria-label={t('Close')} title={t('Close')}>
                                <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                            </button>
                        </div>
                        <div className="db-sidebar-dialog__body">
                            <AttachmentsHub
                                accountId={accountId}
                                onOpenMessage={(attachment) => {
                                    setAttachmentsOpen(false)
                                    openMessageAt({ mailbox: attachment.mailbox, uid: attachment.uid, uidValidity: attachment.uid_validity })
                                }}
                            />
                        </div>
                    </div>
                </dialog>
            )}
            {waitingOpen && (
                <dialog ref={waitingDialogRef} className="db-outbox-dialog db-sidebar-dialog" aria-label={t('Waiting for reply')}
                    onCancel={(event) => { event.preventDefault(); closeWaiting() }}>
                    <div className="db-sidebar-dialog__panel">
                        <div className="db-sidebar-dialog__header">
                            <h2 className="db-sidebar-dialog__title">{t('Waiting for reply')}</h2>
                            <div className="db-sidebar-dialog__actions">
                                <span ref={setWaitingActionsTarget} className="db-sidebar-dialog__slot" />
                                <button type="button" className="db-sidebar-dialog__close" onClick={closeWaiting} aria-label={t('Close')} title={t('Close')}>
                                    <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                                </button>
                            </div>
                        </div>
                        <div className="db-sidebar-dialog__body">
                            <WaitingForPanel
                                accountId={accountId}
                                refreshKey={waitingRefreshKey}
                                actionsTarget={waitingActionsTarget}
                                onChanged={() => void refreshWaitingCounts()}
                                onOpen={(item) => {
                                    closeWaiting()
                                    openMessageAt({ mailbox: item.mailbox, uid: item.uid })
                                }}
                                onNudge={(item) => {
                                    closeWaiting()
                                    setActiveSection('mail')
                                    setFollowUpRequest({ requestedAt: Date.now(), item })
                                }}
                            />
                        </div>
                    </div>
                </dialog>
            )}
            <SubscriptionsModal
                open={subscriptionsOpen}
                accountId={accountId}
                returnFocusRef={subscriptionsReturnFocusRef}
                onClose={() => setSubscriptionsOpen(false)}
                onOpenMessage={(message) => {
                    setSubscriptionsOpen(false)
                    openMessageAt(message)
                }}
                onChanged={(changedAccountId) => {
                    if (changedAccountId !== accountIdRef.current) return
                    void loadMailsFromCache(selectedFolderRef.current)
                    void fetchMailboxCounts()
                    if (accountId) void refreshStatus(accountId)
                }}
            />
            <WorkspaceSwitcherModal open={workspacesOpen} accounts={workspaceAccounts}
                onChange={() => setWorkspaceRevision((revision) => revision + 1)}
                onClose={() => setWorkspacesOpen(false)} />
            <WorkflowTourModal open={workflowTourOpen} replay onClose={() => setWorkflowTourOpen(false)} />
            {shortcutHelpOpen && <ShortcutHelpModal onClose={() => setShortcutHelpOpen(false)} />}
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
                                        aria-label={notice.undoLabel || t('Undo')}
                                        title={notice.undoLabel || t('Undo')}
                                    >
                                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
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
                                <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                            </button>
                        </div>

                        <div className="db-advanced-search-topbar">
                            <div className="db-search db-search--advanced">
                                <input
                                    type="text"
                                    placeholder={t('Search...')}
                                    aria-label={t('Search mail')}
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
                                    <img alt="" src="/img/icons/more-choice.svg" className="svg-icon-inline" />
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
                                    <img alt="" src="/img/icons/search.svg" className="svg-icon-inline" />
                                </button>
                            </div>
                        </div>

                        <div className="db-advanced-search-form">
                            <div className="db-advanced-search-grid">
                                <div className="db-advanced-search-label" id={advancedField('scope')}>{t('Search in')}</div>
                                <div className="db-advanced-search-mailboxes" role="group" aria-labelledby={advancedField('scope')}>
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
                                                const label = folderDisplayName(t, mailbox)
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

                                <label className="db-advanced-search-label" htmlFor={advancedField('from')}>{t('From')}</label>
                                <input
                                    id={advancedField('from')}
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.from}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, from: e.target.value }))}
                                />

                                <label className="db-advanced-search-label" htmlFor={advancedField('to')}>{t('To')}</label>
                                <input
                                    id={advancedField('to')}
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.to}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, to: e.target.value }))}
                                />

                                <label className="db-advanced-search-label" htmlFor={advancedField('cc')}>{t('Cc')}</label>
                                <input
                                    id={advancedField('cc')}
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.cc}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, cc: e.target.value }))}
                                />

                                <label className="db-advanced-search-label" htmlFor={advancedField('subject')}>{t('Subject')}</label>
                                <input
                                    id={advancedField('subject')}
                                    className="db-advanced-search-input"
                                    type="text"
                                    value={advancedSearchDraft.subject}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, subject: e.target.value }))}
                                />

                                <label className="db-advanced-search-label" htmlFor={advancedField('keywords')}>{t('Keywords')}</label>
                                <input
                                    id={advancedField('keywords')}
                                    className="db-advanced-search-input"
                                    type="text"
                                    placeholder={t('from:alice AND text:"weekly report"')}
                                    value={advancedSearchDraft.keywords}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, keywords: e.target.value }))}
                                />

                                <div className="db-advanced-search-label" id={advancedField('date')}>{t('Date')}</div>
                                <div className="db-advanced-search-date-row" style={{ flexWrap: 'wrap' }} role="group" aria-labelledby={advancedField('date')}>
                                    <div className="db-advanced-search-date-field">
                                        <label className="db-advanced-search-date-caption" htmlFor={advancedField('date-start')}>{t('Start')}</label>
                                        <input
                                            id={advancedField('date-start')}
                                            className="db-advanced-search-input"
                                            type="date"
                                            value={advancedSearchDraft.dateStart}
                                            onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, dateStart: e.target.value }))}
                                        />
                                    </div>
                                    <div className="db-advanced-search-date-field">
                                        <label className="db-advanced-search-date-caption" htmlFor={advancedField('date-end')}>{t('End')}</label>
                                        <input
                                            id={advancedField('date-end')}
                                            className="db-advanced-search-input"
                                            type="date"
                                            value={advancedSearchDraft.dateEnd}
                                            onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, dateEnd: e.target.value }))}
                                        />
                                    </div>
                                    <SearchDatePresets setAdvancedSearchDraft={setAdvancedSearchDraft} />
                                </div>

                                <label className="db-advanced-search-label" htmlFor={advancedField('read-status')}>{t('Read status')}</label>
                                <select
                                    id={advancedField('read-status')}
                                    className="db-advanced-search-select"
                                    value={advancedSearchDraft.readStatus}
                                    onChange={(e) => setAdvancedSearchDraft((prev) => ({ ...prev, readStatus: e.target.value }))}
                                >
                                    <option value="all">{t('All')}</option>
                                    <option value="read">{t('Read')}</option>
                                    <option value="unread">{t('Unread')}</option>
                                </select>

                                <div className="db-advanced-search-label" aria-hidden="true">{t('Has attachments')}</div>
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
        </div>
    )
}

export default DashboardPage
