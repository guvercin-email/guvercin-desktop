import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  UPDATE_STATUS,
  checkForAppUpdate,
  discardUpdate,
  downloadAndInstallUpdate,
  formatBytes,
  getCurrentVersion,
  isUpdaterSupported,
} from '../utils/updaterApi.js'
import { getGeneralSettings, saveGeneralSettings } from '../utils/generalSettings.js'
import { RELEASES_URL } from '../utils/updater.js'
import { openExternalUrl } from '../utils/externalLinks.js'
import './UpdateCard.css'

const defaultApi = {
  isSupported: () => isUpdaterSupported(),
  getCurrentVersion: () => getCurrentVersion(),
  check: () => checkForAppUpdate(),
  install: (found, options) => downloadAndInstallUpdate(found, options),
  discard: (found) => discardUpdate(found),
  getAutoCheck: () => getGeneralSettings().autoCheckUpdates,
  // Re-read before writing so another panel's unsaved copy is not clobbered.
  setAutoCheck: (enabled) => saveGeneralSettings(null, { ...getGeneralSettings(), autoCheckUpdates: enabled }).autoCheckUpdates,
  openReleasePage: () => openExternalUrl(RELEASES_URL),
}

// Phases: idle | checking | up-to-date | available | installing | restarting
//         | check-failed | install-failed
export default function UpdateCard({ api: apiOverride }) {
  const { t } = useTranslation()
  const [api] = useState(() => ({ ...defaultApi, ...(apiOverride || {}) }))
  const [supported] = useState(() => Boolean(api.isSupported()))
  const [currentVersion, setCurrentVersion] = useState('')
  const [autoCheck, setAutoCheck] = useState(() => Boolean(api.getAutoCheck()))
  const [phase, setPhase] = useState('idle')
  const [found, setFound] = useState(null)
  const [progress, setProgress] = useState(null)
  const mountedRef = useRef(true)
  const foundRef = useRef(null)
  const installingRef = useRef(false)
  const autoLabelId = useId()
  const autoHintId = useId()

  useEffect(() => {
    mountedRef.current = true
    if (supported) {
      Promise.resolve(api.getCurrentVersion())
        .then((version) => { if (mountedRef.current) setCurrentVersion(version || '') })
        .catch(() => {})
    }
    return () => {
      mountedRef.current = false
      // Leaving the panel without installing releases the native handle.
      if (foundRef.current && !installingRef.current) void api.discard(foundRef.current)
    }
  }, [api, supported])

  const check = useCallback(async () => {
    setPhase('checking')
    setProgress(null)
    if (foundRef.current) {
      void api.discard(foundRef.current)
      foundRef.current = null
      setFound(null)
    }
    try {
      const result = await api.check()
      if (!mountedRef.current) {
        if (result?.status === UPDATE_STATUS.AVAILABLE) void api.discard(result)
        return
      }
      if (result?.status === UPDATE_STATUS.AVAILABLE) {
        foundRef.current = result
        setFound(result)
        if (result.currentVersion) setCurrentVersion(result.currentVersion)
        setPhase('available')
      } else {
        setPhase(result?.status === UPDATE_STATUS.UP_TO_DATE ? 'up-to-date' : 'idle')
      }
    } catch (error) {
      console.warn('[UpdateCard] Update check failed:', error)
      if (mountedRef.current) setPhase('check-failed')
    }
  }, [api])

  const install = useCallback(async () => {
    const target = foundRef.current
    if (!target) return
    installingRef.current = true
    setPhase('installing')
    setProgress(null)
    try {
      await api.install(target, {
        onProgress: (next) => {
          if (!mountedRef.current) return
          setProgress(next)
          if (next.finished) setPhase('restarting')
        },
      })
      if (mountedRef.current) setPhase('restarting')
    } catch (error) {
      console.error('[UpdateCard] Update install failed:', error)
      installingRef.current = false
      if (mountedRef.current) setPhase('install-failed')
    }
  }, [api])

  const toggleAutoCheck = () => {
    const next = !autoCheck
    try {
      setAutoCheck(Boolean(api.setAutoCheck(next)))
    } catch (error) {
      console.warn('[UpdateCard] Could not save the update preference:', error)
    }
  }

  const busy = phase === 'checking' || phase === 'installing' || phase === 'restarting'

  let status = null
  if (!supported) {
    status = <p className="update-card__status">{t('Updates are installed by the desktop app.')}</p>
  } else if (phase === 'checking') {
    status = <p className="update-card__status" role="status">{t('Checking for updates…')}</p>
  } else if (phase === 'up-to-date') {
    status = <p className="update-card__status update-card__status--ok" role="status">{t('guvercin is up to date.')}</p>
  } else if (phase === 'check-failed') {
    status = <p className="update-card__status update-card__status--error" role="alert">{t('Could not check for updates. Check your connection and try again.')}</p>
  } else if (phase === 'install-failed' && found) {
    status = (
      <p className="update-card__status update-card__status--error" role="alert">
        {t('guvercin {{version}} could not be installed from here. Download it from the release page.', { version: found.version })}
      </p>
    )
  } else if (phase === 'installing') {
    const label = progress?.percent != null
      ? t('Downloading update… {{percent}}%', { percent: progress.percent })
      : t('Downloading update… {{downloaded}}', { downloaded: formatBytes(progress?.downloaded ?? 0) })
    status = (
      <div className="update-card__progress" role="status">
        <span>{label}</span>
        <progress
          className="update-card__bar"
          max={100}
          value={progress?.percent ?? undefined}
          aria-label={t('Download progress')}
        />
      </div>
    )
  } else if (phase === 'restarting') {
    status = <p className="update-card__status" role="status">{t('Restarting…')}</p>
  } else if (phase === 'available' && found) {
    status = (
      <div className="update-card__available" role="status">
        <p className="update-card__status update-card__status--new">{t('guvercin {{version}} is available.', { version: found.version })}</p>
        {found.notes ? (
          <div className="update-card__notes">
            <span className="update-card__notes-title">{t('Release notes')}</span>
            <p className="update-card__notes-body">{found.notes}</p>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="update-card">
      <div className="update-card__header">
        <div className="update-card__version">
          <span className="update-card__label">{t('Current version')}</span>
          <span className="update-card__value">{currentVersion || '—'}</span>
        </div>
        {supported ? (
          <div className="update-card__actions">
            {phase === 'available' || phase === 'installing' || phase === 'restarting' ? (
              <button type="button" className="update-card__primary" onClick={() => void install()} disabled={busy}>
                {phase === 'available' ? t('Install and restart') : t('Installing…')}
              </button>
            ) : (
              <button type="button" className="update-card__primary" onClick={() => void check()} disabled={busy}>
                {t('Check for updates')}
              </button>
            )}
            {phase === 'install-failed' ? (
              <button type="button" className="update-card__secondary" onClick={() => void api.openReleasePage()}>
                {t('Open release page')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {status}

      {supported ? (
        <div className="update-card__auto">
          <div className="update-card__auto-info">
            <span className="update-card__label" id={autoLabelId}>{t('Check for updates automatically')}</span>
            <span className="update-card__hint" id={autoHintId}>{t('Look for a new release once a day. Only a small file is requested from GitHub.')}</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoCheck}
            aria-labelledby={autoLabelId}
            aria-describedby={autoHintId}
            className={`update-card__switch${autoCheck ? ' is-on' : ''}`}
            onClick={toggleAutoCheck}
          >
            <span className="update-card__knob" />
          </button>
        </div>
      ) : null}
    </div>
  )
}
