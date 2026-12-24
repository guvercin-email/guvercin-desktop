import { lazy, Suspense, useEffect, useState } from 'react'
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { apiFetch, apiReady } from './utils/api'
import { invoke } from '@tauri-apps/api/core'
import PromptModal from './components/PromptModal.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import NotifyHost from './components/NotifyHost.jsx'
// Imported for its side effect: the module initialises i18next on load.
import './i18n'
import { useTranslation } from 'react-i18next'
import { hydrateAccountSession } from './utils/accountStorage.js'
import { initMailtoInbox } from './utils/mailtoInbox.js'
import { initEmlInbox } from './utils/emlInbox.js'
import { initAttachmentInbox } from './utils/attachmentInbox.js'
import { initNotifications } from './utils/notifications.js'
import { applyMailSyncInterval, getGeneralSettings } from './utils/generalSettings.js'

// Startup resolves the window or account before loading its route.
const DashboardPage = lazy(() => import('./pages/DashboardPage.jsx'))
const LoginPage = lazy(() => import('./pages/LoginPage.jsx'))
const OfflineSetupPage = lazy(() => import('./pages/OfflineSetupPage.jsx'))
const NotAuthPage = lazy(() => import('./pages/NotAuthPage.jsx'))
const AccountSelectionPage = lazy(() => import('./pages/AccountSelectionPage.jsx'))
const DetachedMailWindow = lazy(() => import('./pages/DetachedMailWindow.jsx'))
const DetachedComposeWindow = lazy(() => import('./pages/DetachedComposeWindow.jsx'))
const ThemePage = lazy(() => import('./pages/ThemePage.jsx'))
const SettingsPage = lazy(() => import('./pages/SettingsPage.jsx'))
const AccountSettingsPage = lazy(() => import('./pages/AccountSettingsPage.jsx'))

function getDetachedHint() {
  try {
    const hint = typeof window !== 'undefined' ? window.__GUV_DETACHED__ : null
    if (!hint || typeof hint !== 'object') return null
    const kind = typeof hint.kind === 'string' ? hint.kind : ''
    const label = typeof hint.label === 'string' ? hint.label : ''
    if (!kind && !label) return null
    return { kind, label }
  } catch {
    return null
  }
}

function App() {
  const { t } = useTranslation()
  const location = useLocation()
  const [windowLabel, setWindowLabel] = useState(() => getDetachedHint()?.label || '')
  const detachedHint = getDetachedHint()

  const isMailWindow = (
    detachedHint?.kind === 'mail'
    || windowLabel === 'mail'
    || windowLabel.startsWith('mail-')
    || windowLabel.startsWith('import-mail-')
  )

  const isComposeWindow = (
    detachedHint?.kind === 'compose'
    || windowLabel === 'compose'
    || windowLabel.startsWith('compose-')
  )

  // Start listening for `mailto:` and file attachment deep links as early as possible
  // so links received during a cold start are queued until the dashboard can handle them.
  // Only the main window installs the listener to avoid duplicate handling.
  useEffect(() => {
    if (isMailWindow || isComposeWindow) return
    initMailtoInbox()
    initEmlInbox()
    initAttachmentInbox()
    initNotifications()
  }, [isMailWindow, isComposeWindow])

  useEffect(() => {
    let active = true
    const detectWindowLabel = async () => {
      try {
        const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
        const label = getCurrentWebviewWindow().label
        if (active) setWindowLabel(label)
      } catch (err) {
        console.debug('[App] Could not detect Tauri window label:', err)
      }
    }
    detectWindowLabel()
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    const path = location.pathname
    const isDetachedWindow = isMailWindow || isComposeWindow

    if (!isDetachedWindow && (path === '/login' || path === '/')) {
      localStorage.removeItem('temp_account_form')
      localStorage.removeItem('temp_font')
      localStorage.removeItem('temp_theme_mode')
      localStorage.removeItem('temp_theme_name')
      localStorage.removeItem('temp_offline_config')
    }

    const tempFont = localStorage.getItem('temp_font')
    const savedFont = localStorage.getItem('font')

    const defaultFontStack = '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    const chosenFont = (tempFont || savedFont || '').trim()
    const normalizedFont = chosenFont.toLowerCase()
    const useDefaultFont = !chosenFont || normalizedFont === 'inter' || normalizedFont === 'default'
    const fontToUse = useDefaultFont ? '' : `"${chosenFont}", ${defaultFontStack}`

    if (
      path.startsWith('/dashboard')
      || isMailWindow
      || isComposeWindow
      || isDetachedWindow
    ) {
      document.body.style.padding = '0'
      document.body.style.margin = '0'
      document.body.style.overflow = 'hidden'
    } else {
      document.body.style.padding = ''
      document.body.style.margin = ''
      document.body.style.overflow = ''
    }

    document.body.style.fontFamily = fontToUse
  }, [location, windowLabel, isMailWindow, isComposeWindow])

  let content
  if (isMailWindow) {
    content = <DetachedMailWindow initialLabel={windowLabel} />
  } else if (isComposeWindow) {
    content = <DetachedComposeWindow initialLabel={windowLabel} />
  } else {
    content = (
      <Routes>
        <Route path="/" element={<StartupRouter />} />
        <Route path="/index.html" element={<Navigate to="/" replace />} />
        <Route path="/account-select" element={<AccountSelectionPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/theme" element={<ThemePage />} />
        <Route path="/offline-setup" element={<OfflineSetupPage />} />
        <Route path="/not_auth" element={<NotAuthPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/settings" element={<SettingsPageWrapper />} />
        <Route path="/account-settings" element={<AccountSettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    )
  }

  return (
    <ErrorBoundary>
      <Suspense fallback={<div className="startup-router" role="status">{t('Loading…')}</div>}>
        {content}
      </Suspense>
      <PromptModal />
      <NotifyHost />
    </ErrorBoundary>
  )
}

export default App

const STARTUP_RETRY_DELAYS = [2000, 4000, 8000, 16000]

function StartupRouter() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [failure, setFailure] = useState(null)
  const [actionError, setActionError] = useState(null)
  const [retryCycle, setRetryCycle] = useState(0)
  const isDesktop = Boolean(window.__TAURI_INTERNALS__)

  useEffect(() => {
    let active = true
    let request
    let retryTimer
    let attempts = 0

    const fetchAccounts = async () => {
      const startupError = await apiReady
      if (!active) return
      if (startupError) {
        setFailure({ detail: startupError.message, canRestart: true })
        return
      }

      const attempt = new AbortController()
      request = attempt
      const timeout = setTimeout(() => attempt.abort(), 10000)
      try {
        const response = await apiFetch('/api/auth/accounts', {
          signal: attempt.signal,
        })
        if (!response.ok) {
          const detail = await response.json().catch(() => null)
          throw new Error(detail?.message || detail?.error || `HTTP ${response.status} ${response.statusText}`.trim())
        }
        const data = await response.json()
        if (!active) return

        applyMailSyncInterval(getGeneralSettings().autoSyncInterval).catch((error) => {
          console.warn('[App] Failed to apply mail sync interval:', error)
        })
        const accounts = Array.isArray(data.accounts) ? data.accounts : []
        if (accounts.length === 0) {
          navigate('/login', { replace: true })
        } else if (accounts.length === 1) {
          hydrateAccountSession(accounts[0])
          navigate('/dashboard', { replace: true })
        } else {
          navigate('/account-select', { replace: true })
        }
      } catch (error) {
        if (!active) return
        const delay = STARTUP_RETRY_DELAYS[attempts++]
        setFailure({ detail: error?.message || String(error), timedOut: attempt.signal.aborted, delay })
        if (delay) retryTimer = setTimeout(fetchAccounts, delay)
      } finally {
        clearTimeout(timeout)
      }
    }

    void fetchAccounts()
    return () => {
      active = false
      request?.abort()
      clearTimeout(retryTimer)
    }
  }, [navigate, retryCycle])

  const retry = async () => {
    setActionError(null)
    if (failure.canRestart) {
      try {
        await invoke('restart_after_startup_failure')
      } catch (error) {
        setActionError(String(error))
      }
    } else {
      setFailure(null)
      setRetryCycle((cycle) => cycle + 1)
    }
  }

  const openLogs = async () => {
    setActionError(null)
    try {
      await invoke('open_startup_logs')
    } catch (error) {
      setActionError(String(error))
    }
  }

  return (
    <div className="startup-router">
      {failure ? (
        <>
          <div role="status">
            <p>{t('Could not load registered accounts.')}</p>
            <p className="startup-router__detail">{t('Error: {{detail}}', { detail: failure.timedOut ? t('The local backend did not respond in time.') : t(failure.detail) })}</p>
            {failure.delay && <p>{t('Retrying in {{seconds}} seconds.', { seconds: failure.delay / 1000 })}</p>}
          </div>
          {actionError && <p role="alert" className="startup-router__detail">{actionError}</p>}
          <div className="startup-router__actions">
            <button type="button" onClick={retry}>
              {failure.canRestart ? t('Restart guvercin') : t('Try again')}
            </button>
            {isDesktop && <button type="button" onClick={openLogs}>{t('Open log folder')}</button>}
            {!failure.canRestart && (
              <button type="button" onClick={() => navigate('/login', { replace: true })}>
                {t('Back to Login')}
              </button>
            )}
          </div>
        </>
      ) : <p role="status">{t('Checking registered accounts...')}</p>}
    </div>
  )
}

function SettingsPageWrapper() {
  const navigate = useNavigate()
  return <SettingsPage onClose={() => navigate(-1)} accountId={null} />
}
