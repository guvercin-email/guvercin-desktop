import { useEscapeToClose } from '../utils/useEscapeToClose.js'
import { useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  copyTextToClipboard, getUrlDomain, isAllowedPeekUrl, isProbablyTauri, openEphemeralPeekUrl,
  openExternalUrl, setDomainLinkBehavior, setLinkClickBehavior, stripTrackingParams,
} from '../utils/externalLinks.js'
import { analyzeLink } from '../utils/linkSanitizer.js'
import { notify } from '../utils/notify.js'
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

  const { url: cleanUrl, removed, preserved } = useMemo(() => analyzeLink(url), [url])
  const domain = useMemo(() => getUrlDomain(url), [url])

  if (!open) return null

  // Preview is a one-time choice, independent of both remember checkboxes.
  const peek = async () => {
    onCancel?.()
    if (!await openEphemeralPeekUrl(cleanUrl)) {
      notify.error(t('Could not open the private preview.'))
    }
  }

  const select = async (action, original = false) => {
    if (!url) return
    const target = original ? url : cleanUrl
    // The host callback still owns regular links. Dispatch the exact URL here
    // when cleaning or byte preservation changes what that callback would open.
    if (!original && target === url && (action === 'copy' || stripTrackingParams(url) === url)) {
      onSelect?.(action, remember, rememberDomain)
      return
    }

    onCancel?.()
    if (action === 'open') await openExternalUrl(target, { preserveUrl: true })
    else await copyTextToClipboard(target)
    if (original) return
    if (remember) await setLinkClickBehavior(action)
    else if (rememberDomain && domain) await setDomainLinkBehavior(domain, action)
  }

  return (
    <div className="elp-overlay" onClick={(event) => {
      if (event.target === event.currentTarget) onCancel?.()
    }}>
      <div className="elp-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="elp-title" id={titleId}>{t('What should be done with this link?')}</div>
        <div className="elp-url" dir="ltr" title={cleanUrl || ''}>{truncateMiddle(cleanUrl, 96)}</div>
        {(removed > 0 || preserved) && (
          <div className="elp-clean-note" style={{ color: 'var(--c-text-1)', overflowWrap: 'anywhere', marginBlockEnd: 12, fontSize: 13 }}>
            {preserved
              ? t('Original query kept to avoid breaking this link.')
              : t('Tracking fields removed: {{number}}', { number: removed }) + ' ' + t('This limits how sites can track your clicks.')}
          </div>
        )}
        {cleanUrl !== url && (
          <details key={url} className="elp-source">
            <summary>{t('Source')}</summary>
            <div className="elp-url" dir="ltr">{url}</div>
            <div className="elp-actions">
              <button type="button" className="elp-btn" onClick={() => select('copy', true)}>
                {t('Copy link to clipboard')}
              </button>
              <button type="button" className="elp-btn" onClick={() => select('open', true)}>
                {t('Open in browser')}
              </button>
            </div>
          </details>
        )}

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
          <button type="button" className="elp-btn" onClick={() => select('copy')}>
            {t('Copy')}
          </button>
          {isProbablyTauri() && isAllowedPeekUrl(cleanUrl) && (
            <button type="button" className="elp-btn" onClick={peek}>
              {t('Quick peek (private window)')}
            </button>
          )}
          <button type="button" className="elp-btn elp-btn-primary" onClick={() => select('open')}>
            {t('Open link')}
          </button>
        </div>
      </div>
    </div>
  )
}

