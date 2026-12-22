import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatAttachmentSize } from '../utils/composeAttachments.js'
import { getStorageSummary, purgeStorageCache } from '../utils/storageApi.js'
import './StorageCleanupCard.css'

export default function StorageCleanupCard({ accountId }) {
  return accountId ? <AccountStorageCleanupCard key={accountId} accountId={accountId} /> : null
}

function AccountStorageCleanupCard({ accountId }) {
  const { t, i18n } = useTranslation()
  const id = useId()
  // The initial usage summary and a cleanup run are tracked apart, so that
  // starting a cleanup while the summary is still loading is not ignored.
  const summaryRequest = useRef(null)
  const cleanupRequest = useRef(null)
  const [summary, setSummary] = useState(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [result, setResult] = useState(null)
  const [clearBodies, setClearBodies] = useState(false)
  const [days, setDays] = useState('30')
  const [clearAvatars, setClearAvatars] = useState(false)
  const [vacuum, setVacuum] = useState(false)

  const locale = i18n.resolvedLanguage || i18n.language
  const size = bytes => formatAttachmentSize(bytes, locale)
  const count = value => new Intl.NumberFormat(locale).format(value)

  useEffect(() => {
    const controller = new AbortController()
    summaryRequest.current = controller
    getStorageSummary(accountId, controller)
      .then(data => {
        if (!controller.signal.aborted) setSummary(data)
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true)
      })
      .finally(() => {
        if (summaryRequest.current === controller) summaryRequest.current = null
      })
    return () => {
      controller.abort()
      if (summaryRequest.current === controller) summaryRequest.current = null
      cleanupRequest.current?.abort()
      cleanupRequest.current = null
    }
  }, [accountId])

  const age = Number(days)
  const validAge = days !== '' && Number.isInteger(age) && age >= 0 && age <= 4294967295

  async function clean(event) {
    event.preventDefault()
    if (cleanupRequest.current || !(clearBodies || clearAvatars || vacuum) || (clearBodies && !validAge)) return
    // The summary is read again after the cleanup.
    summaryRequest.current?.abort()
    summaryRequest.current = null
    const controller = new AbortController()
    cleanupRequest.current = controller
    setBusy(true)
    setError(false)
    setLoadFailed(false)
    setResult(null)

    try {
      const options = { clear_avatars: clearAvatars, vacuum }
      if (clearBodies) options.clear_bodies_older_than_days = age
      const data = await purgeStorageCache(accountId, options, controller)
      if (controller.signal.aborted) return
      setResult(data)
      try {
        const updated = await getStorageSummary(accountId, controller)
        if (!controller.signal.aborted) setSummary(updated)
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true)
      }
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (cleanupRequest.current === controller) {
        cleanupRequest.current = null
        setBusy(false)
      }
    }
  }

  return (
    <section className="storage-cleanup" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{t('Mail storage')}</h2>
      {!summary && !loadFailed && <p role="status">{t('Analyzing mail storage…')}</p>}
      {loadFailed && <p role="alert">{t('Could not load mail storage usage.')}</p>}
      {summary && (
        <>
          <dl className="storage-cleanup__totals">
            <div><dt>{t('Account database')}</dt><dd>{size(summary.db_bytes)}</dd></div>
            <div><dt>{t('Shared avatar cache')}</dt><dd>{size(summary.avatar_cache_bytes)}</dd></div>
            <div><dt>{t('Cached messages')}</dt><dd>{count(summary.total_messages)}</dd></div>
            <div><dt>{t('Cached message data')}</dt><dd>{size(summary.cached_body_bytes)}</dd></div>
            <div><dt>{t('Attachments')}</dt><dd>{count(summary.total_attachments)}</dd></div>
            <div><dt>{t('Attachment size')}</dt><dd>{size(summary.attachment_bytes)}</dd></div>
          </dl>
          {summary.folders.length > 0 && (
            <details>
              <summary>{t('Storage by folder')}</summary>
              <ul className="storage-cleanup__list">
                {summary.folders.map(folder => (
                  <li key={folder.mailbox}>
                    <bdi>{folder.mailbox}</bdi>
                    <span>{t('{{count}} messages', { count: folder.message_count })} · {size(folder.estimated_bytes)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {summary.largest_messages.length > 0 && (
            <details>
              <summary>{t('Largest messages')}</summary>
              <ul className="storage-cleanup__list">
                {summary.largest_messages.map(message => (
                  <li key={JSON.stringify([message.mailbox, message.uid])}>
                    <div>
                      <bdi>{message.subject || t('(No subject)')}</bdi>
                      <div className="storage-cleanup__metadata">
                        {[message.sender, message.mailbox, message.date].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <span>{size(message.estimated_bytes)}{message.has_attachments && ` · ${t('Has attachments')}`}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      <form onSubmit={clean} aria-busy={busy}>
        <fieldset disabled={busy}>
          <legend>{t('Storage cleanup')}</legend>
          <label>
            <input type="checkbox" checked={clearBodies} onChange={event => setClearBodies(event.target.checked)} />
            {t('Clear old cached message bodies')}
          </label>
          {clearBodies && (
            <label>
              {t('Older than (days)')}
              <input type="number" min="0" max="4294967295" step="1" required value={days} onChange={event => setDays(event.target.value)} />
            </label>
          )}
          <label>
            <input type="checkbox" checked={clearAvatars} onChange={event => setClearAvatars(event.target.checked)} />
            {t('Clear shared avatar cache')}
          </label>
          <label>
            <input type="checkbox" checked={vacuum} onChange={event => setVacuum(event.target.checked)} />
            {t('Compact account database to reclaim disk space')}
          </label>
          <button type="submit" disabled={!(clearBodies || clearAvatars || vacuum) || (clearBodies && !validAge)}>
            {t('Clean up storage')}
          </button>
        </fieldset>
        <div role="status" aria-atomic="true">
          {busy && <p>{t('Cleaning up mail storage…')}</p>}
          {result && (
            <p>{t('Reclaimed {{size}} on disk. Removed message bodies ({{bodies}}) and avatar files ({{avatars}}).', {
              bodies: count(result.cleared_bodies), avatars: count(result.cleared_avatar_files), size: size(result.reclaimed_bytes),
            })}</p>
          )}
        </div>
        {error && <p role="alert">{t('Could not complete storage cleanup.')}</p>}
      </form>
    </section>
  )
}
