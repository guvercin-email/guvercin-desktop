/**
 * Local-only privacy and tracker shield aggregation helpers for guvercin.
 * Pure deterministic functions with zero network calls and zero PII exports.
 */

export const PRIVACY_WINDOW_OPTIONS = Object.freeze([7, 30, 90])
export const DEFAULT_WINDOW_DAYS = 30
export const TOP_TRACKER_LIMIT = 5
export const AUDIT_EXPORT_SCHEMA = 'guvercin-privacy-shield-audit-v1'

const MS_PER_DAY = 86_400_000
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u061c\u202a-\u202e\u2066-\u2069]/
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const MAX_SAFE_COUNTER = Number.MAX_SAFE_INTEGER

function addSafeCount(current, increment) {
  const sum = current + increment
  if (!Number.isSafeInteger(sum)) return MAX_SAFE_COUNTER
  return sum
}

const TRACKER_TYPES = new Set(['tracker_blocked', 'tracker-blocked', 'tracker'])
const REMOTE_IMAGE_TYPES = new Set([
  'remote_image_blocked',
  'remote-image-blocked',
  'remote_image',
  'image_blocked',
])
const EXIF_TYPES = new Set(['exif_stripped', 'exif-stripped', 'exif'])
const IMPERSONATION_TYPES = new Set([
  'impersonation_warning',
  'impersonation-warning',
  'spoof_alert',
  'spoof-alert',
  'sender_trust_warning',
  'impersonation',
])
const ENCRYPTED_DELIVERY_TYPES = new Set([
  'encrypted_delivery',
  'encrypted-delivery',
  'tls_delivery',
  'pgp_delivery',
  'delivery_encrypted',
])
const UNENCRYPTED_DELIVERY_TYPES = new Set([
  'unencrypted_delivery',
  'unencrypted-delivery',
  'plaintext_delivery',
  'delivery_unencrypted',
])
const GENERIC_DELIVERY_TYPES = new Set([
  'delivery',
  'message_delivery',
  'mail_delivery',
])

function normalizeWindowDays(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_WINDOW_DAYS
  }
  return Math.max(1, Math.floor(value))
}

function normalizeNowMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return Date.now()
}

function parseEventTimestampMs(event) {
  const raw = event.timestampMs
    ?? event.timestamp_ms
    ?? event.timestamp
    ?? event.occurredAt
    ?? event.occurred_at
    ?? event.createdAt
    ?? event.created_at
    ?? event.dateMs
    ?? event.date_ms
    ?? event.at

  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseCount(value, fallback = 1) {
  if (value == null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const integer = Math.floor(value)
  if (integer <= 0) return 0
  return Math.min(integer, MAX_SAFE_COUNTER)
}

/**
 * Extract a sanitized lowercase hostname from a domain or URL string.
 * Rejects email addresses and arbitrary text so personal identifiers never
 * enter aggregated tracker domain lists.
 */
export function sanitizeTrackerDomain(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512 || CONTROL_CHARS.test(trimmed)) return null

  let candidate = trimmed
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) || candidate.startsWith('//')) {
    try {
      const parsed = new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate)
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return null
      }
      candidate = parsed.hostname
    } catch {
      return null
    }
  } else {
    // Reject email-like values or strings with whitespace or schemes like javascript:
    if (candidate.includes('@') || /\s/.test(candidate)) return null
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return null
    // Strip path/query/hash and optional port if present
    candidate = candidate.split(/[/?#]/)[0].split(':')[0]
  }

  const normalized = candidate.toLowerCase().replace(/\.$/, '')
  if (!normalized || normalized.length > 253 || !normalized.includes('.')) return null

  const labels = normalized.split('.')
  if (!labels.every((label) => DOMAIN_LABEL.test(label))) return null
  return normalized
}

function extractEventDomains(event) {
  const candidates = []
  if (Array.isArray(event.domains)) {
    candidates.push(...event.domains)
  } else {
    const single = event.domain ?? event.trackerDomain ?? event.tracker_domain ?? event.host ?? event.url
    if (single != null) candidates.push(single)
  }
  const clean = []
  for (const candidate of candidates) {
    const domain = sanitizeTrackerDomain(candidate)
    if (domain) clean.push(domain)
  }
  return clean
}

function compareTrackerEntries(a, b) {
  if (b.count !== a.count) return b.count - a.count
  return a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0
}

function computeProtectionScore({
  totalEvents,
  trackersBlocked,
  remoteImagesBlocked,
  exifStrippedCount,
  impersonationWarnings,
  encryptedDeliveries,
  totalDeliveries,
}) {
  if (totalEvents === 0) return 0

  // 40 pts base for active local shield coverage within the window.
  let score = 40

  // Up to 30 pts for transport/message encryption coverage.
  if (totalDeliveries > 0) {
    score += 30 * (encryptedDeliveries / totalDeliveries)
  } else {
    // Neutral credit when no delivery transport events were recorded in the window.
    score += 20
  }

  // Up to 30 pts for active local privacy defenses triggered.
  if (trackersBlocked > 0) score += 10
  if (remoteImagesBlocked > 0) score += 10
  if (exifStrippedCount > 0) score += 10

  // Caution deduction for spoofing/impersonation pressure observed in window.
  if (impersonationWarnings > 0) {
    score -= Math.min(15, impersonationWarnings * 3)
  }

  return Math.max(0, Math.min(100, Math.round(score)))
}

/**
 * Aggregate local privacy and tracker shield events within the trailing
 * `windowDays` ending at `nowMs`. Pure and deterministic; performs zero I/O.
 */
export function computePrivacyShieldSummary(events = [], windowDays = DEFAULT_WINDOW_DAYS, nowMs = Date.now()) {
  const days = normalizeWindowDays(windowDays)
  const endMs = normalizeNowMs(nowMs)
  const startMs = endMs - days * MS_PER_DAY

  let totalEvents = 0
  let trackersBlocked = 0
  let remoteImagesBlocked = 0
  let exifStrippedCount = 0
  let impersonationWarnings = 0
  let encryptedDeliveries = 0
  let totalDeliveries = 0
  const domainCounts = new Map()

  const list = Array.isArray(events) ? events : []
  for (const event of list) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue

    const ts = parseEventTimestampMs(event)
    if (ts === null || ts < startMs || ts > endMs) continue

    const rawType = event.type ?? event.kind ?? event.category
    if (typeof rawType !== 'string') continue
    const type = rawType.trim().toLowerCase()

    if (TRACKER_TYPES.has(type)) {
      const domains = extractEventDomains(event)
      const explicitCount = event.count != null ? parseCount(event.count, 0) : null
      const increment = explicitCount !== null ? explicitCount : Math.max(1, domains.length)
      if (increment <= 0) continue

      totalEvents = addSafeCount(totalEvents, 1)
      trackersBlocked = addSafeCount(trackersBlocked, increment)

      if (domains.length === 1) {
        domainCounts.set(domains[0], addSafeCount(domainCounts.get(domains[0]) ?? 0, increment))
      } else if (domains.length > 1) {
        for (const domain of domains) {
          domainCounts.set(domain, addSafeCount(domainCounts.get(domain) ?? 0, 1))
        }
      }
      continue
    }

    if (REMOTE_IMAGE_TYPES.has(type)) {
      const increment = parseCount(event.count, 1)
      if (increment <= 0) continue
      totalEvents = addSafeCount(totalEvents, 1)
      remoteImagesBlocked = addSafeCount(remoteImagesBlocked, increment)
      continue
    }

    if (EXIF_TYPES.has(type)) {
      const increment = parseCount(event.count, 1)
      if (increment <= 0) continue
      totalEvents = addSafeCount(totalEvents, 1)
      exifStrippedCount = addSafeCount(exifStrippedCount, increment)
      continue
    }

    if (IMPERSONATION_TYPES.has(type)) {
      const increment = parseCount(event.count, 1)
      if (increment <= 0) continue
      totalEvents = addSafeCount(totalEvents, 1)
      impersonationWarnings = addSafeCount(impersonationWarnings, increment)
      continue
    }

    if (ENCRYPTED_DELIVERY_TYPES.has(type)) {
      const increment = parseCount(event.count, 1)
      if (increment <= 0) continue
      totalEvents = addSafeCount(totalEvents, 1)
      encryptedDeliveries = addSafeCount(encryptedDeliveries, increment)
      totalDeliveries = addSafeCount(totalDeliveries, increment)
      continue
    }

    if (UNENCRYPTED_DELIVERY_TYPES.has(type)) {
      const increment = parseCount(event.count, 1)
      if (increment <= 0) continue
      totalEvents = addSafeCount(totalEvents, 1)
      totalDeliveries = addSafeCount(totalDeliveries, increment)
      continue
    }

    if (GENERIC_DELIVERY_TYPES.has(type)) {
      const isEncrypted = event.encrypted === true || event.tls === true || event.pgp === true
      const isExplicitUnencrypted = event.encrypted === false
      if (!isEncrypted && !isExplicitUnencrypted) continue
      const increment = parseCount(event.count, 1)
      if (increment <= 0) continue
      totalEvents = addSafeCount(totalEvents, 1)
      totalDeliveries = addSafeCount(totalDeliveries, increment)
      if (isEncrypted) encryptedDeliveries = addSafeCount(encryptedDeliveries, increment)
    }
  }

  const encryptedDeliveryPct = totalDeliveries > 0
    ? Math.max(0, Math.min(100, Math.round((encryptedDeliveries / totalDeliveries) * 100)))
    : 0

  const topTrackerDomains = [...domainCounts.entries()]
    .map(([domain, count]) => ({ domain, count }))
    .sort(compareTrackerEntries)
    .slice(0, TOP_TRACKER_LIMIT)

  const protectionScore = computeProtectionScore({
    totalEvents,
    trackersBlocked,
    remoteImagesBlocked,
    exifStrippedCount,
    impersonationWarnings,
    encryptedDeliveries,
    totalDeliveries,
  })

  return {
    windowDays: days,
    windowStartMs: startMs,
    windowEndMs: endMs,
    totalEvents,
    trackersBlocked,
    remoteImagesBlocked,
    exifStrippedCount,
    impersonationWarnings,
    encryptedDeliveryPct,
    encryptedDeliveries,
    totalDeliveries,
    topTrackerDomains,
    protectionScore,
  }
}

function nonNegativeInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

function clampPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function buildSafeAuditPayload(summary) {
  const input = summary && typeof summary === 'object' ? summary : {}

  const domainMap = new Map()
  if (Array.isArray(input.topTrackerDomains)) {
    for (const entry of input.topTrackerDomains) {
      if (!entry || typeof entry !== 'object') continue
      const domain = sanitizeTrackerDomain(entry.domain)
      const count = nonNegativeInt(entry.count)
      if (!domain || count <= 0) continue
      domainMap.set(domain, (domainMap.get(domain) ?? 0) + count)
    }
  }

  const topTrackerDomains = [...domainMap.entries()]
    .map(([domain, count]) => ({ domain, count }))
    .sort(compareTrackerEntries)
    .slice(0, TOP_TRACKER_LIMIT)

  return {
    schema: AUDIT_EXPORT_SCHEMA,
    app: 'guvercin',
    localOnly: true,
    telemetrySent: false,
    windowDays: normalizeWindowDays(input.windowDays),
    protectionScore: clampPercent(input.protectionScore),
    metrics: {
      trackersBlocked: nonNegativeInt(input.trackersBlocked),
      remoteImagesBlocked: nonNegativeInt(input.remoteImagesBlocked),
      exifStrippedCount: nonNegativeInt(input.exifStrippedCount),
      impersonationWarnings: nonNegativeInt(input.impersonationWarnings),
      encryptedDeliveryPct: clampPercent(input.encryptedDeliveryPct),
    },
    topTrackerDomains,
  }
}

/**
 * Generate a clean, privacy-safe audit summary from an aggregated summary.
 * Strictly allowlists aggregate counts and sanitized tracker hostnames only;
 * personal subjects, sender emails, and arbitrary properties are never emitted.
 *
 * @param {object} summary - Output of computePrivacyShieldSummary()
 * @param {{ format?: 'json' | 'text' }} [options]
 * @returns {string}
 */
export function formatPrivacyAuditExport(summary, options = {}) {
  const payload = buildSafeAuditPayload(summary)
  const format = options?.format === 'text' ? 'text' : 'json'

  if (format === 'text') {
    const lines = [
      `guvercin privacy & tracker shield audit (${payload.windowDays}d)`,
      `Schema: ${payload.schema}`,
      'Proof: 100% local · zero telemetry',
      `Protection score: ${payload.protectionScore}/100`,
      `Trackers blocked: ${payload.metrics.trackersBlocked}`,
      `Remote images blocked: ${payload.metrics.remoteImagesBlocked}`,
      `EXIF stripped: ${payload.metrics.exifStrippedCount}`,
      `Spoof alerts: ${payload.metrics.impersonationWarnings}`,
      `Encrypted delivery: ${payload.metrics.encryptedDeliveryPct}%`,
    ]
    if (payload.topTrackerDomains.length > 0) {
      lines.push('Top tracker domains:')
      for (const item of payload.topTrackerDomains) {
        lines.push(`  - ${item.domain}: ${item.count}`)
      }
    } else {
      lines.push('Top tracker domains: none')
    }
    return lines.join('\n')
  }

  return JSON.stringify(payload, null, 2)
}
