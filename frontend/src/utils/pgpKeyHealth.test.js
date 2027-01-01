import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildRotationChecklist,
  evaluatePgpKeyHealth,
  EXPIRING_SOON_DAYS,
  formatPgpFingerprint,
  summarizeKeyringHealth,
} from './pgpKeyHealth.js'

const NOW = Date.parse('2026-06-15T12:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000
const V4_FPR = '51e84fbfbcd4af80090386d52ad72cca2c39f415'
const V6_FPR = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

test('formatPgpFingerprint formats 40-char V4 and 64-char V6 hex fingerprints with midpoint double-space', () => {
  assert.equal(
    formatPgpFingerprint(V4_FPR),
    '51E8 4FBF BCD4 AF80 0903  86D5 2AD7 2CCA 2C39 F415',
  )
  assert.equal(
    formatPgpFingerprint(`0x${V4_FPR.slice(0, 20)}:${V4_FPR.slice(20)}`),
    '51E8 4FBF BCD4 AF80 0903  86D5 2AD7 2CCA 2C39 F415',
  )
  assert.equal(
    formatPgpFingerprint(V6_FPR),
    '0123 4567 89AB CDEF 0123 4567 89AB CDEF  0123 4567 89AB CDEF 0123 4567 89AB CDEF',
  )
  assert.equal(formatPgpFingerprint('2ad72cca2c39f415'), '2AD7 2CCA 2C39 F415')
  assert.equal(formatPgpFingerprint(''), '')
  assert.equal(formatPgpFingerprint(null), '')
  assert.equal(formatPgpFingerprint('not-valid-hex-zzzz'), '')
})

test('evaluatePgpKeyHealth approves Ed25519, Cv25519, Ed448, and RSA >= 3072 with valid future expiry', () => {
  const futureExpiry = new Date(NOW + 180 * DAY_MS).toISOString()

  for (const [algorithm, expectedFamily] of [
    ['Ed25519', 'Ed25519'],
    ['Cv25519', 'Cv25519'],
    ['Ed448', 'Ed448'],
    ['RSA 3072', 'RSA'],
    ['RSA 4096', 'RSA'],
    ['rsa4096', 'RSA'],
  ]) {
    const result = evaluatePgpKeyHealth({
      fingerprint: V4_FPR,
      display_name: 'Ada Lovelace',
      email: 'ada@example.test',
      algorithm,
      self_sig_hash: 'SHA-256',
      expires_at: futureExpiry,
      capabilities: ['C', 'S', 'E', 'A'],
    }, NOW)

    assert.equal(result.grade, 'strong', `${algorithm} should be graded strong`)
    assert.equal(result.algorithm.status, 'strong')
    assert.equal(result.algorithm.family, expectedFamily)
    assert.equal(result.expiryStatus, 'valid')
    assert.equal(result.daysUntilExpiry, 180)
    assert.equal(result.revoked, false)
    assert.deepEqual(result.capabilities, ['Certify', 'Sign', 'Encrypt', 'Auth'])
    assert.equal(result.recommendations.length, 0)
    assert.equal(result.needsAction, false)
  }
})

test('evaluatePgpKeyHealth flags RSA < 2048, DSA, ElGamal, and SHA-1 self-signatures as weak/critical', () => {
  const futureExpiry = new Date(NOW + 120 * DAY_MS).toISOString()

  const rsa1024 = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'RSA 1024',
    expires_at: futureExpiry,
  }, NOW)
  assert.equal(rsa1024.grade, 'critical')
  assert.equal(rsa1024.algorithm.status, 'weak')
  assert.ok(rsa1024.algorithm.reasons.includes('weak_rsa_size'))

  const rsa1536 = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'RSA',
    bits: 1536,
    expires_at: futureExpiry,
  }, NOW)
  assert.equal(rsa1536.grade, 'critical')
  assert.equal(rsa1536.algorithm.status, 'weak')

  const dsa = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'DSA 2048',
    expires_at: futureExpiry,
  }, NOW)
  assert.equal(dsa.grade, 'critical')
  assert.equal(dsa.algorithm.family, 'DSA')
  assert.equal(dsa.algorithm.status, 'weak')
  assert.ok(dsa.algorithm.reasons.includes('deprecated_dsa'))

  const elgamal = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'ElGamal 2048',
    expires_at: futureExpiry,
  }, NOW)
  assert.equal(elgamal.grade, 'critical')
  assert.equal(elgamal.algorithm.family, 'ElGamal')
  assert.equal(elgamal.algorithm.status, 'weak')
  assert.ok(elgamal.algorithm.reasons.includes('deprecated_elgamal'))

  const sha1OnStrong = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    selfSigHash: 'sha1',
    expiresAt: futureExpiry,
  }, NOW)
  assert.equal(sha1OnStrong.grade, 'critical')
  assert.equal(sha1OnStrong.algorithm.status, 'weak')
  assert.equal(sha1OnStrong.algorithm.hasWeakSelfSig, true)
  assert.equal(sha1OnStrong.algorithm.selfSigHash, 'SHA-1')
  assert.ok(sha1OnStrong.recommendations.some((r) => r.code === 'weak_self_signature'))
})

test('evaluatePgpKeyHealth grades RSA 2048 as acceptable/attention and handles expiry boundaries cleanly', () => {
  const rsa2048 = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'RSA-2048',
    expires_at: new Date(NOW + 90 * DAY_MS).toISOString(),
  }, NOW)
  assert.equal(rsa2048.grade, 'attention')
  assert.equal(rsa2048.algorithm.status, 'acceptable')
  assert.ok(rsa2048.recommendations.some((r) => r.code === 'legacy_rsa_2048'))

  const expired = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: new Date(NOW - 2 * DAY_MS).toISOString(),
  }, NOW)
  assert.equal(expired.expiryStatus, 'expired')
  assert.equal(expired.grade, 'critical')
  assert.equal(expired.daysUntilExpiry, -2)

  const expiringBoundary = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: new Date(NOW + EXPIRING_SOON_DAYS * DAY_MS).toISOString(),
  }, NOW)
  assert.equal(expiringBoundary.expiryStatus, 'expiring_soon')
  assert.equal(expiringBoundary.grade, 'attention')
  assert.equal(expiringBoundary.daysUntilExpiry, 30)

  const justValid = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: new Date(NOW + (EXPIRING_SOON_DAYS + 1) * DAY_MS).toISOString(),
  }, NOW)
  assert.equal(justValid.expiryStatus, 'valid')
  assert.equal(justValid.grade, 'strong')
  assert.equal(justValid.daysUntilExpiry, 31)

  const noExpiry = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: null,
  }, NOW)
  assert.equal(noExpiry.expiryStatus, 'no_expiry')
  assert.equal(noExpiry.grade, 'attention')
  assert.equal(noExpiry.daysUntilExpiry, null)
  assert.ok(noExpiry.recommendations.some((r) => r.code === 'no_expiry_set'))
})

test('evaluatePgpKeyHealth evaluates revocation and subkey capabilities + subkey weaknesses', () => {
  const futureExpiry = new Date(NOW + 180 * DAY_MS).toISOString()

  const revoked = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: futureExpiry,
    is_revoked: true,
    revocation_reason: 'Key compromised',
  }, NOW)
  assert.equal(revoked.revoked, true)
  assert.equal(revoked.revocationReason, 'Key compromised')
  assert.equal(revoked.grade, 'critical')

  const withSubkeys = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    usage: 'SC',
    expires_at: futureExpiry,
    subkeys: [
      {
        id: 'sub-enc-expired',
        algorithm: 'Cv25519',
        capabilities: ['Encrypt'],
        expires_at: new Date(NOW - 5 * DAY_MS).toISOString(),
      },
      {
        id: 'sub-auth-expiring',
        algorithm: 'Ed25519',
        usage: 'A',
        expires_at: new Date(NOW + 10 * DAY_MS).toISOString(),
      },
    ],
  }, NOW)
  assert.deepEqual(withSubkeys.capabilities, ['Certify', 'Sign', 'Auth'])
  assert.equal(withSubkeys.grade, 'attention')
  assert.ok(withSubkeys.issues.includes('subkey_expiring_soon'))
  assert.ok(withSubkeys.issues.includes('missing_encrypt_capability'))

  const withWeakSubkey = evaluatePgpKeyHealth({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    usage: 'sc',
    expires_at: futureExpiry,
    subkeys: [
      {
        id: 'sub-elg',
        algorithm: 'ElGamal 2048',
        capabilities: ['E'],
        expires_at: futureExpiry,
      },
    ],
  }, NOW)
  assert.equal(withWeakSubkey.grade, 'critical')
  assert.ok(withWeakSubkey.issues.includes('subkey_weak_algorithm'))
})

test('summarizeKeyringHealth aggregates counts and prioritizes critical and urgent keys first', () => {
  const keys = [
    {
      fingerprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      display_name: 'Strong Key',
      algorithm: 'Ed25519',
      expires_at: new Date(NOW + 200 * DAY_MS).toISOString(),
    },
    {
      fingerprint: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      display_name: 'Expiring Later',
      algorithm: 'Ed25519',
      expires_at: new Date(NOW + 20 * DAY_MS).toISOString(),
    },
    {
      fingerprint: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
      display_name: 'Expiring Tomorrow',
      algorithm: 'Ed25519',
      expires_at: new Date(NOW + 1 * DAY_MS).toISOString(),
    },
    {
      fingerprint: 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
      display_name: 'Expired Key',
      algorithm: 'RSA 4096',
      expires_at: new Date(NOW - 3 * DAY_MS).toISOString(),
    },
    {
      fingerprint: 'EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
      display_name: 'Revoked Key',
      algorithm: 'Ed25519',
      expires_at: new Date(NOW + 100 * DAY_MS).toISOString(),
      revoked: true,
    },
  ]

  const summary = summarizeKeyringHealth(keys, NOW)
  assert.equal(summary.total, 5)
  assert.equal(summary.strong, 1)
  assert.equal(summary.attention, 2)
  assert.equal(summary.critical, 2)
  assert.equal(summary.expired, 1)
  assert.equal(summary.expiringSoon, 2)
  assert.equal(summary.revoked, 1)
  assert.equal(summary.needsAction, 4)
  assert.equal(summary.overallGrade, 'critical')

  assert.deepEqual(
    summary.keys.map((k) => k.displayName),
    ['Revoked Key', 'Expired Key', 'Expiring Tomorrow', 'Expiring Later', 'Strong Key'],
  )
  assert.equal(summary.prioritized.length, 4)
  assert.equal(summary.prioritized.at(-1).displayName, 'Expiring Later')

  const empty = summarizeKeyringHealth([], NOW)
  assert.equal(empty.total, 0)
  assert.equal(empty.overallGrade, 'empty')
  assert.deepEqual(empty.prioritized, [])
})

test('buildRotationChecklist tailors local steps to key health and keeps lowercase guvercin copy', () => {
  const expiringPlan = buildRotationChecklist({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: new Date(NOW + 12 * DAY_MS).toISOString(),
  }, NOW)
  assert.equal(expiringPlan.strategy, 'extend_or_rotate_subkey')
  assert.equal(expiringPlan.urgency, 'attention')
  assert.equal(
    expiringPlan.fingerprint,
    '51E8 4FBF BCD4 AF80 0903  86D5 2AD7 2CCA 2C39 F415',
  )
  const stepIds = expiringPlan.steps.map((s) => s.id)
  assert.ok(stepIds.includes('extend_or_add_subkey'))
  assert.ok(stepIds.includes('publish_wkd_keyserver'))
  assert.ok(stepIds.includes('revoke_if_compromised'))
  assert.ok(expiringPlan.steps.some((s) => s.title.includes('guvercin')))
  assert.equal(
    expiringPlan.steps.some((s) => /Guvercin|Güvercin/.test(`${s.title} ${s.detail}`)),
    false,
  )

  const weakPlan = buildRotationChecklist({
    fingerprint: V4_FPR,
    algorithm: 'DSA 1024',
    expires_at: new Date(NOW + 100 * DAY_MS).toISOString(),
  }, NOW)
  assert.equal(weakPlan.strategy, 'replace_key')
  assert.equal(weakPlan.urgency, 'critical')
  assert.ok(weakPlan.steps.some((s) => s.id === 'generate_ed25519'))
  const revokeStep = weakPlan.steps.find((s) => s.id === 'revoke_if_compromised')
  assert.equal(revokeStep.optional, false)

  const noExpiryPlan = buildRotationChecklist({
    fingerprint: V4_FPR,
    algorithm: 'Ed25519',
    expires_at: null,
  }, NOW)
  assert.equal(noExpiryPlan.strategy, 'set_expiry')
  assert.ok(noExpiryPlan.steps.some((s) => s.id === 'set_finite_expiry'))
})
