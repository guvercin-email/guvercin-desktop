import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiFetch } from '../utils/api'
import { getActiveAccountSessionId } from '../utils/accountStorage.js'

const OfflineSyncContext = createContext(null)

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
  const activeAccountIdRef = useRef(activeAccountId)
  const statusRequestIdRef = useRef(0)
  const pollInFlightRef = useRef(false)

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
      statusRequestIdRef.current += 1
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
    if (!accountId || (activeAccountIdRef.current && String(accountId) !== activeAccountIdRef.current)) return null
    const requestId = ++statusRequestIdRef.current
    let blockedByKeyring = false
    try {
      const response = await apiFetch(`/api/offline/${accountId}/status`, { cache: 'no-store' })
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

    const pollOnce = async () => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (pollInFlightRef.current) return
      pollInFlightRef.current = true
      try {
        await refreshStatus(accountId)
      } finally {
        pollInFlightRef.current = false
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
      refreshStatus,
      flushQueue,
    ],
  )

  return <OfflineSyncContext.Provider value={value}>{children}</OfflineSyncContext.Provider>
}

export function useOfflineSync() {
  const ctx = useContext(OfflineSyncContext)
  if (!ctx) {
    throw new Error('useOfflineSync must be used within OfflineSyncProvider')
  }
  return ctx
}
