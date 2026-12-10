import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  RELEASES_URL,
  checkForUpdateAutomatically,
  dismissUpdate,
  installUpdateAndRestart,
} from '../utils/updater.js'
import { openExternalUrl } from '../utils/externalLinks.js'
import './UpdateBanner.css'

// A one-line bar at the top of the main window when a newer release exists.
export default function UpdateBanner() {
  const { t } = useTranslation()
  const [found, setFound] = useState(null)
  const [state, setState] = useState('idle') // idle | installing | failed

  useEffect(() => {
    let cancelled = false
    // Let the window settle and the first sync start before asking.
    const timer = setTimeout(() => {
      checkForUpdateAutomatically()
        .then((result) => { if (!cancelled && result) setFound(result) })
        .catch((error) => console.warn('Update check failed:', error))
    }, 8000)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [])

  if (!found) return null

  const install = async () => {
    setState('installing')
    try {
      await installUpdateAndRestart(found)
    } catch (error) {
      console.error('Update install failed:', error)
      setState('failed')
    }
  }

  const later = () => {
    dismissUpdate(found.version)
    setFound(null)
  }

  return (
    <div className="update-banner" role="status">
      <span className="update-banner__text">
        {state === 'failed'
          ? t('guvercin {{version}} could not be installed from here. Download it from the release page.', { version: found.version })
          : t('guvercin {{version}} is available.', { version: found.version })}
      </span>
      <div className="update-banner__actions">
        {state === 'failed' ? (
          <button type="button" className="update-banner__primary" onClick={() => void openExternalUrl(RELEASES_URL)}>
            {t('Open release page')}
          </button>
        ) : (
          <button type="button" className="update-banner__primary" onClick={() => void install()} disabled={state === 'installing'}>
            {state === 'installing' ? t('Installing…') : t('Install and restart')}
          </button>
        )}
        <button type="button" className="update-banner__secondary" onClick={later} disabled={state === 'installing'}>
          {t('Later')}
        </button>
      </div>
    </div>
  )
}
