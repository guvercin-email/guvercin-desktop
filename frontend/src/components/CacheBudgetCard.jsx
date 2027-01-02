import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CACHE_BUDGETS, cacheBudgetStatus, formatCacheSize, getCacheBudget, setCacheBudget, summarizeCache,
} from '../utils/cacheBudget.js'
import './CacheBudgetCard.css'

// The caller supplies a full local snapshot and refreshes it after
// onEvictLocal({ account_id, mailbox, uid_validity, uid }) completes.
// Without a snapshot it can pass totals { totalBytes, attachmentBytes } instead.
// The card then leaves out what totals cannot tell: reclaimable space and the
// largest attachments.
export default function CacheBudgetCard({ accountId, messages, attachments, totals, onEvictLocal }) {
  if (accountId == null || accountId === '') return null
  return (
    <AccountBudget key={accountId} accountId={accountId} messages={messages}
      attachments={attachments} totals={totals} onEvictLocal={onEvictLocal} />
  )
}

function AccountBudget({ accountId, messages, attachments, totals, onEvictLocal }) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const size = value => formatCacheSize(value, i18n.resolvedLanguage || i18n.language)
  const [budget, setBudget] = useState(() => getCacheBudget(accountId))
  const [saveFailed, setSaveFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [evictionFailed, setEvictionFailed] = useState(false)
  const usage = useMemo(() => {
    if (!totals) return summarizeCache(accountId, messages, attachments)
    const attachmentBytes = Math.min(totals.totalBytes, totals.attachmentBytes)
    return { totalBytes: totals.totalBytes, attachmentBytes, messageBytes: totals.totalBytes - attachmentBytes, attachments: [] }
  }, [accountId, messages, attachments, totals])
  const { limitBytes, overBytes } = cacheBudgetStatus(usage.totalBytes, budget)
  const used = limitBytes === null
    ? t('{{size}} used locally', { size: size(usage.totalBytes) })
    : t('{{used}} of {{limit}} used locally', { used: size(usage.totalBytes), limit: size(limitBytes) })
  const largest = usage.attachments.slice(0, 5)

  function changeBudget(event) {
    const value = event.target.value
    const saved = setCacheBudget(accountId, value)
    setSaveFailed(!saved)
    if (saved) setBudget(value)
  }

  async function evict(message) {
    if (busy || !message.evictable || !onEvictLocal) return
    setBusy(true)
    setEvictionFailed(false)
    try {
      await onEvictLocal(message.identity)
    } catch {
      setEvictionFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="cache-budget" aria-labelledby={`${id}-title`}>
      <div className="cache-budget__row">
        <h2 id={`${id}-title`}>{t('Local cache budget')}</h2>
        <label>
          {t('Account limit')}
          <select value={budget} onChange={changeBudget}>
            {Object.entries(CACHE_BUDGETS).map(([key, value]) => (
              <option key={key} value={key}>{value === null ? t('Unlimited') : size(value)}</option>
            ))}
          </select>
        </label>
      </div>
      {saveFailed && <p role="alert">{t('Could not save the cache limit.')}</p>}

      <div className="cache-budget__usage">
        <div className="cache-budget__row" role="status" aria-atomic="true">
          <strong>{used}</strong>
          {overBytes > 0 && <strong>{t('{{size}} over budget', { size: size(overBytes) })}</strong>}
        </div>
        {/* Unlimited has no percentage. Show only the split of the used space. */}
        <div className="cache-budget__bar" role={limitBytes ? 'meter' : undefined}
          aria-hidden={limitBytes ? undefined : true}
          aria-labelledby={limitBytes ? `${id}-title` : undefined}
          aria-valuemin={limitBytes ? 0 : undefined} aria-valuemax={limitBytes ?? undefined}
          aria-valuenow={limitBytes ? Math.min(usage.totalBytes, limitBytes) : undefined}
          aria-valuetext={limitBytes ? used : undefined}>
          <span className="cache-budget__messages" style={{ flexGrow: usage.messageBytes }} />
          <span className="cache-budget__attachments" style={{ flexGrow: usage.attachmentBytes }} />
          <span style={{ flexGrow: Math.max(0, limitBytes - usage.totalBytes) }} />
        </div>
        <dl>
          <div>
            <dt><span className="cache-budget__messages" />{t('Message data')}</dt>
            <dd><bdi>{size(usage.messageBytes)}</bdi></dd>
          </div>
          <div>
            <dt><span className="cache-budget__attachments" />{t('Attachments')}</dt>
            <dd><bdi>{size(usage.attachmentBytes)}</bdi></dd>
          </div>
          {!totals && (
            <div>
              <dt>{t('Reclaimable locally')}</dt>
              <dd><bdi>{size(usage.reclaimableBytes)}</bdi></dd>
            </div>
          )}
        </dl>
      </div>

      {!totals && <h3>{t('Largest local attachments')}</h3>}
      {!totals && <p id={`${id}-safety`}>{t('Clears local cache only — your messages stay safe on the mail server.')}</p>}
      {totals ? null : largest.length === 0 ? <p>{t('No cached attachments.')}</p> : (
        <>
          <p id={`${id}-scope`}>{t('Evicting a copy removes the message body and all its attachments from offline access.')}</p>
          <ol aria-busy={busy}>
            {largest.map(({ key, message, filename, sizeBytes }, index) => {
              const row = `${id}-part-${index}`
              return (
                <li className="cache-budget__row" key={key}>
                  <div className="cache-budget__file">
                    <strong id={row}><bdi>{filename || t('File')}</bdi> · <bdi>{size(sizeBytes)}</bdi></strong>
                    <div id={`${row}-context`}>
                      <bdi>{message.subject || t('(No subject)')}</bdi> · <bdi>{message.identity.mailbox}</bdi>
                      {message.evictable && <> · {t('Whole message: {{size}}', { size: size(message.sizeBytes) })}</>}
                    </div>
                  </div>
                  {message.evictable ? (
                    <button type="button" id={`${row}-action`} disabled={busy || !onEvictLocal}
                      aria-labelledby={`${row}-action ${row}`}
                      aria-describedby={`${row}-context ${id}-scope ${id}-safety`}
                      onClick={() => evict(message)}>
                      {t('Evict local copy')}
                    </button>
                  ) : <span>{t('Protected local copy')}</span>}
                </li>
              )
            })}
          </ol>
        </>
      )}
      {busy && <p role="status">{t('Clearing local copy…')}</p>}
      {evictionFailed && <p role="alert">{t('Could not clear the local copy.')}</p>}
    </section>
  )
}
