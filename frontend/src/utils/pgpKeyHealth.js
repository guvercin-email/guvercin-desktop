/**
 * 100% local OpenPGP key trust, algorithm, capability, and expiry health analysis
 * for guvercin. Pure and deterministic — performs zero network requests.
 */

export const EXPIRING_SOON_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
const EXPIRING_SOON_MS = EXPIRING_SOON_DAYS * DAY_MS

export const CAPABILITY_ORDER = Object.freeze(['Certify', 'Sign', 'Encrypt', 'Auth'])

const WEAK_HASH_PATTERNS = [
  /^md5$/i,
  /^sha[-_\s]?1$/i,
  /^ripemd[-_\s]?160$/i,
]

const STRONG_CURVE_FAMILIES = [
  { pattern: /\bed\s*25519\b/i, family: 'Ed25519' },
  { pattern: /\b(cv|x)\s*25519\b|\bcurve\s*25519\b/i, family: 'Cv25519' },
  { pattern: /\bed\s*448\b/i, family: 'Ed448' },
  { pattern: /\b(cv|x)\s*448\b|\bcurve\s*448\b/i, family: 'Cv448' },
]

const CAPABILITY_ALIASES = new Map([
  ['c', 'Certify'],
  ['cert', 'Certify'],
  ['certify', 'Certify'],
  ['s', 'Sign'],
  ['sign', 'Sign'],
  ['signing', 'Sign'],
  ['e', 'Encrypt'],
  ['enc', 'Encrypt'],
  ['encr', 'Encrypt'],
  ['encrypt', 'Encrypt'],
  ['encryption', 'Encrypt'],
  ['a', 'Auth'],
  ['auth', 'Auth'],
  ['authenticate', 'Auth'],
  ['authentication', 'Auth'],
])

function resolveNowMs(nowMs) {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
}

function normalizeHexFingerprint(value) {
  if (typeof value !== 'string') return ''
  const stripped = value
    .trim()
    .replace(/^0x/i, '')
    .replace(/[\s:-]+/g, '')
    .toUpperCase()
  if (!stripped || /[^0-9A-F]/.test(stripped)) return ''
  return stripped
}

/**
 * Formats 40-char V4 and 64-char V6 OpenPGP hex fingerprints into standard
 * 4-character uppercase blocks with a midpoint double-space for safe
 * out-of-band verification. Other valid hex key IDs are grouped in 4-char
 * blocks with single spaces; invalid inputs return ''.
 */
export function formatPgpFingerprint(fingerprint) {
  const hex = normalizeHexFingerprint(fingerprint)
  if (!hex) return ''

  const blocks = hex.match(/.{1,4}/g) ?? []
  if (hex.length === 40) {
    return `${blocks.slice(0, 5).join(' ')}  ${blocks.slice(5).join(' ')}`
  }
  if (hex.length === 64) {
    return `${blocks.slice(0, 8).join(' ')}  ${blocks.slice(8).join(' ')}`
  }
  return blocks.join(' ')
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '' || value === 0) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || /^(never|none|null|0)$/i.test(trimmed)) return null
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (!Number.isFinite(numeric) || numeric <= 0) return null
      return numeric < 1e11 ? numeric * 1000 : numeric
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : null
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value
  }
  return null
}

function normalizeHashAlgorithm(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const compact = trimmed.toUpperCase().replace(/[\s_]+/g, '-')
  if (/^SHA1$/.test(compact)) return 'SHA-1'
  if (/^SHA256$/.test(compact)) return 'SHA-256'
  if (/^SHA384$/.test(compact)) return 'SHA-384'
  if (/^SHA512$/.test(compact)) return 'SHA-512'
  if (/^SHA224$/.test(compact)) return 'SHA-224'
  if (/^MD5$/.test(compact)) return 'MD5'
  if (/^RIPEMD160$/.test(compact)) return 'RIPEMD-160'
  return compact
}

function isWeakHash(hash) {
  if (!hash) return false
  return WEAK_HASH_PATTERNS.some((pattern) => pattern.test(hash))
}

function parseBits(rawAlgo, explicitBits) {
  if (typeof explicitBits === 'number' && Number.isFinite(explicitBits) && explicitBits > 0) {
    return Math.round(explicitBits)
  }
  if (typeof explicitBits === 'string' && /^\d+$/.test(explicitBits.trim())) {
    const parsed = Number(explicitBits.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed)
  }
  if (typeof rawAlgo === 'string') {
    const match = rawAlgo.match(/(?:^|[^0-9])(\d{3,5})(?:$|[^0-9])/)
    if (match) {
      const parsed = Number(match[1])
      if (Number.isFinite(parsed) && parsed > 0 && parsed !== 25519 && parsed !== 448) {
        return parsed
      }
    }
  }
  return null
}

function inspectAlgorithm(rawAlgo, explicitBits, rawSelfSigHash) {
  const raw = typeof rawAlgo === 'string' ? rawAlgo.trim() : ''
  const selfSigHash = normalizeHashAlgorithm(rawSelfSigHash)
  const hasWeakSelfSig = isWeakHash(selfSigHash)
  const reasons = []

  if (hasWeakSelfSig) {
    reasons.push('weak_sha1_self_sig')
  }

  let family = 'Unknown'
  let bits = parseBits(raw, explicitBits)
  let baseStatus = 'unknown'

  for (const curve of STRONG_CURVE_FAMILIES) {
    if (curve.pattern.test(raw)) {
      family = curve.family
      bits = curve.family.includes('448') ? 448 : 255
      baseStatus = 'strong'
      break
    }
  }

  if (family === 'Unknown' && raw) {
    if (/(?:^|[^a-z])elg(?:amal)?(?:\s*[-_/]?\s*(?:e|\d+)|\b)/i.test(raw)) {
      family = 'ElGamal'
      baseStatus = 'weak'
      reasons.push('deprecated_elgamal')
    } else if (/(?:^|[^a-z])dsa(?:\s*[-_/]?\s*\d+|\b)/i.test(raw)) {
      family = 'DSA'
      baseStatus = 'weak'
      reasons.push('deprecated_dsa')
    } else if (/(?:^|[^a-z])rsa(?:\s*[-_/]?\s*\d+|\b)/i.test(raw)) {
      family = 'RSA'
      if (bits !== null && bits < 2048) {
        baseStatus = 'weak'
        reasons.push('weak_rsa_size')
      } else if (bits !== null && bits >= 3072) {
        baseStatus = 'strong'
      } else if (bits !== null && bits >= 2048) {
        baseStatus = 'acceptable'
        reasons.push('rsa_2048_legacy')
      } else {
        baseStatus = 'unknown'
        reasons.push('unknown_rsa_size')
      }
    } else if (/(?:^|[^a-z])(ecdsa|ecdh|nist\s*p-?(?:256|384|521)|p-?(?:256|384|521)|brainpool\s*p(?:256|384|512))/i.test(raw)) {
      family = /ecdh/i.test(raw) ? 'ECDH' : 'ECDSA'
      if (bits === null) {
        const curveBits = raw.match(/(256|384|512|521)/)
        if (curveBits) bits = Number(curveBits[1])
      }
      if (bits !== null && bits < 256) {
        baseStatus = 'weak'
        reasons.push('weak_ecc_size')
      } else {
        baseStatus = 'strong'
      }
    } else {
      reasons.push('unknown_algorithm')
    }
  } else if (!raw) {
    reasons.push('unknown_algorithm')
  }

  const status = hasWeakSelfSig ? 'weak' : baseStatus
  const label = family === 'RSA' && bits
    ? `RSA ${bits}`
    : family === 'DSA' && bits
      ? `DSA ${bits}`
      : family === 'ElGamal' && bits
        ? `ElGamal ${bits}`
        : raw || 'Unknown'

  return {
    raw,
    label,
    family,
    bits,
    selfSigHash,
    hasWeakSelfSig,
    status,
    reasons,
  }
}

function evaluateExpiry(expiresAtRaw, nowMs) {
  const expiresAtMs = parseTimestampMs(expiresAtRaw)
  if (expiresAtMs === null) {
    return {
      expiryStatus: 'no_expiry',
      expiresAt: null,
      expiresAtMs: null,
      daysUntilExpiry: null,
    }
  }

  const diffMs = expiresAtMs - nowMs
  const expiresAt = new Date(expiresAtMs).toISOString()

  if (diffMs <= 0) {
    return {
      expiryStatus: 'expired',
      expiresAt,
      expiresAtMs,
      daysUntilExpiry: diffMs === 0 ? 0 : Math.floor(diffMs / DAY_MS),
    }
  }

  const daysUntilExpiry = Math.ceil(diffMs / DAY_MS)
  if (diffMs <= EXPIRING_SOON_MS) {
    return {
      expiryStatus: 'expiring_soon',
      expiresAt,
      expiresAtMs,
      daysUntilExpiry,
    }
  }

  return {
    expiryStatus: 'valid',
    expiresAt,
    expiresAtMs,
    daysUntilExpiry,
  }
}

function parseCapabilities(raw) {
  const found = new Set()
  if (!raw) return []

  const addToken = (token) => {
    if (typeof token !== 'string') return
    const trimmed = token.trim()
    if (!trimmed) return
    const direct = CAPABILITY_ALIASES.get(trimmed.toLowerCase())
    if (direct) {
      found.add(direct)
      return
    }
    // Compact GnuPG capability flags such as "scEA", "SC", or "e"
    if (/^[cseaCSEA]+$/.test(trimmed)) {
      for (const ch of trimmed.toLowerCase()) {
        const mapped = CAPABILITY_ALIASES.get(ch)
        if (mapped) found.add(mapped)
      }
      return
    }
    // Delimited strings such as "Sign, Encrypt" or "S/E"
    for (const part of trimmed.split(/[\s,;/|]+/)) {
      const mapped = CAPABILITY_ALIASES.get(part.toLowerCase())
      if (mapped) found.add(mapped)
    }
  }

  if (Array.isArray(raw)) {
    for (const item of raw) addToken(item)
  } else if (typeof raw === 'string') {
    addToken(raw)
  }

  return CAPABILITY_ORDER.filter((cap) => found.has(cap))
}

function isKeyRevoked(record) {
  if (!record || typeof record !== 'object') return false
  if (record.revoked === true || record.is_revoked === true || record.isRevoked === true) {
    return true
  }
  if (parseTimestampMs(record.revokedAt ?? record.revoked_at) !== null) {
    return true
  }
  const status = String(record.status ?? record.trust ?? record.trustLevel ?? record.trust_level ?? '').toLowerCase()
  return status === 'revoked'
}

function evaluateSubkeys(rawSubkeys, nowMs) {
  if (!Array.isArray(rawSubkeys)) return []

  return rawSubkeys
    .filter((sub) => sub && typeof sub === 'object')
    .map((sub, index) => {
      const revoked = isKeyRevoked(sub)
      const expiry = evaluateExpiry(sub.expiresAt ?? sub.expires_at ?? sub.expiration ?? sub.expiry, nowMs)
      const algorithm = inspectAlgorithm(
        sub.algorithm ?? sub.algo,
        sub.bits ?? sub.key_bits ?? sub.keyBits ?? sub.key_size ?? sub.keySize,
        sub.selfSigHash ?? sub.self_sig_hash ?? sub.selfSignatureHash ?? sub.hashAlgorithm ?? sub.hash_algorithm,
      )
      const capabilities = parseCapabilities(sub.capabilities ?? sub.usage)
      const isActive = !revoked && expiry.expiryStatus !== 'expired'
      const rawId = sub.fingerprint ?? sub.keyId ?? sub.key_id ?? sub.id ?? `subkey-${index + 1}`

      return {
        id: String(rawId),
        algorithm,
        capabilities,
        expiryStatus: expiry.expiryStatus,
        expiresAt: expiry.expiresAt,
        daysUntilExpiry: expiry.daysUntilExpiry,
        revoked,
        isActive,
        isWeak: algorithm.status === 'weak',
      }
    })
}

function addRecommendation(list, seen, code, severity, message) {
  if (seen.has(code)) return
  seen.add(code)
  list.push({ code, severity, message })
}

/**
 * Evaluates a single OpenPGP key locally for cryptographic strength, expiry,
 * revocation state, and subkey capabilities.
 */
export function evaluatePgpKeyHealth(key, nowMs = Date.now()) {
  const safeKey = key && typeof key === 'object' ? key : {}
  const now = resolveNowMs(nowMs)

  const fingerprint = normalizeHexFingerprint(safeKey.fingerprint ?? safeKey.fpr ?? '')
  const formattedFingerprint = formatPgpFingerprint(fingerprint)
  const keyId = normalizeHexFingerprint(safeKey.keyId ?? safeKey.key_id ?? '') || (fingerprint ? fingerprint.slice(-16) : '')
  const displayName = String(safeKey.displayName ?? safeKey.display_name ?? safeKey.name ?? '').trim()
  const email = String(safeKey.email ?? '').trim()

  const revoked = isKeyRevoked(safeKey)
  const revokedAtMs = parseTimestampMs(safeKey.revokedAt ?? safeKey.revoked_at)
  const revokedAt = revokedAtMs !== null ? new Date(revokedAtMs).toISOString() : null
  const revocationReasonRaw = safeKey.revocationReason ?? safeKey.revocation_reason ?? safeKey.revokedReason
  const revocationReason = typeof revocationReasonRaw === 'string' && revocationReasonRaw.trim()
    ? revocationReasonRaw.trim()
    : null

  const expiry = evaluateExpiry(
    safeKey.expiresAt ?? safeKey.expires_at ?? safeKey.expiration ?? safeKey.expirationDate ?? safeKey.expiry,
    now,
  )

  const algorithm = inspectAlgorithm(
    safeKey.algorithm ?? safeKey.algo,
    safeKey.bits ?? safeKey.key_bits ?? safeKey.keyBits ?? safeKey.key_size ?? safeKey.keySize,
    safeKey.selfSigHash ?? safeKey.self_sig_hash ?? safeKey.selfSignatureHash ?? safeKey.hashAlgorithm ?? safeKey.hash_algorithm ?? safeKey.digestAlgorithm ?? safeKey.digest_algorithm,
  )

  const primaryCapabilities = parseCapabilities(safeKey.capabilities ?? safeKey.usage)
  const subkeys = evaluateSubkeys(safeKey.subkeys, now)

  const activeCapabilitySet = new Set(primaryCapabilities)
  for (const sub of subkeys) {
    if (sub.isActive) {
      for (const cap of sub.capabilities) activeCapabilitySet.add(cap)
    }
  }
  const capabilities = CAPABILITY_ORDER.filter((cap) => activeCapabilitySet.has(cap))

  const recommendations = []
  const seenCodes = new Set()
  const issues = []
  let hasCritical = false
  let hasAttention = false

  if (revoked) {
    hasCritical = true
    issues.push('revoked')
    addRecommendation(
      recommendations,
      seenCodes,
      'key_revoked',
      'critical',
      'This key has been revoked. Stop using it and import a replacement key verified out of band.',
    )
  }

  if (expiry.expiryStatus === 'expired') {
    hasCritical = true
    issues.push('expired')
    addRecommendation(
      recommendations,
      seenCodes,
      'key_expired',
      'critical',
      'This key has expired. Extend its expiration date or rotate to a new Ed25519 key.',
    )
  } else if (expiry.expiryStatus === 'expiring_soon') {
    hasAttention = true
    issues.push('expiring_soon')
    addRecommendation(
      recommendations,
      seenCodes,
      'key_expiring_soon',
      'attention',
      'This key expires within 30 days. Extend its expiration date or prepare a subkey rotation.',
    )
  } else if (expiry.expiryStatus === 'no_expiry') {
    hasAttention = true
    issues.push('no_expiry')
    addRecommendation(
      recommendations,
      seenCodes,
      'no_expiry_set',
      'attention',
      'No expiration date is set. Add an expiration date (1–2 years) to limit exposure if the key is lost.',
    )
  }

  if (algorithm.hasWeakSelfSig) {
    hasCritical = true
    issues.push('weak_self_signature')
    addRecommendation(
      recommendations,
      seenCodes,
      'weak_self_signature',
      'critical',
      'This key uses a weak self-signature digest (SHA-1/MD5). Re-sign with SHA-256 or SHA-512, or rotate to a new key.',
    )
  }

  const weakAlgoReasons = algorithm.reasons.filter((r) => r !== 'weak_sha1_self_sig')
  if (algorithm.status === 'weak' && weakAlgoReasons.length > 0) {
    hasCritical = true
    issues.push('weak_algorithm')
    addRecommendation(
      recommendations,
      seenCodes,
      'weak_algorithm',
      'critical',
      'This key uses a weak or deprecated algorithm. Generate a new Ed25519/Cv25519 or RSA 4096 key and migrate contacts.',
    )
  } else if (algorithm.status === 'acceptable') {
    hasAttention = true
    issues.push('legacy_rsa_2048')
    addRecommendation(
      recommendations,
      seenCodes,
      'legacy_rsa_2048',
      'attention',
      'RSA 2048 is acceptable today, but planning an upgrade to Ed25519/Cv25519 or RSA 3072+ is recommended.',
    )
  } else if (algorithm.status === 'unknown') {
    hasAttention = true
    issues.push('unknown_algorithm')
    addRecommendation(
      recommendations,
      seenCodes,
      'unknown_algorithm',
      'attention',
      'The key algorithm could not be verified. Inspect this key locally in GnuPG before relying on it.',
    )
  }

  // Evaluate subkey-specific issues
  const activeWeakSubkey = subkeys.find((sub) => sub.isActive && sub.isWeak)
  if (activeWeakSubkey) {
    hasCritical = true
    issues.push('subkey_weak_algorithm')
    addRecommendation(
      recommendations,
      seenCodes,
      'subkey_weak_algorithm',
      'critical',
      'An active subkey uses a weak algorithm or SHA-1 binding signature. Revoke it and create an Ed25519/Cv25519 subkey.',
    )
  }

  const expiringSoonSubkey = subkeys.find((sub) => sub.isActive && sub.expiryStatus === 'expiring_soon')
  if (expiringSoonSubkey && expiry.expiryStatus !== 'expired' && expiry.expiryStatus !== 'expiring_soon') {
    hasAttention = true
    issues.push('subkey_expiring_soon')
    addRecommendation(
      recommendations,
      seenCodes,
      'subkey_expiring_soon',
      'attention',
      'An active subkey expires within 30 days. Extend or rotate the subkey before encryption or signing stops working.',
    )
  }

  const hadEncryptSubkey = subkeys.some((sub) => sub.capabilities.includes('Encrypt'))
  if (hadEncryptSubkey && !capabilities.includes('Encrypt') && !revoked && expiry.expiryStatus !== 'expired') {
    hasAttention = true
    issues.push('missing_encrypt_capability')
    addRecommendation(
      recommendations,
      seenCodes,
      'missing_encrypt_capability',
      'attention',
      'No active encryption subkey is available. Add a Cv25519 or RSA 4096 encryption subkey to receive encrypted mail.',
    )
  }

  const grade = hasCritical ? 'critical' : hasAttention ? 'attention' : 'strong'

  // Deterministic urgency score (higher means more urgent)
  let priorityScore = 0
  if (grade === 'critical') priorityScore += 1000
  else if (grade === 'attention') priorityScore += 500
  if (revoked) priorityScore += 300
  if (expiry.expiryStatus === 'expired') priorityScore += 250
  if (algorithm.status === 'weak' || activeWeakSubkey) priorityScore += 200
  if (expiry.expiryStatus === 'expiring_soon' && expiry.daysUntilExpiry !== null) {
    priorityScore += 150 + Math.max(0, EXPIRING_SOON_DAYS - expiry.daysUntilExpiry)
  }
  if (expiringSoonSubkey && expiringSoonSubkey.daysUntilExpiry !== null) {
    priorityScore += 120 + Math.max(0, EXPIRING_SOON_DAYS - expiringSoonSubkey.daysUntilExpiry)
  }
  if (algorithm.status === 'acceptable' || algorithm.status === 'unknown') priorityScore += 60
  if (expiry.expiryStatus === 'no_expiry') priorityScore += 30

  return {
    fingerprint,
    formattedFingerprint,
    keyId,
    displayName,
    email,
    grade,
    algorithm,
    expiryStatus: expiry.expiryStatus,
    expiresAt: expiry.expiresAt,
    daysUntilExpiry: expiry.daysUntilExpiry,
    revoked,
    revokedAt,
    revocationReason,
    capabilities,
    subkeys,
    issues,
    recommendations,
    needsAction: grade !== 'strong',
    priorityScore,
    rawKey: safeKey,
  }
}

function compareEvaluatedKeys(a, b) {
  if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore
  const nameA = (a.displayName || a.email || a.fingerprint || '').toLowerCase()
  const nameB = (b.displayName || b.email || b.fingerprint || '').toLowerCase()
  if (nameA !== nameB) return nameA < nameB ? -1 : 1
  if (a.fingerprint !== b.fingerprint) return a.fingerprint < b.fingerprint ? -1 : 1
  return 0
}

/**
 * Aggregates keyring health counts and returns keys sorted with the most urgent
 * items first.
 */
export function summarizeKeyringHealth(keys, nowMs = Date.now()) {
  const now = resolveNowMs(nowMs)
  const list = Array.isArray(keys) ? keys.filter((item) => item && typeof item === 'object') : []

  const evaluated = list.map((key) => evaluatePgpKeyHealth(key, now)).sort(compareEvaluatedKeys)

  let strong = 0
  let attention = 0
  let critical = 0
  let expired = 0
  let expiringSoon = 0
  let revoked = 0
  let weakAlgorithm = 0
  let noExpiry = 0

  for (const item of evaluated) {
    if (item.grade === 'strong') strong += 1
    else if (item.grade === 'attention') attention += 1
    else if (item.grade === 'critical') critical += 1

    if (item.expiryStatus === 'expired') expired += 1
    else if (item.expiryStatus === 'expiring_soon') expiringSoon += 1
    else if (item.expiryStatus === 'no_expiry') noExpiry += 1

    if (item.revoked) revoked += 1
    if (item.algorithm.status === 'weak' || item.issues.includes('subkey_weak_algorithm')) {
      weakAlgorithm += 1
    }
  }

  const total = evaluated.length
  const needsAction = attention + critical
  const overallGrade = total === 0
    ? 'empty'
    : critical > 0
      ? 'critical'
      : attention > 0
        ? 'attention'
        : 'strong'

  const counts = {
    total,
    strong,
    attention,
    critical,
    expired,
    expiringSoon,
    revoked,
    weakAlgorithm,
    noExpiry,
    needsAction,
  }

  return {
    ...counts,
    counts,
    overallGrade,
    keys: evaluated,
    prioritized: evaluated.filter((item) => item.needsAction),
  }
}

function isEvaluatedKeyHealth(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.grade === 'string'
    && value.algorithm
    && typeof value.algorithm === 'object'
    && typeof value.expiryStatus === 'string',
  )
}

/**
 * Generates a step-by-step local OpenPGP key rotation checklist tailored to the
 * key's algorithm, expiry, and revocation status.
 */
export function buildRotationChecklist(key, nowMs = Date.now()) {
  const health = isEvaluatedKeyHealth(key) ? key : evaluatePgpKeyHealth(key, nowMs)
  const safeFpr = health.fingerprint || '<FINGERPRINT>'
  const formattedFingerprint = health.formattedFingerprint || ''

  const hasWeakPrimary = health.algorithm.status === 'weak'
  const isLegacyPrimary = health.algorithm.status === 'acceptable'
  const needsFullReplacement = health.revoked || hasWeakPrimary
  const isExpiringOrExpired = health.expiryStatus === 'expired' || health.expiryStatus === 'expiring_soon'

  let strategy = 'routine_rotation'
  let urgency = 'routine'
  let summary = 'Key is healthy. Use this local checklist for periodic subkey rotation or backup checks.'

  if (needsFullReplacement) {
    strategy = 'replace_key'
    urgency = 'critical'
    summary = health.revoked
      ? 'This key is revoked. Generate a fresh Ed25519/Cv25519 key pair locally and publish it to replace the revoked key.'
      : 'This key uses a weak algorithm or SHA-1 self-signature. Replace it with a new Ed25519/Cv25519 key pair rather than extending it.'
  } else if (isExpiringOrExpired) {
    strategy = 'extend_or_rotate_subkey'
    urgency = health.expiryStatus === 'expired' ? 'critical' : 'attention'
    summary = 'Choose between extending the current expiry date (if your private key remains secure) or adding a fresh Ed25519/Cv25519 subkey.'
  } else if (isLegacyPrimary) {
    strategy = 'upgrade_algorithm'
    urgency = 'attention'
    summary = 'Plan a clean transition from RSA 2048 to an Ed25519/Cv25519 primary key with a 1–2 year expiration date.'
  } else if (health.expiryStatus === 'no_expiry') {
    strategy = 'set_expiry'
    urgency = 'attention'
    summary = 'Set a 1–2 year expiration date locally so the key automatically expires if you ever lose access to it.'
  }

  const steps = []

  // Step 1: Local offline backup
  steps.push({
    id: 'backup_local',
    title: 'Back up your local keyring and revocation certificate',
    detail: 'Export an encrypted offline backup of your secret key and revocation certificate before editing keys locally.',
    commandHint: `gpg --export-secret-keys --armor ${safeFpr} > key-backup.asc`,
    optional: false,
  })

  // Step 2: Strategy-specific primary / subkey action
  if (strategy === 'replace_key' || strategy === 'upgrade_algorithm') {
    steps.push({
      id: 'generate_ed25519',
      title: 'Generate a new Ed25519 primary key and Cv25519 encryption subkey',
      detail: 'Create a modern Ed25519 key pair with a 2-year expiration date and SHA-256/SHA-512 self-signatures in your local GnuPG keyring.',
      commandHint: 'gpg --quick-generate-key "Your Name <you@example.com>" ed25519 default 2y',
      optional: false,
    })
  } else if (strategy === 'extend_or_rotate_subkey') {
    steps.push({
      id: 'extend_or_add_subkey',
      title: 'Extend key expiry or generate a new Ed25519 subkey',
      detail: 'If your private key has not been exposed, extend expiry by 1–2 years. For stronger hygiene, add a new Ed25519 signing subkey and Cv25519 encryption subkey instead.',
      commandHint: `gpg --quick-set-expire ${safeFpr} 2y  # or: gpg --quick-add-key ${safeFpr} ed25519 sign 2y`,
      optional: false,
    })
  } else if (strategy === 'set_expiry') {
    steps.push({
      id: 'set_finite_expiry',
      title: 'Set a 1–2 year expiration date on the key and active subkeys',
      detail: 'Assign a finite expiry locally so correspondents stop trusting the key automatically if the secret material is lost.',
      commandHint: `gpg --quick-set-expire ${safeFpr} 2y`,
      optional: false,
    })
  } else {
    steps.push({
      id: 'rotate_subkey',
      title: 'Add a fresh Ed25519 signing or Cv25519 encryption subkey',
      detail: 'Keep your Certify primary key offline and rotate day-to-day signing/encryption subkeys on a regular schedule.',
      commandHint: `gpg --quick-add-key ${safeFpr} ed25519 sign 1y`,
      optional: true,
    })
  }

  // Step 3: Import updated public key into guvercin
  steps.push({
    id: 'import_guvercin',
    title: 'Import the updated public key into guvercin',
    detail: 'Export the ASCII-armored public key locally and import it in guvercin Settings so encrypted mail uses the refreshed key immediately.',
    commandHint: `gpg --export --armor ${safeFpr} > public-key.asc`,
    optional: false,
  })

  // Step 4: Publish to WKD / keyserver
  steps.push({
    id: 'publish_wkd_keyserver',
    title: 'Publish the updated public key to WKD and an OpenPGP keyserver',
    detail: 'Upload your updated public key to your domain Web Key Directory (WKD) and/or your preferred OpenPGP keyserver so correspondents discover the new expiry or subkey.',
    commandHint: `gpg --send-keys ${safeFpr}`,
    optional: false,
  })

  // Step 5: Out-of-band fingerprint verification
  steps.push({
    id: 'verify_out_of_band',
    title: 'Verify the formatted fingerprint out of band with key contacts',
    detail: 'Compare the 4-character fingerprint blocks over a separate channel (in person, voice call, or end-to-end encrypted messenger) before trusting a new primary key.',
    commandHint: formattedFingerprint || safeFpr,
    optional: strategy !== 'replace_key' && strategy !== 'upgrade_algorithm',
  })

  // Step 6: Revoke old subkey or key if compromised
  steps.push({
    id: 'revoke_if_compromised',
    title: 'Revoke the old subkey or key if compromised',
    detail: 'If the previous key or subkey may have been exposed, revoke it locally with a clear reason and publish the revocation certificate to WKD/keyserver.',
    commandHint: `gpg --edit-key ${safeFpr}  # select subkey and run: revkey, or import revocation certificate`,
    optional: !health.revoked && !hasWeakPrimary,
  })

  return {
    strategy,
    urgency,
    summary,
    fingerprint: formattedFingerprint,
    steps,
  }
}
