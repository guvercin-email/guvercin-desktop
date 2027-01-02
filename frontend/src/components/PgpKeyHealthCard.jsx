import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { summarizeKeyring } from '../utils/v010Api.js'
import { isDesktopRuntime as isDesktopBackendAvailable } from '../utils/runtime.js'
import { useTranslation } from 'react-i18next'
import {
  buildRotationChecklist,
  summarizeKeyringHealth,
} from '../utils/pgpKeyHealth.js'
import './PgpKeyHealthCard.css'

const GRADE_LABELS = {
  strong: 'Strong',
  attention: 'Needs attention',
  critical: 'Critical',
}

const CAPABILITY_LABELS = {
  Certify: 'Certify',
  Sign: 'Sign',
  Encrypt: 'Encrypt',
  Auth: 'Auth',
}

function matchesFilter(item, filter) {
  if (filter === 'all') return true
  if (filter === 'attention') return item.needsAction
  if (filter === 'expiring') {
    return (
      item.expiryStatus === 'expired'
      || item.expiryStatus === 'expiring_soon'
      || item.issues.includes('subkey_expiring_soon')
    )
  }
  if (filter === 'revoked') return item.revoked
  return true
}

function formatShortDate(iso, language) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  try {
    return date.toLocaleDateString(language || undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

async function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text)
    return true
  }
  return false
}

// Only send assessment metadata, never armored keys or user identities.
function keyMetadata(key) {
  return {
    algorithm: key.algorithm ?? key.algo,
    bits: key.bits ?? key.keyBits ?? key.key_bits ?? key.keySize ?? key.key_size,
    selfSigHash: key.selfSigHash ?? key.self_sig_hash ?? key.selfSignatureHash
      ?? key.hashAlgorithm ?? key.hash_algorithm ?? key.digestAlgorithm ?? key.digest_algorithm,
    expiresAt: key.expiresAt ?? key.expires_at ?? key.expiration ?? key.expiry,
    revoked: key.revoked ?? key.isRevoked ?? key.is_revoked,
    revokedAt: key.revokedAt ?? key.revoked_at,
    status: key.status,
    trust: key.trust ?? key.trustLevel ?? key.trust_level,
    capabilities: key.capabilities ?? key.usage,
  }
}

export default function PgpKeyHealthCard({
  useBackendApi = isDesktopBackendAvailable(),
  keys = [],
  nowMs,
  highlight = (text) => text,
  onCopyFingerprint,
}) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const [filter, setFilter] = useState('all')
  const [expandedKeys, setExpandedKeys] = useState(() => new Set())
  const [checkedSteps, setCheckedSteps] = useState(() => new Set())
  const [copiedRowId, setCopiedRowId] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const copyTimerRef = useRef(null)

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [])

  const local = useMemo(() => summarizeKeyringHealth(keys, nowMs), [keys, nowMs])

  const [remote, setRemote] = useState(null)
  useEffect(() => {
    if (!useBackendApi || !local.total) return
    const controller = new AbortController()
    const { signal } = controller
    async function sync() {
      const keys = local.keys.map(item => ({
        ...keyMetadata(item.rawKey),
        fingerprint: item.fingerprint,
        keyId: item.keyId,
        subkeys: Array.isArray(item.rawKey.subkeys) ? item.rawKey.subkeys.filter(Boolean).map(keyMetadata) : [],
      }))
      const result = await summarizeKeyring({ keys, nowMs }, { signal })
      if (!result.ok) return
      const { counts, keys: assessed } = result.data
      if (counts?.total !== local.total || assessed.length !== local.total) return
      // Rust sorts independently. Preserve the original key for clipboard callbacks.
      const originals = new Map(local.keys.map(item => [item.fingerprint || item.keyId, item]))
      if (originals.size !== local.total) return
      const rows = assessed.map(item => {
        const original = originals.get(item.fingerprint || item.keyId)
        if (!original || !item.algorithm || !Array.isArray(item.issues) || !Array.isArray(item.capabilities)) return null
        return { ...original, ...item, displayName: original.displayName, email: original.email }
      })
      if (rows.includes(null)) return
      const value = { ...local, ...counts, keys: rows }
      if (!signal.aborted) setRemote({ source: local, value })
    }
    // The synchronous report remains available on cancellation or backend errors.
    sync().catch(() => {})
    return () => controller.abort()
  }, [useBackendApi, local, nowMs])
  const summary = useBackendApi && remote?.source === local ? remote.value : local

  const keyedEntries = useMemo(() => {
    const seen = new Map()
    return summary.keys.map((item, idx) => {
      const base = item.fingerprint || item.keyId || `key-${idx}`
      const count = seen.get(base) || 0
      seen.set(base, count + 1)
      const rowId = count === 0 ? base : `${base}-${count}`
      return { rowId, item }
    })
  }, [summary.keys])

  const expiringCount = useMemo(
    () => keyedEntries.filter(({ item }) => matchesFilter(item, 'expiring')).length,
    [keyedEntries],
  )

  const filteredEntries = useMemo(
    () => keyedEntries.filter(({ item }) => matchesFilter(item, filter)),
    [keyedEntries, filter],
  )

  const filterOptions = [
    { id: 'all', label: t('All'), count: summary.total },
    { id: 'attention', label: t('Needs Attention'), count: summary.needsAction },
    { id: 'expiring', label: t('Expiring'), count: expiringCount },
    { id: 'revoked', label: t('Revoked'), count: summary.revoked },
  ]

  function toggleChecklist(rowId) {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(rowId)) next.delete(rowId)
      else next.add(rowId)
      return next
    })
  }

  function toggleStep(stepKey) {
    setCheckedSteps((prev) => {
      const next = new Set(prev)
      if (next.has(stepKey)) next.delete(stepKey)
      else next.add(stepKey)
      return next
    })
  }

  async function handleCopyFingerprint(rowId, item) {
    if (!item.formattedFingerprint) return
    let copied
    try {
      copied = await copyTextToClipboard(item.formattedFingerprint)
    } catch {
      copied = false
    }
    if (onCopyFingerprint) {
      onCopyFingerprint(item.formattedFingerprint, item.rawKey)
      copied = true
    }
    if (copied) {
      setCopiedRowId(rowId)
      setAnnouncement(t('Copied OpenPGP fingerprint for {{name}}.', {
        name: item.displayName || item.email || t('Unnamed key'),
      }))
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopiedRowId((current) => (current === rowId ? '' : current))
      }, 2000)
    } else {
      setAnnouncement(t('Could not copy fingerprint to the clipboard.'))
    }
  }

  function renderExpiryBadge(item) {
    if (item.revoked) {
      return (
        <span className="pgp-health__badge pgp-health__badge--critical">
          {t('Revoked')}
        </span>
      )
    }
    if (item.expiryStatus === 'expired') {
      return (
        <span className="pgp-health__badge pgp-health__badge--critical">
          {t('Expired')}
        </span>
      )
    }
    if (item.expiryStatus === 'expiring_soon') {
      return (
        <span className="pgp-health__badge pgp-health__badge--attention">
          {t('Expires in {{days}}d', { days: item.daysUntilExpiry })}
        </span>
      )
    }
    if (item.expiryStatus === 'no_expiry') {
      return (
        <span className="pgp-health__badge pgp-health__badge--attention">
          {t('No expiry')}
        </span>
      )
    }
    const formatted = formatShortDate(item.expiresAt, i18n?.resolvedLanguage || i18n?.language)
    return (
      <span className="pgp-health__badge pgp-health__badge--neutral">
        {formatted ? t('Valid until {{date}}', { date: formatted }) : t('Valid')}
      </span>
    )
  }

  return (
    <section className="pgp-health" aria-labelledby={`${id}-title`}>
      <div className="pgp-health__header">
        <div className="pgp-health__heading-row">
          <h3 id={`${id}-title`} className="pgp-health__title">
            {highlight(t('OpenPGP Key Health'))}
          </h3>
          <span className="pgp-health__local-pill">
            {t('100% local')}
          </span>
        </div>
        <p className="pgp-health__desc">
          {highlight(t('guvercin checks OpenPGP algorithm strength, self-signatures, subkey capabilities, and expiration dates locally with zero network requests.'))}
        </p>
      </div>

      <dl className="pgp-health__summary" aria-label={t('Keyring health summary')}>
        <div className="pgp-health__stat">
          <dt>{t('Total keys')}</dt>
          <dd>{summary.total}</dd>
        </div>
        <div className="pgp-health__stat pgp-health__stat--strong">
          <dt>{t('Strong')}</dt>
          <dd>{summary.strong}</dd>
        </div>
        <div className="pgp-health__stat pgp-health__stat--attention">
          <dt>{t('Needs attention')}</dt>
          <dd>{summary.attention}</dd>
        </div>
        <div className="pgp-health__stat pgp-health__stat--critical">
          <dt>{t('Critical')}</dt>
          <dd>{summary.critical}</dd>
        </div>
        <div className="pgp-health__stat">
          <dt>{t('Expiring soon')}</dt>
          <dd>{summary.expiringSoon}</dd>
        </div>
        <div className="pgp-health__stat">
          <dt>{t('Revoked')}</dt>
          <dd>{summary.revoked}</dd>
        </div>
      </dl>

      <div
        className="pgp-health__filters"
        role="group"
        aria-label={t('Filter OpenPGP keys')}
      >
        {filterOptions.map((option) => {
          const active = filter === option.id
          return (
            <button
              key={option.id}
              type="button"
              className={`pgp-health__filter-pill${active ? ' pgp-health__filter-pill--active' : ''}`}
              aria-pressed={active}
              onClick={() => setFilter(option.id)}
            >
              <span>{option.label}</span>
              <span className="pgp-health__filter-count">{option.count}</span>
            </button>
          )
        })}
      </div>

      <p className="pgp-health__visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      {summary.total === 0 ? (
        <p className="pgp-health__empty">
          {t('No OpenPGP keys in your local guvercin keyring yet.')}
        </p>
      ) : filteredEntries.length === 0 ? (
        <div className="pgp-health__empty-filter">
          <p className="pgp-health__empty-text">{t('No keys match this filter.')}</p>
          <button
            type="button"
            className="pgp-health__btn"
            onClick={() => setFilter('all')}
          >
            {t('Show all keys')}
          </button>
        </div>
      ) : (
        <ul className="pgp-health__list" aria-labelledby={`${id}-title`}>
          {filteredEntries.map(({ rowId, item }, index) => {
            const panelId = `${id}-checklist-${index}`
            const name = item.displayName || item.email || t('Unnamed key')
            const isExpanded = expandedKeys.has(rowId)
            const isCopied = copiedRowId === rowId
            const checklist = isExpanded ? buildRotationChecklist(item, nowMs) : null

            return (
              <li
                key={rowId}
                className={`pgp-health__item pgp-health__item--${item.grade}`}
                data-grade={item.grade}
              >
                <div className="pgp-health__item-top">
                  <div className="pgp-health__identity">
                    <span className="pgp-health__name">{name}</span>
                    {item.email && item.displayName && (
                      <span className="pgp-health__email">{item.email}</span>
                    )}
                  </div>
                  <div className="pgp-health__status-badges">
                    <span className={`pgp-health__badge pgp-health__badge--${item.grade}`}>
                      {t(GRADE_LABELS[item.grade] || GRADE_LABELS.attention)}
                    </span>
                    {renderExpiryBadge(item)}
                  </div>
                </div>

                <div className="pgp-health__meta-badges">
                  <span
                    className={`pgp-health__chip pgp-health__chip--algo-${item.algorithm.status}`}
                  >
                    {item.algorithm.status === 'weak'
                      ? t('{{algorithm}} (Weak)', { algorithm: item.algorithm.label })
                      : item.algorithm.label}
                  </span>

                  {item.algorithm.hasWeakSelfSig && (
                    <span className="pgp-health__chip pgp-health__chip--danger">
                      {t('{{hash}} self-signature', { hash: item.algorithm.selfSigHash })}
                    </span>
                  )}

                  {item.capabilities.map((cap) => (
                    <span key={cap} className="pgp-health__chip pgp-health__chip--cap">
                      {t(CAPABILITY_LABELS[cap] || cap)}
                    </span>
                  ))}
                </div>

                {item.formattedFingerprint && (
                  <div className="pgp-health__fpr-row">
                    <code className="pgp-health__fingerprint" dir="ltr">
                      <span className="pgp-health__visually-hidden">{t('Fingerprint')}: </span>
                      {item.formattedFingerprint}
                    </code>
                    <button
                      type="button"
                      className="pgp-health__copy-btn"
                      aria-label={t('Copy fingerprint for {{name}}', { name })}
                      onClick={() => void handleCopyFingerprint(rowId, item)}
                    >
                      {isCopied ? t('Copied') : t('Copy')}
                    </button>
                  </div>
                )}

                {item.recommendations.length > 0 && (
                  <ul className="pgp-health__recommendations" aria-label={t('Recommendations')}>
                    {item.recommendations.map((rec) => (
                      <li
                        key={rec.code}
                        className={`pgp-health__rec pgp-health__rec--${rec.severity}`}
                      >
                        {t(rec.message)}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="pgp-health__footer">
                  <button
                    type="button"
                    className="pgp-health__toggle-btn"
                    aria-expanded={isExpanded}
                    aria-controls={panelId}
                    onClick={() => toggleChecklist(rowId)}
                  >
                    {isExpanded ? t('Hide rotation checklist') : t('Rotation checklist')}
                  </button>
                </div>

                {isExpanded && checklist && (
                  <div
                    id={panelId}
                    className="pgp-health__checklist"
                    role="region"
                    aria-label={t('Local rotation checklist for {{name}}', { name })}
                  >
                    <p className="pgp-health__checklist-summary">{t(checklist.summary)}</p>
                    <ol className="pgp-health__checklist-steps">
                      {checklist.steps.map((step) => {
                        const stepKey = `${rowId}:${step.id}`
                        const checked = checkedSteps.has(stepKey)
                        return (
                          <li key={step.id} className="pgp-health__step">
                            <label className="pgp-health__step-label">
                              <input
                                type="checkbox"
                                className="pgp-health__step-check"
                                checked={checked}
                                onChange={() => toggleStep(stepKey)}
                              />
                              <span className="pgp-health__step-body">
                                <span className="pgp-health__step-title">
                                  {t(step.title)}
                                  {step.optional && (
                                    <span className="pgp-health__step-optional">
                                      {t('Optional')}
                                    </span>
                                  )}
                                </span>
                                <span className="pgp-health__step-detail">{t(step.detail)}</span>
                                {step.commandHint && (
                                  <code className="pgp-health__step-cmd" dir="ltr">
                                    {step.commandHint}
                                  </code>
                                )}
                              </span>
                            </label>
                          </li>
                        )
                      })}
                    </ol>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
