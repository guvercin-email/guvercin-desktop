import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { openExternalUrl } from '../utils/externalLinks.js'

export default function ListUnsubscribeBanner({ unsubscribe }) {
  if (!unsubscribe?.url) return null

  let url
  try {
    url = new URL(unsubscribe.url)
  } catch {
    return null
  }
  if (!['https:', 'mailto:'].includes(url.protocol) || url.username || url.password) return null

  return <UnsubscribeAction key={url.href} url={url} oneClick={url.protocol === 'https:' && unsubscribe.one_click === true} />
}

function UnsubscribeAction({ url, oneClick }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState('idle')
  const [confirming, setConfirming] = useState(false)
  const destination = url.protocol === 'https:' ? url.host : url.pathname

  async function unsubscribe() {
    if (!oneClick) {
      setConfirming(true)
      return
    }

    setStatus('pending')
    try {
      const response = await apiFetch('/api/mail/list-unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.href }),
      })
      setStatus(response.ok ? 'done' : 'error')
    } catch {
      setStatus('error')
    }
  }

  function openConfirmedUrl() {
    setConfirming(false)
    setStatus('idle')
    void openExternalUrl(url.href).catch(() => setStatus('error'))
  }

  return (
    <div className="db-list-unsubscribe">
      <span className="db-list-unsubscribe__destination">
        {confirming ? t('Open unsubscribe link?') : t('Mailing list')}
        {' · '}{destination}
      </span>
      <span role="status">
        {status === 'done' && t('Unsubscribe request accepted.')}
        {status === 'error' && t('Could not unsubscribe.')}
      </span>
      {confirming ? (
        <>
          <button className="db-advanced-search-btn db-advanced-search-btn--secondary" type="button" onClick={openConfirmedUrl}>{t('Open link')}</button>
          <button className="db-advanced-search-btn db-advanced-search-btn--secondary" type="button" onClick={() => setConfirming(false)}>{t('Cancel')}</button>
        </>
      ) : status !== 'done' && (
        <button
          className="db-advanced-search-btn db-advanced-search-btn--secondary"
          type="button"
          disabled={status === 'pending'}
          onClick={unsubscribe}
        >
          {status === 'pending' ? t('Unsubscribing…') : t('Unsubscribe')}
        </button>
      )}
    </div>
  )
}
