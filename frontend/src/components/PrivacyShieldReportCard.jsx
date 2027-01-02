import { useEffect, useId, useMemo, useState } from 'react'
import { summarizePrivacyReport } from '../utils/v010Api.js'
import { isDesktopRuntime as isDesktopBackendAvailable } from '../utils/runtime.js'
import { useTranslation } from 'react-i18next'
import {
  computePrivacyShieldSummary,
  DEFAULT_WINDOW_DAYS,
  formatPrivacyAuditExport,
  PRIVACY_WINDOW_OPTIONS,
} from '../utils/privacyShieldReport.js'
import './PrivacyShieldReportCard.css'

const RING_RADIUS = 34
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function resolveWindow(days) {
  return PRIVACY_WINDOW_OPTIONS.includes(days) ? days : DEFAULT_WINDOW_DAYS
}

function scoreLevel(summary) {
  if (summary.totalEvents === 0) return 'empty'
  if (summary.protectionScore >= 80) return 'strong'
  if (summary.protectionScore >= 50) return 'moderate'
  return 'low'
}

function scoreLevelLabel(level, t) {
  switch (level) {
    case 'strong':
      return t('Strong shield')
    case 'moderate':
      return t('Moderate shield')
    case 'low':
      return t('Attention needed')
    default:
      return t('No activity yet')
  }
}

function protectedCounts(count) {
  return { detected: count, protected: count }
}

export default function PrivacyShieldReportCard({
  useBackendApi = isDesktopBackendAvailable(),
  events = [],
  initialWindowDays = DEFAULT_WINDOW_DAYS,
  nowMs,
  onCopyAudit,
}) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const [defaultNowMs] = useState(() => Date.now())
  const [windowDays, setWindowDays] = useState(() => resolveWindow(initialWindowDays))
  const [copyStatus, setCopyStatus] = useState('')
  const [copyFailed, setCopyFailed] = useState(false)

  const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : defaultNowMs
  const locale = i18n?.resolvedLanguage || i18n?.language || undefined

  const local = useMemo(
    () => computePrivacyShieldSummary(events, windowDays, effectiveNowMs),
    [events, windowDays, effectiveNowMs],
  )

  const [remote, setRemote] = useState(null)
  useEffect(() => {
    if (!useBackendApi || !local.totalEvents) return
    const controller = new AbortController()
    const { signal } = controller
    async function sync() {
      // Send only protection counters and timestamps, never message fields or URLs.
      const samples = []
      for (const event of events) {
        const timestamp_ms = event?.timestampMs ?? event?.timestamp_ms
        if (!Number.isSafeInteger(timestamp_ms)) return
        if (timestamp_ms < local.windowStartMs || timestamp_ms > local.windowEndMs) continue
        const row = computePrivacyShieldSummary([event], windowDays, effectiveNowMs)
        if (!row.totalEvents || row.totalDeliveries) continue
        samples.push({
          timestamp_ms,
          trackers: protectedCounts(row.trackersBlocked),
          remote_images: protectedCounts(row.remoteImagesBlocked),
          exif: protectedCounts(row.exifStrippedCount),
          impersonation: protectedCounts(row.impersonationWarnings),
        })
      }
      if (!samples.length) return
      const result = await summarizePrivacyReport({ samples }, { signal })
      if (!result.ok) return
      // Rust uses the system clock. Keep historical reports on their original window.
      const now = Date.now()
      if (samples.some(({ timestamp_ms }) =>
        timestamp_ms > now || now - timestamp_ms >= windowDays * 86_400_000)) return
      const window = result.data.windows.find(entry => entry.days === windowDays)
      if (!window) return
      // Keep the local score which also accounts for encrypted deliveries.
      const value = {
        ...local,
        trackersBlocked: window.trackers.protected,
        remoteImagesBlocked: window.remote_images.protected,
        exifStrippedCount: window.exif.protected,
        impersonationWarnings: window.impersonation.protected,
      }
      if (![value.trackersBlocked, value.remoteImagesBlocked, value.exifStrippedCount,
        value.impersonationWarnings].every(Number.isSafeInteger)) return
      if (!signal.aborted) setRemote({ source: local, value })
    }
    // The synchronous report remains available on cancellation or backend errors.
    sync().catch(() => {})
    return () => controller.abort()
  }, [useBackendApi, local, events, windowDays, effectiveNowMs])
  const summary = useBackendApi && remote?.source === local ? remote.value : local

  const level = scoreLevel(summary)
  const levelLabel = scoreLevelLabel(level, t)
  const dashOffset = RING_CIRCUMFERENCE * (1 - summary.protectionScore / 100)
  const maxDomainCount = summary.topTrackerDomains[0]?.count ?? 1

  const formatNumber = (value) => value.toLocaleString(locale)

  function handleWindowChange(days) {
    setWindowDays(days)
    setCopyStatus('')
    setCopyFailed(false)
  }

  async function handleCopyAudit() {
    const exported = formatPrivacyAuditExport(summary)
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('Clipboard unavailable')
      }
      await navigator.clipboard.writeText(exported)
      setCopyFailed(false)
      setCopyStatus(t('Audit summary copied to clipboard.'))
      onCopyAudit?.(exported, summary)
    } catch {
      setCopyFailed(true)
      setCopyStatus(t('Could not copy audit summary.'))
    }
  }

  const metrics = [
    {
      key: 'trackers',
      label: t('Trackers Blocked'),
      value: summary.trackersBlocked,
      tone: 'accent',
    },
    {
      key: 'remoteImages',
      label: t('Remote Images Blocked'),
      value: summary.remoteImagesBlocked,
      tone: 'neutral',
    },
    {
      key: 'exif',
      label: t('EXIF Stripped'),
      value: summary.exifStrippedCount,
      tone: 'success',
    },
    {
      key: 'spoof',
      label: t('Spoof Alerts'),
      value: summary.impersonationWarnings,
      tone: summary.impersonationWarnings > 0 ? 'warning' : 'neutral',
    },
  ]

  return (
    <section
      className="privacy-shield-card"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-subtitle`}
    >
      <header className="privacy-shield-card__header">
        <div className="privacy-shield-card__heading">
          <div className="privacy-shield-card__title-row">
            <h2 id={`${id}-title`}>{t('Privacy & tracker shield')}</h2>
            <span className="privacy-shield-card__proof-pill">
              <svg
                className="privacy-shield-card__proof-icon"
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M8 1.5L2.75 3.75V7.75C2.75 11.05 5 13.85 8 14.75C11 13.85 13.25 11.05 13.25 7.75V3.75L8 1.5Z"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
                <path
                  d="M5.75 8.15L7.3 9.7L10.4 6.6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{t('Zero telemetry · 100% local')}</span>
            </span>
          </div>
          <p id={`${id}-subtitle`} className="privacy-shield-card__subtitle">
            {t('Computed locally inside guvercin. Nothing leaves this device.')}
          </p>
        </div>

        <div
          className="privacy-shield-card__windows"
          role="group"
          aria-label={t('Audit time window')}
        >
          {PRIVACY_WINDOW_OPTIONS.map((days) => {
            const active = windowDays === days
            return (
              <button
                key={days}
                type="button"
                className={`privacy-shield-card__window-btn${active ? ' privacy-shield-card__window-btn--active' : ''}`}
                aria-pressed={active}
                title={t('Last {{days}} days', { days })}
                onClick={() => handleWindowChange(days)}
              >
                {t('{{days}}d', { days })}
              </button>
            )
          })}
        </div>
      </header>

      <div className="privacy-shield-card__overview" data-level={level}>
        <div
          className="privacy-shield-card__score-ring-wrap"
          role="meter"
          aria-label={t('Protection score')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={summary.protectionScore}
          aria-valuetext={t('{{score}} out of 100', { score: summary.protectionScore })}
        >
          <svg
            className="privacy-shield-card__ring"
            viewBox="0 0 84 84"
            width="84"
            height="84"
            aria-hidden="true"
          >
            <circle
              className="privacy-shield-card__ring-track"
              cx="42"
              cy="42"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="7"
            />
            <circle
              className="privacy-shield-card__ring-fill"
              cx="42"
              cy="42"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="7"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 42 42)"
            />
          </svg>
          <div className="privacy-shield-card__score-value">
            <strong>
              <bdi dir="ltr">{summary.protectionScore}</bdi>
            </strong>
            <span>/100</span>
          </div>
        </div>

        <div className="privacy-shield-card__score-meta">
          <div className="privacy-shield-card__score-header">
            <span className="privacy-shield-card__score-label">{t('Protection score')}</span>
            <span className="privacy-shield-card__score-badge" data-level={level}>
              {levelLabel}
            </span>
          </div>
          <p className="privacy-shield-card__delivery-note">
            {summary.totalDeliveries > 0
              ? t('Encrypted delivery: {{pct}}%', { pct: summary.encryptedDeliveryPct })
              : t('Encrypted delivery: no samples in this window')}
          </p>
          <p className="privacy-shield-card__window-note">
            {summary.totalEvents > 0
              ? t('{{count}} local shield events recorded in the last {{days}} days.', {
                  count: formatNumber(summary.totalEvents),
                  days: windowDays,
                })
              : t('No local shield events recorded in the last {{days}} days.', { days: windowDays })}
          </p>
        </div>
      </div>

      <dl className="privacy-shield-card__metrics">
        {metrics.map((metric) => (
          <div
            key={metric.key}
            className="privacy-shield-card__tile"
            data-tone={metric.tone}
          >
            <dt>{metric.label}</dt>
            <dd>
              <bdi dir="ltr">{formatNumber(metric.value)}</bdi>
            </dd>
          </div>
        ))}
      </dl>

      <div className="privacy-shield-card__domains-section">
        <h3 id={`${id}-domains`}>{t('Top tracker domains')}</h3>
        {summary.topTrackerDomains.length === 0 ? (
          <p className="privacy-shield-card__empty">
            {t('No tracker domains blocked in this window.')}
          </p>
        ) : (
          <ol className="privacy-shield-card__domains" aria-labelledby={`${id}-domains`}>
            {summary.topTrackerDomains.map((item) => {
              const widthPct = Math.max(8, Math.round((item.count / maxDomainCount) * 100))
              return (
                <li key={item.domain} className="privacy-shield-card__domain-row">
                  <div className="privacy-shield-card__domain-head">
                    <code dir="ltr" className="privacy-shield-card__domain-name">
                      {item.domain}
                    </code>
                    <span className="privacy-shield-card__domain-count">
                      {t('{{count}} blocked', { count: formatNumber(item.count) })}
                    </span>
                  </div>
                  <div className="privacy-shield-card__domain-bar" aria-hidden="true">
                    <span
                      className="privacy-shield-card__domain-fill"
                      style={{ width: `${widthPct}%` }}
                    />
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </div>

      <footer className="privacy-shield-card__footer">
        <p className="privacy-shield-card__privacy-note">
          {t('Audit export contains aggregate counts only — no message subjects or sender addresses.')}
        </p>
        <div className="privacy-shield-card__actions">
          <button
            type="button"
            className="privacy-shield-card__copy-btn"
            onClick={handleCopyAudit}
          >
            {t('Copy Audit Summary')}
          </button>
          <span
            className={`privacy-shield-card__status${copyFailed ? ' privacy-shield-card__status--error' : ''}`}
            role="status"
            aria-live="polite"
          >
            {copyStatus}
          </span>
        </div>
      </footer>
    </section>
  )
}
