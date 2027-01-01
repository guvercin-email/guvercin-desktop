import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import i18n from 'i18next'
import { apiFetch } from '../utils/api.js'
import { getActiveAccountSessionId, hydrateAccountSession } from '../utils/accountStorage.js'
import { createCalmDigest, digestText } from '../utils/calmDigest.js'
import { htmlToPlainText } from '../utils/mailExportHelpers.js'
import { mailQuery } from '../utils/mailIdentity.js'
import { gateNotification, readWorkspaceState, saveWorkspaceState, visibleWorkspaceAccounts } from '../utils/workspaces.js'
import { mailNotificationText, notificationSoundName, notifyMailDigest, notifyNewMail } from '../utils/notifications.js'
import { getMailMuteUntil, getNotificationSettings, setMailMuteUntil, shouldNotifyForMail } from '../utils/notificationSettings.js'
import {
  OPEN_MAIL_DEEPLINK, aggregateUnreadCounts, createNotificationDelivery, createNotificationEngine,
  dispatchMailDeepLink, inboxBadgeCount, resolveAccountShortcutIndex, updateUnreadBadge,
} from '../utils/multiAccountNotifications.js'

const OfflineSyncContext = createContext(null)
const ACCOUNT_POLL_MS = 10_000
const INBOX_PAGE_SIZE = 50

// The arrivals that may notify right now. Choosing a workspace only narrows the
// unified inbox; an account is silent outside its workspace hours, and while
// the gatekeeper is on, everyone but VIP senders is counted for the digest.
function admitArrivals(accountId, arrivals) {
  if (!arrivals.length) return arrivals
  const initial = readWorkspaceState()
  if (!visibleWorkspaceAccounts({ ...initial, activeId: 'all' }, [accountId]).length) return []
  const settings = getNotificationSettings(accountId)
  let state = initial
  const admitted = arrivals.filter(({ mail }) => {
    // Mail that would not have notified anyway is not "held".
    if (!shouldNotifyForMail(settings, mail, undefined, accountId)) return false
    const gate = gateNotification(state, mail, settings.vipSenders)
    state = gate.state
    return !gate.hold
  })
  if (state !== initial) saveWorkspaceState(state)
  return admitted
}

async function requestAccountData(path, signal) {
  const response = await apiFetch(path, {
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

export function OfflineSyncProvider({ children }) {
  const [activeAccountId, setActiveAccountId] = useState(() => getActiveAccountSessionId())
  const [networkOnline, setNetworkOnline] = useState(() => navigator.onLine)
  const [backendReachable, setBackendReachable] = useState(true)
  const [imapReachable, setImapReachable] = useState(false)
  const [smtpReachable, setSmtpReachable] = useState(false)
  const [syncState, setSyncState] = useState('idle')
  const [queueDepth, setQueueDepth] = useState(0)
  const [retryableFailures, setRetryableFailures] = useState(0)
  const [stoppedActions, setStoppedActions] = useState(0)
  const [lastSyncAt, setLastSyncAt] = useState(null)
  const [lastError, setLastError] = useState(null)
  const [keyringBlocked, setKeyringBlocked] = useState(false)
  const [transfer, setTransfer] = useState(null)
  const [accountMail, setAccountMail] = useState({})
  const [workspaceVersion, setWorkspaceVersion] = useState(0)
  const [openedMail, setOpenedMail] = useState(null)
  const openedMailDialog = useRef(null)
  const openingMailRef = useRef(null)
  const activeAccountIdRef = useRef(activeAccountId)
  const statusRequestIdRef = useRef(0)
  const newMailListeners = useRef(new Set())
  const hasSession = Boolean(activeAccountId)

  // The only observer of new mail: it feeds the native notifications, the
  // in-app notification center and the unread counts of every account.
  useEffect(() => {
    if (!hasSession || window.__GUV_DETACHED__) return

    const controller = new AbortController()
    const { signal } = controller
    const desktop = Boolean(window.__TAURI_INTERNALS__)
    const engine = createNotificationEngine()
    let accounts = new Map()
    let discoveryPending = false
    const polling = new Set()
    let nativeActions

    const openMail = async ({ detail }) => {
      const account = accounts.get(String(detail?.accountId ?? ''))
      if (!account) return
      if (desktop) {
        await invoke('open_mail_window', {
          label: `mail-notification-${crypto.randomUUID()}`,
          mailDataJson: JSON.stringify({
            accountId: detail.accountId,
            accountEmail: account.email_address,
            mailbox: detail.mailbox,
            mail: { id: detail.uid, uid_validity: detail.uidValidity, mailbox: detail.mailbox },
            preferOffline: true,
          }),
        })
        return
      }

      openingMailRef.current?.abort()
      const openingMail = new AbortController()
      openingMailRef.current = openingMail
      const mailSignal = AbortSignal.any([signal, openingMail.signal])
      const path = `/api/offline/${encodeURIComponent(detail.accountId)}/local-content/${encodeURIComponent(detail.uid)}`
      try {
        const mail = await requestAccountData(`${path}?${mailQuery(detail.mailbox, detail.uidValidity)}`, mailSignal)
        if (!mailSignal.aborted) setOpenedMail(mail)
      } finally {
        if (openingMailRef.current === openingMail) openingMailRef.current = null
      }
    }
    const onOpenMail = (event) => {
      void openMail(event).catch((error) => {
        if (error.name !== 'AbortError') console.error('Failed to open notification message:', error)
      })
    }
    window.addEventListener(OPEN_MAIL_DEEPLINK, onOpenMail)

    const startNativeActions = async () => {
      const { onAction } = await import('@tauri-apps/plugin-notification')
      const listener = await onAction(({ actionId, notification }) => {
        if (actionId === 'tap' && !signal.aborted) dispatchMailDeepLink(notification?.extra?.guvercinMail)
      })
      if (signal.aborted) {
        await listener.unregister()
        return false
      }
      nativeActions = listener
      return true
    }
    const nativeReady = desktop ? startNativeActions().catch(() => false) : Promise.resolve(false)
    const isActive = (id) => activeAccountIdRef.current === id
    const notifyPassive = async (id, options) => {
      if (!(await nativeReady) || signal.aborted || isActive(id)) return false
      const { isPermissionGranted } = await import('@tauri-apps/plugin-notification')
      if (!(await isPermissionGranted()) || signal.aborted || isActive(id)) return false
      if (getMailMuteUntil(id)) return false
      await invoke('plugin:notification|notify', { options })
      return true
    }
    const notifyWeb = ({ title, body, sound }, open) => {
      if (signal.aborted || window.Notification?.permission !== 'granted') return false
      const notification = new window.Notification(title, { body, silent: !sound })
      notification.onclick = () => {
        window.focus()
        open?.()
        notification.close()
      }
      return true
    }
    // The active account's messages open in the main window and their banners
    // are dismissed once read; other accounts carry a link to the message.
    const deliverMessage = createNotificationDelivery({
      native: desktop ? (link, { mail, showPreview, ...options }) => (isActive(link.accountId)
        ? notifyNewMail({ ...mail, mailbox: link.mailbox }, { showPreview, sound: Boolean(options.sound) })
        : notifyPassive(link.accountId, { ...options, extra: { guvercinMail: link } })) : undefined,
      web: desktop ? undefined : (_link, options, open) => notifyWeb(options, open),
    })
    const digest = createCalmDigest({
      windowSeconds: (id) => getNotificationSettings(id).digestSeconds,
      qualifies: (id, { mail }) => shouldNotifyForMail(getNotificationSettings(id), mail, undefined, id),
      deliver: (id, messages) => {
        const { showPreview, soundMode } = getNotificationSettings(id)
        const sound = soundMode === 'none' ? undefined : notificationSoundName('mail')
        if (messages.length === 1) {
          const [{ mail, link }] = messages
          return deliverMessage(link, { ...mailNotificationText(mail, showPreview), sound, mail, showPreview })
        }
        const t = i18n.t.bind(i18n)
        const options = { ...digestText(messages, { showPreview, t }), sound }
        if (!desktop) return notifyWeb(options)
        return isActive(id) ? notifyMailDigest({ ...options, sound: Boolean(sound) }) : notifyPassive(id, options)
      },
    })

    const pollAccount = async (id) => {
      if (polling.has(id)) return
      polling.add(id)
      const account = accounts.get(id)
      const isCurrent = () => !signal.aborted && accounts.has(id)
      const path = `/api/offline/${encodeURIComponent(id)}`
      try {
        const status = await requestAccountData(`${path}/status`, signal)
        const [inbox, mailboxCounts] = await Promise.all([
          requestAccountData(`${path}/local-list?mailbox=INBOX&page=1&per_page=${INBOX_PAGE_SIZE}`, signal),
          requestAccountData(`${path}/mailbox-counts`, signal),
        ])
        if (!isCurrent()) return
        const error = status.last_error || null
        setAccountMail((previous) => ({ ...previous, [id]: { counts: mailboxCounts.counts ?? {}, error } }))
        const ready = status.sync_state !== 'syncing' && Boolean(status.last_sync_at || account?.last_sync_time)
        if (!ready) return
        const mails = inbox.mails ?? []
        const arrivals = engine.observe(id, 'INBOX', mails)
        digest.reconcile(id, mails, INBOX_PAGE_SIZE)
        digest.add(id, admitArrivals(id, arrivals))
        if (arrivals.length) {
          const entries = arrivals.map(({ mail, link }) => (
            { ...mail, accountId: id, mailbox: link.mailbox, receivedAt: Date.now() }
          ))
          for (const listener of newMailListeners.current) listener(entries)
        }
      } catch (error) {
        if (isCurrent()) {
          setAccountMail((previous) => ({
            ...previous, [id]: { ...previous[id], error: error.message },
          }))
        }
      } finally {
        polling.delete(id)
      }
    }

    const poll = async () => {
      for (const id of accounts.keys()) void pollAccount(id)
      if (discoveryPending) return
      discoveryPending = true
      try {
        const data = await requestAccountData('/api/auth/accounts', signal)
        if (signal.aborted || !Array.isArray(data.accounts)) return
        const next = new Map(data.accounts.map((account) => [String(account.account_id), account]))
        for (const id of accounts.keys()) {
          if (!next.has(id)) {
            engine.forget(id)
            digest.forget(id)
            setMailMuteUntil(id, 0)
          }
        }
        const added = [...next.keys()].filter((id) => !accounts.has(id))
        const removed = [...accounts.keys()].some((id) => !next.has(id))
        accounts = next
        if (removed) {
          setAccountMail((previous) => Object.fromEntries(Object.entries(previous).filter(([id]) => next.has(id))))
        }
        for (const id of added) void pollAccount(id)
      } catch {
        // Keep polling the known accounts when account discovery is unavailable.
      } finally {
        discoveryPending = false
      }
    }

    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.repeat || document.querySelector('dialog[open]')) return
      if (!['/dashboard', '/settings', '/account-settings'].includes(window.location.pathname)) return
      const index = resolveAccountShortcutIndex(event, accounts.size)
      if (index < 0) return
      const [id, account] = [...accounts][index]
      event.preventDefault()
      if (id === activeAccountIdRef.current) return
      hydrateAccountSession(account)
      setOpenedMail(null)
      window.history.replaceState({ ...window.history.state, usr: null }, '', '/dashboard')
      setWorkspaceVersion((version) => version + 1)
    }

    window.addEventListener('keydown', onKeyDown)
    void poll()
    const timer = setInterval(poll, ACCOUNT_POLL_MS)
    return () => {
      controller.abort()
      digest.dispose()
      clearInterval(timer)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener(OPEN_MAIL_DEEPLINK, onOpenMail)
      void nativeActions?.unregister().catch(() => {})
    }
  }, [hasSession])

  // Receives batches of newly arrived messages, tagged with their accountId.
  const subscribeNewMail = useCallback((listener) => {
    newMailListeners.current.add(listener)
    return () => newMailListeners.current.delete(listener)
  }, [])

  // The dashboard refreshes the active account's counts right after an action;
  // taking them here keeps the badge current without waiting for the next poll.
  const reportMailboxCounts = useCallback((accountId, counts) => {
    const id = String(accountId)
    if (id !== activeAccountIdRef.current) return
    setAccountMail((previous) => ({ ...previous, [id]: { ...previous[id], counts } }))
  }, [])

  const { unreadCountsByAccount, totalUnreadCount, failedAccounts } = useMemo(() => {
    const entries = hasSession ? Object.entries(accountMail) : []
    return {
      ...aggregateUnreadCounts(Object.fromEntries(entries.map(([id, state]) => [id, state.counts ?? {}]))),
      failedAccounts: Object.fromEntries(entries.filter(([, state]) => state.error).map(([id, state]) => [id, state.error])),
    }
  }, [accountMail, hasSession])

  // The only writer of the app badge.
  useEffect(() => {
    if (window.__GUV_DETACHED__) return
    const { badgeMode } = getNotificationSettings(activeAccountId)
    const counts = Object.fromEntries(Object.entries(accountMail).map(([id, state]) => [id, state.counts]))
    void updateUnreadBadge(hasSession ? inboxBadgeCount(counts, badgeMode) : 0)
  }, [accountMail, activeAccountId, hasSession])

  useEffect(() => {
    if (openedMail && openedMailDialog.current && !openedMailDialog.current.open && typeof openedMailDialog.current.showModal === 'function') {
      openedMailDialog.current.showModal()
    }
  }, [openedMail])

  useEffect(() => {
    const onOnline = () => setNetworkOnline(true)
    const onOffline = () => setNetworkOnline(false)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  useEffect(() => {
    const onSessionChanged = (event) => {
      const next = event?.detail?.accountId
      activeAccountIdRef.current = next ? next.toString() : null
      openingMailRef.current?.abort()
      if (!next) setAccountMail({})
      setOpenedMail(null)
      setImapReachable(false)
      setSmtpReachable(false)
      statusRequestIdRef.current += 1
      setSyncState('idle')
      setQueueDepth(0)
      setLastSyncAt(null)
      setRetryableFailures(0)
      setStoppedActions(0)
      setLastError(null)
      setKeyringBlocked(false)
      setTransfer(null)
      setActiveAccountId(activeAccountIdRef.current)
    }
    window.addEventListener('guvercin-account-session-changed', onSessionChanged)
    return () => window.removeEventListener('guvercin-account-session-changed', onSessionChanged)
  }, [])

  const refreshStatus = useCallback(async (accountId) => {
    if (!accountId || String(accountId) !== activeAccountIdRef.current) return null
    const requestId = ++statusRequestIdRef.current
    let blockedByKeyring = false
    try {
      const response = await apiFetch(`/api/offline/${accountId}/status`, { cache: 'no-store', signal: AbortSignal.timeout(8_000) })
      if (!response.ok) {
        blockedByKeyring = response.status === 428 || response.status === 403
        throw new Error('Status endpoint failed')
      }
      const data = await response.json()
      if (requestId !== statusRequestIdRef.current) return null
      
      setBackendReachable(prev => prev === !!data.backend_reachable ? prev : !!data.backend_reachable)
      setImapReachable(prev => prev === !!data.imap_reachable ? prev : !!data.imap_reachable)
      setSmtpReachable(prev => prev === !!data.smtp_reachable ? prev : !!data.smtp_reachable)
      setSyncState(prev => prev === (data.sync_state || 'idle') ? prev : (data.sync_state || 'idle'))
      setRetryableFailures(Number(data.retryable_failures || 0))
      setStoppedActions(Number(data.stopped_actions || 0))
      setQueueDepth(prev => prev === Number(data.queue_depth || 0) ? prev : Number(data.queue_depth || 0))
      setLastSyncAt(prev => prev === (data.last_sync_at || null) ? prev : (data.last_sync_at || null))
      setLastError(prev => prev === (data.last_error || null) ? prev : (data.last_error || null))
      setKeyringBlocked(false)
      
      setTransfer(prev => {
         const next = data.transfer || null
         if (!prev && !next) return null
         if (JSON.stringify(prev) === JSON.stringify(next)) return prev
         return next
      })

      return data
    } catch (err) {
      if (requestId !== statusRequestIdRef.current) return null
      setBackendReachable(false)
      setImapReachable(false)
      setSmtpReachable(false)
      setSyncState('offline')
      setLastError(blockedByKeyring ? null : err?.message || 'Unable to reach backend')
      setKeyringBlocked(blockedByKeyring)
      setTransfer(null)
      return null
    }
  }, [])

  const runSyncNow = useCallback(async (accountId) => {
    if (!accountId) return false
    try {
      const res = await apiFetch(`/api/offline/${accountId}/sync-now`, { method: 'POST' })
      return res.ok && (await res.json())?.status === 'ok'
    } catch {
      return false
    }
  }, [])

  const flushQueue = useCallback(async (accountId) => {
    if (!accountId) return
    try {
      await runSyncNow(accountId)
      await refreshStatus(accountId)
    } catch (err) {
      console.warn('[OfflineSyncContext] Failed to flush offline queue:', err)
    }
  }, [refreshStatus, runSyncNow])

  const attemptImapReconnect = useCallback(async (accountId) => {
    if (!accountId || !backendReachable || !networkOnline) return false
    try {
      const res = await apiFetch(`/api/mail/${accountId}/connect-stored`, { method: 'POST', cache: 'no-store' })
      if (res.ok) {
        await refreshStatus(accountId)
        return true
      }
      return false
    } catch {
      return false
    }
  }, [backendReachable, networkOnline, refreshStatus])

  useEffect(() => {
    const accountId = activeAccountId
    if (!accountId) return
    const STATUS_POLL_INTERVAL_MS = 3_000
    let inFlight = false

    const pollOnce = async () => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (inFlight) return
      inFlight = true
      try {
        await refreshStatus(accountId)
      } finally {
        inFlight = false
      }
    }

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        pollOnce()
      }
    }

    pollOnce()
    const timer = setInterval(pollOnce, STATUS_POLL_INTERVAL_MS)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
    }
  }, [activeAccountId, refreshStatus])

  useEffect(() => {
    const accountId = activeAccountId
    if (!accountId || imapReachable || !networkOnline) return

    const RECONNECT_INTERVAL_MS = 12_000
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      attemptImapReconnect(accountId)
    }, RECONNECT_INTERVAL_MS)

    return () => clearInterval(timer)
  }, [activeAccountId, imapReachable, networkOnline, attemptImapReconnect])

  const remoteMailAvailable = backendReachable && imapReachable

  const value = useMemo(
    () => ({
      networkOnline,
      backendReachable,
      imapReachable,
      smtpReachable,
      remoteMailAvailable,
      syncState,
      queueDepth,
      retryableFailures,
      stoppedActions,
      lastSyncAt,
      lastError,
      keyringBlocked,
      transfer,
      unreadCountsByAccount,
      totalUnreadCount,
      failedAccounts,
      subscribeNewMail,
      reportMailboxCounts,
      refreshStatus,
      flushQueue,
    }),
    [
      networkOnline,
      backendReachable,
      imapReachable,
      smtpReachable,
      remoteMailAvailable,
      syncState,
      queueDepth,
      retryableFailures,
      stoppedActions,
      lastSyncAt,
      lastError,
      keyringBlocked,
      transfer,
      unreadCountsByAccount,
      totalUnreadCount,
      failedAccounts,
      subscribeNewMail,
      reportMailboxCounts,
      refreshStatus,
      flushQueue,
    ],
  )

  return (
    <OfflineSyncContext.Provider value={value}>
      <Fragment key={workspaceVersion}>{children}</Fragment>
      {openedMail && (
        <dialog ref={openedMailDialog} aria-labelledby="notification-mail-subject" onClose={() => setOpenedMail(null)}>
          <form method="dialog"><button type="submit">Close</button></form>
          <h2 id="notification-mail-subject">{openedMail.subject || '(no subject)'}</h2>
          <p>{openedMail.from_name || openedMail.from_address}</p>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{openedMail.plain_body || htmlToPlainText(openedMail.html_body)}</pre>
        </dialog>
      )}
    </OfflineSyncContext.Provider>
  )
}

export function useOfflineSync() {
  const ctx = useContext(OfflineSyncContext)
  if (!ctx) {
    throw new Error('useOfflineSync must be used within OfflineSyncProvider')
  }
  return ctx
}
