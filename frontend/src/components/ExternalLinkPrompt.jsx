import { useEscapeToClose } from '../utils/useEscapeToClose.js'
import { useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getUrlDomain } from '../utils/externalLinks.js'
import './ExternalLinkPrompt.css'

function truncateMiddle(value, maxLen = 86) {
  const s = String(value || '')
  if (s.length <= maxLen) return s
  const keep = Math.max(8, Math.floor((maxLen - 3) / 2))
  return `${s.slice(0, keep)}...${s.slice(-keep)}`
}

export default function ExternalLinkPrompt({
  open,
  url,
  onCancel,
  onSelect,
}) {
  const { t } = useTranslation()
  const [remember, setRemember] = useState(false)
  const [rememberDomain, setRememberDomain] = useState(false)

  useEffect(() => {
    if (open) {
      setRemember(false)
      setRememberDomain(false)
    }
  }, [open, url])

  useEscapeToClose(onCancel, open)
  const titleId = useId()

  const urlLabel = useMemo(() => truncateMiddle(url, 96), [url])
  const domain = useMemo(() => getUrlDomain(url), [url])

  if (!open) return null

  return (
    <div className="elp-overlay" onClick={(event) => {
      if (event.target === event.currentTarget) onCancel?.()
    }}>
      <div className="elp-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="elp-title" id={titleId}>{t('What should be done with this link?')}</div>
        <div className="elp-url" dir="ltr" title={url || ''}>{urlLabel}</div>

        <div className="elp-remember-container">
          <label className="elp-remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => {
                setRemember(e.target.checked)
                if (e.target.checked) setRememberDomain(false)
              }}
            />
            {t('Remember for all links')}
          </label>

          {domain && (
            <label className="elp-remember">
              <input
                type="checkbox"
                checked={rememberDomain}
                onChange={(e) => {
                  setRememberDomain(e.target.checked)
                  if (e.target.checked) setRemember(false)
                }}
              />
              {t('Remember for this site')} ({domain})
            </label>
          )}
        </div>

        <div className="elp-actions">
          <button type="button" className="elp-btn" onClick={() => onCancel?.()}>
            {t('Cancel')}
          </button>
          <button type="button" className="elp-btn" onClick={() => onSelect?.('copy', remember, rememberDomain)}>
            {t('Copy')}
          </button>
          <button type="button" className="elp-btn elp-btn-primary" onClick={() => onSelect?.('open', remember, rememberDomain)}>
            {t('Open')}
          </button>
        </div>
      </div>
    </div>
  )
}

