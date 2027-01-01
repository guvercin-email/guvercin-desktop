import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUDIT_EXPORT_SCHEMA,
  computePrivacyShieldSummary,
  formatPrivacyAuditExport,
  sanitizeTrackerDomain,
} from './privacyShieldReport.js'

const DAY_MS = 86_400_000
const NOW = Date.UTC(2027, 0, 2, 12, 0, 0)

test('empty and malformed inputs return deterministic zeroed summary', () => {
  const empty = computePrivacyShieldSummary([], 30, NOW)
  assert.equal(empty.windowDays, 30)
  assert.equal(empty.windowStartMs, NOW - 30 * DAY_MS)
  assert.equal(empty.windowEndMs, NOW)
  assert.equal(empty.totalEvents, 0)
  assert.equal(empty.trackersBlocked, 0)
  assert.equal(empty.remoteImagesBlocked, 0)
  assert.equal(empty.exifStrippedCount, 0)
  assert.equal(empty.impersonationWarnings, 0)
  assert.equal(empty.encryptedDeliveryPct, 0)
  assert.deepEqual(empty.topTrackerDomains, [])
  assert.equal(empty.protectionScore, 0)

  const malformed = computePrivacyShieldSummary(
    [null, undefined, 'bad', [], {}, { type: 'tracker_blocked' }, { type: 'unknown', timestampMs: NOW }],
    -5,
    NOW,
  )
  assert.equal(malformed.windowDays, 30)
  assert.equal(malformed.totalEvents, 0)
  assert.equal(malformed.protectionScore, 0)
})

test('filters events strictly to [nowMs - windowDays, nowMs] inclusive', () => {
  const events = [
    // Exact lower boundary of 7d window -> included
    { type: 'tracker_blocked', domain: 'pixel.example.test', timestampMs: NOW - 7 * DAY_MS },
    // 1 ms before 7d window -> excluded in 7d, included in 30d
    { type: 'tracker_blocked', domain: 'older.example.test', timestampMs: NOW - 7 * DAY_MS - 1 },
    // Exact upper boundary -> included
    { type: 'remote_image_blocked', timestampMs: NOW },
    // Future event -> excluded
    { type: 'exif_stripped', timestampMs: NOW + 1 },
    // ISO string inside 30d window
    { type: 'exif_stripped', occurredAt: new Date(NOW - 10 * DAY_MS).toISOString(), count: 2 },
    // 45 days ago -> included only in 90d
    { type: 'impersonation_warning', timestamp: NOW - 45 * DAY_MS },
  ]

  const seven = computePrivacyShieldSummary(events, 7, NOW)
  assert.equal(seven.trackersBlocked, 1)
  assert.equal(seven.remoteImagesBlocked, 1)
  assert.equal(seven.exifStrippedCount, 0)
  assert.equal(seven.impersonationWarnings, 0)
  assert.deepEqual(seven.topTrackerDomains, [{ domain: 'pixel.example.test', count: 1 }])

  const thirty = computePrivacyShieldSummary(events, 30, NOW)
  assert.equal(thirty.trackersBlocked, 2)
  assert.equal(thirty.remoteImagesBlocked, 1)
  assert.equal(thirty.exifStrippedCount, 2)
  assert.equal(thirty.impersonationWarnings, 0)

  const ninety = computePrivacyShieldSummary(events, 90, NOW)
  assert.equal(ninety.trackersBlocked, 2)
  assert.equal(ninety.exifStrippedCount, 2)
  assert.equal(ninety.impersonationWarnings, 1)
})

test('aggregates counts, encrypted delivery percentage, and top 5 tracker domains deterministically', () => {
  const events = [
    { type: 'tracker_blocked', domain: 'ALPHA.example.test.', count: 4, timestampMs: NOW - DAY_MS },
    { type: 'tracker_blocked', url: 'https://beta.example.test/open?user=alice@example.com', count: 6, timestampMs: NOW - DAY_MS },
    { type: 'tracker_blocked', domain: 'gamma.example.test', count: 4, timestampMs: NOW - DAY_MS },
    { type: 'tracker_blocked', domain: 'delta.example.test', count: 3, timestampMs: NOW - DAY_MS },
    { type: 'tracker_blocked', domain: 'epsilon.example.test', count: 2, timestampMs: NOW - DAY_MS },
    { type: 'tracker_blocked', domain: 'zeta.example.test', count: 1, timestampMs: NOW - DAY_MS },
    // Batch domains array
    { type: 'tracker_blocked', domains: ['zeta.example.test', 'alpha.example.test'], timestampMs: NOW - DAY_MS },
    { type: 'remote_image_blocked', count: 5, timestampMs: NOW - 2 * DAY_MS },
    { type: 'exif_stripped', count: 3, timestampMs: NOW - 3 * DAY_MS },
    { type: 'spoof_alert', count: 1, timestampMs: NOW - 2 * DAY_MS },
    { type: 'encrypted_delivery', count: 9, timestampMs: NOW - DAY_MS },
    { type: 'unencrypted_delivery', count: 1, timestampMs: NOW - DAY_MS },
    { type: 'delivery', encrypted: true, count: 2, timestampMs: NOW - DAY_MS },
    { type: 'delivery', encrypted: false, count: 1, timestampMs: NOW - DAY_MS },
  ]

  const summary = computePrivacyShieldSummary(events, 30, NOW)
  assert.equal(summary.trackersBlocked, 22)
  assert.equal(summary.remoteImagesBlocked, 5)
  assert.equal(summary.exifStrippedCount, 3)
  assert.equal(summary.impersonationWarnings, 1)
  // 11 encrypted out of 13 total -> Math.round(11 / 13 * 100) = 85
  assert.equal(summary.encryptedDeliveries, 11)
  assert.equal(summary.totalDeliveries, 13)
  assert.equal(summary.encryptedDeliveryPct, 85)

  assert.deepEqual(summary.topTrackerDomains, [
    { domain: 'beta.example.test', count: 6 },
    { domain: 'alpha.example.test', count: 5 },
    { domain: 'gamma.example.test', count: 4 },
    { domain: 'delta.example.test', count: 3 },
    { domain: 'epsilon.example.test', count: 2 },
  ])
  assert.equal(summary.topTrackerDomains.length, 5)
  assert.ok(summary.protectionScore >= 0 && summary.protectionScore <= 100)
})

test('protection score reflects full protection vs unencrypted and spoof pressure', () => {
  const fullProtection = computePrivacyShieldSummary([
    { type: 'tracker_blocked', domain: 't.example.test', timestampMs: NOW - DAY_MS },
    { type: 'remote_image_blocked', timestampMs: NOW - DAY_MS },
    { type: 'exif_stripped', timestampMs: NOW - DAY_MS },
    { type: 'encrypted_delivery', count: 10, timestampMs: NOW - DAY_MS },
  ], 30, NOW)
  assert.equal(fullProtection.protectionScore, 100)

  const weakProtection = computePrivacyShieldSummary([
    { type: 'unencrypted_delivery', count: 5, timestampMs: NOW - DAY_MS },
    { type: 'impersonation_warning', count: 4, timestampMs: NOW - DAY_MS },
  ], 30, NOW)
  assert.ok(weakProtection.protectionScore >= 0 && weakProtection.protectionScore < 50)
  assert.ok(fullProtection.protectionScore > weakProtection.protectionScore)
})

test('sanitizeTrackerDomain rejects emails, paths, credentials, and invalid labels', () => {
  assert.equal(sanitizeTrackerDomain('https://CT.SendGrid.Net./wf/open?id=123'), 'ct.sendgrid.net')
  assert.equal(sanitizeTrackerDomain('//track.example.test/pixel.gif'), 'track.example.test')
  assert.equal(sanitizeTrackerDomain('alice@example.com'), null)
  assert.equal(sanitizeTrackerDomain('https://user:pass@tracker.example.test/x'), null)
  assert.equal(sanitizeTrackerDomain('localhost'), null)
  assert.equal(sanitizeTrackerDomain('not a domain'), null)
  assert.equal(sanitizeTrackerDomain('bad\ndomain.test'), null)
})

test('formatPrivacyAuditExport emits privacy-safe JSON and text with zero subjects or emails', () => {
  const summary = computePrivacyShieldSummary([
    {
      type: 'tracker_blocked',
      domain: 'pixel.example.test',
      subject: 'Confidential Salary Review',
      senderEmail: 'hr@private-company.example.com',
      timestampMs: NOW - DAY_MS,
    },
    {
      type: 'remote_image_blocked',
      subject: 'Medical Results',
      from: 'clinic@hospital.example.com',
      timestampMs: NOW - DAY_MS,
    },
    { type: 'exif_stripped', timestampMs: NOW - DAY_MS },
    { type: 'encrypted_delivery', count: 4, timestampMs: NOW - DAY_MS },
  ], 30, NOW)

  // Inject hostile/PII extra fields directly into summary to verify strict allowlist
  const pollutedSummary = {
    ...summary,
    subject: 'Top Secret Merger',
    senderEmail: 'ceo@acme.example.com',
    from: 'bob@acme.example.com',
    topTrackerDomains: [
      ...summary.topTrackerDomains,
      { domain: 'leaked@sender.example.com', count: 99 },
    ],
  }

  const jsonOutput = formatPrivacyAuditExport(pollutedSummary)
  const parsed = JSON.parse(jsonOutput)

  assert.equal(parsed.schema, AUDIT_EXPORT_SCHEMA)
  assert.equal(parsed.app, 'guvercin')
  assert.equal(parsed.localOnly, true)
  assert.equal(parsed.telemetrySent, false)
  assert.equal(parsed.windowDays, 30)
  assert.equal(parsed.protectionScore, 100)
  assert.deepEqual(parsed.metrics, {
    trackersBlocked: 1,
    remoteImagesBlocked: 1,
    exifStrippedCount: 1,
    impersonationWarnings: 0,
    encryptedDeliveryPct: 100,
  })
  assert.deepEqual(parsed.topTrackerDomains, [{ domain: 'pixel.example.test', count: 1 }])

  // Verify zero leakage of subjects, emails, or capitalized brand name
  assert.doesNotMatch(jsonOutput, /Confidential Salary Review|Medical Results|Top Secret Merger/)
  assert.doesNotMatch(jsonOutput, /@/)
  assert.doesNotMatch(jsonOutput, /Guvercin|Güvercin/)

  const textOutput = formatPrivacyAuditExport(pollutedSummary, { format: 'text' })
  assert.match(textOutput, /^guvercin privacy & tracker shield audit \(30d\)/)
  assert.match(textOutput, /100% local · zero telemetry/)
  assert.match(textOutput, /Protection score: 100\/100/)
  assert.match(textOutput, /pixel\.example\.test: 1/)
  assert.doesNotMatch(textOutput, /Top Secret Merger|@|Guvercin|Güvercin/)

  const emptyText = formatPrivacyAuditExport(computePrivacyShieldSummary([], 7, NOW), { format: 'text' })
  assert.match(emptyText, /Top tracker domains: none/)
})
