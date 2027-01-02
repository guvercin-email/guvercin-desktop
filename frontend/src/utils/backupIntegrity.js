/**
 * Pure, deterministic, zero-network helpers for validating guvercin encrypted
 * backup manifests, checking cross-version compatibility, verifying SHA-256
 * file checksums in constant time, and formatting recovery fingerprints without
 * exposing raw key material.
 */

export const CURRENT_APP_VERSION = '0.10.0'
export const MAX_SUPPORTED_SCHEMA_VERSION = 2
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024

export const BACKUP_SECTIONS = Object.freeze([
  'mail',
  'calendar',
  'contacts',
  'tasks',
  'notes',
  'smartViews',
  'coldVault',
  'themeStudio',
])

const KNOWN_SECTION_SET = new Set(BACKUP_SECTIONS)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_SECRET_FIELDS = new Set([
  'passphrase',
  'password',
  'rawKey',
  'raw_key',
  'privateKey',
  'private_key',
  'secretKey',
  'secret_key',
  'masterKey',
  'master_key',
  'encryptionKey',
  'encryption_key',
  'recoveryKey',
  'recovery_key',
])

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f\u061c\u202a-\u202e\u2066-\u2069]/
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

function hasForbiddenOwnKey(obj) {
  if (!obj || typeof obj !== 'object') return false
  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(obj, key)) return true
  }
  return false
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function compareCodeUnits(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function isSafeRelativePath(filePath) {
  if (typeof filePath !== 'string') return false
  const trimmed = filePath.trim()
  if (!trimmed || trimmed !== filePath) return false
  if (CONTROL_OR_BIDI_RE.test(trimmed)) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (/^[A-Za-z]:/.test(trimmed)) return false
  const segments = trimmed.split(/[\\/]/)
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || !ISO_TIMESTAMP_RE.test(trimmed)) return false
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const calendarCheck = new Date(Date.UTC(year, month - 1, day))
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return false
  }
  return Number.isFinite(Date.parse(trimmed))
}

function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return {
    raw: version.trim(),
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
    build: match[5] ?? null,
  }
}

function compareSemverCore(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  return 0
}

/**
 * Constant-time string equality check (no early exit on mismatch).
 */
export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const maxLen = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < maxLen; i += 1) {
    const codeA = i < a.length ? a.charCodeAt(i) : 0
    const codeB = i < b.length ? b.charCodeAt(i) : 0
    diff |= codeA ^ codeB
  }
  return diff === 0
}

// Pure deterministic FIPS 180-4 SHA-256 over UTF-8 text (zero external deps, zero network).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256HexUtf8(text) {
  const bytes = new TextEncoder().encode(text)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80

  const view = new DataView(padded.buffer)
  const highBits = Math.floor(bitLen / 0x100000000)
  const lowBits = bitLen >>> 0
  view.setUint32(paddedLen - 8, highBits, false)
  view.setUint32(paddedLen - 4, lowBits, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3)
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('')
}

function normalizeSectionEntry(name, value, errors) {
  if (value === undefined) {
    return { included: false, count: 0, bytes: null }
  }
  if (typeof value === 'boolean') {
    return { included: value, count: null, bytes: null }
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) {
      errors.push(`Section "${name}" count must be a non-negative integer.`)
      return { included: false, count: 0, bytes: null }
    }
    return { included: value > 0, count: value, bytes: null }
  }
  if (!isPlainObject(value)) {
    errors.push(`Section "${name}" must be a boolean, integer count, or section object.`)
    return { included: false, count: 0, bytes: null }
  }
  if (hasForbiddenOwnKey(value)) {
    errors.push(`Section "${name}" contains a forbidden prototype key.`)
    return { included: false, count: 0, bytes: null }
  }

  const rawCount = value.count ?? value.itemCount
  let count = null
  if (rawCount !== undefined && rawCount !== null) {
    if (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 0) {
      errors.push(`Section "${name}" count must be a non-negative integer.`)
    } else {
      count = rawCount
    }
  }

  const rawBytes = value.bytes ?? value.sizeBytes
  let bytes = null
  if (rawBytes !== undefined && rawBytes !== null) {
    if (typeof rawBytes !== 'number' || !Number.isFinite(rawBytes) || rawBytes < 0) {
      errors.push(`Section "${name}" bytes must be a non-negative finite number.`)
    } else {
      bytes = Math.trunc(rawBytes)
    }
  }

  const rawIncluded = value.included ?? value.enabled
  let included
  if (rawIncluded !== undefined) {
    if (typeof rawIncluded !== 'boolean') {
      errors.push(`Section "${name}" included flag must be a boolean.`)
      included = false
    } else {
      included = rawIncluded
    }
  } else {
    included = count !== null ? count > 0 : true
  }

  return { included, count, bytes }
}

/**
 * Parses and validates a guvercin backup manifest JSON string or object.
 * Never retains raw key material fields on the normalized manifest.
 */
export function parseBackupManifest(input) {
  const errors = []
  let raw

  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) {
      return { ok: false, manifest: null, errors: ['Manifest JSON is empty.'], strippedSecretFields: [] }
    }
    if (new TextEncoder().encode(trimmed).byteLength > MAX_MANIFEST_BYTES) {
      return {
        ok: false,
        manifest: null,
        errors: ['Manifest JSON exceeds the maximum allowed size (2 MiB).'],
        strippedSecretFields: [],
      }
    }
    try {
      raw = JSON.parse(trimmed)
    } catch {
      return { ok: false, manifest: null, errors: ['Invalid JSON syntax.'], strippedSecretFields: [] }
    }
  } else if (isPlainObject(input)) {
    raw = input
  } else {
    return {
      ok: false,
      manifest: null,
      errors: ['Manifest must be a JSON string or plain object.'],
      strippedSecretFields: [],
    }
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      manifest: null,
      errors: ['Manifest root must be a JSON object.'],
      strippedSecretFields: [],
    }
  }

  if (hasForbiddenOwnKey(raw)) {
    errors.push('Manifest root contains a forbidden prototype key.')
  }

  const strippedSecretFields = Object.keys(raw)
    .filter((key) => FORBIDDEN_SECRET_FIELDS.has(key))
    .sort(compareCodeUnits)

  // schemaVersion
  const { schemaVersion } = raw
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    errors.push('schemaVersion must be a positive integer.')
  }

  // createdAt
  const { createdAt } = raw
  if (!isValidIsoTimestamp(createdAt)) {
    errors.push('createdAt must be a valid ISO-8601 timestamp string.')
  }

  // appVersion
  const parsedAppVersion = parseSemver(raw.appVersion)
  if (!parsedAppVersion) {
    errors.push('appVersion must be a valid semver string (e.g. "0.10.0").')
  }

  // encrypted & cipher
  const { encrypted } = raw
  if (typeof encrypted !== 'boolean') {
    errors.push('encrypted must be a boolean.')
  }

  let cipher = null
  if (encrypted === true) {
    if (typeof raw.cipher !== 'string' || !raw.cipher.trim()) {
      errors.push('cipher must be a non-empty string when encrypted is true.')
    } else {
      cipher = raw.cipher.trim()
    }
  } else if (encrypted === false) {
    if (raw.cipher !== undefined && raw.cipher !== null) {
      if (typeof raw.cipher !== 'string') {
        errors.push('cipher must be null or a string when encrypted is false.')
      } else {
        const trimmedCipher = raw.cipher.trim()
        cipher = trimmedCipher && trimmedCipher.toLowerCase() !== 'none' ? trimmedCipher : null
      }
    }
  }

  // sections
  const sections = {}
  const unknownSections = []
  if (!isPlainObject(raw.sections)) {
    errors.push('sections must be an object.')
  } else {
    for (const key of Object.keys(raw.sections)) {
      if (FORBIDDEN_KEYS.has(key)) {
        errors.push(`Invalid section key "${key}" in sections.`)
        continue
      }
      if (!KNOWN_SECTION_SET.has(key)) {
        unknownSections.push(key)
      }
    }
    unknownSections.sort(compareCodeUnits)

    for (const sectionName of BACKUP_SECTIONS) {
      const value = Object.hasOwn(raw.sections, sectionName) ? raw.sections[sectionName] : undefined
      sections[sectionName] = normalizeSectionEntry(sectionName, value, errors)
    }
  }

  // fileChecksums
  const fileChecksums = {}
  if (!isPlainObject(raw.fileChecksums)) {
    errors.push('fileChecksums must be an object mapping file paths to SHA-256 hex digests.')
  } else {
    const sortedPaths = Object.keys(raw.fileChecksums).sort(compareCodeUnits)
    for (const filePath of sortedPaths) {
      if (FORBIDDEN_KEYS.has(filePath)) {
        errors.push(`Invalid file path "${filePath}" in fileChecksums.`)
        continue
      }
      if (!isSafeRelativePath(filePath)) {
        errors.push(`Unsafe file path "${filePath}" in fileChecksums.`)
        continue
      }
      const digest = raw.fileChecksums[filePath]
      if (typeof digest !== 'string' || CONTROL_OR_BIDI_RE.test(digest) || !SHA256_HEX_RE.test(digest.trim())) {
        errors.push(`Checksum for "${filePath}" must be a 64-character SHA-256 hex string.`)
        continue
      }
      fileChecksums[filePath] = digest.trim().toLowerCase()
    }
  }

  // Optional recoveryFingerprint (validated strictly as 64-char SHA-256 hex if present)
  let recoveryFingerprint = null
  const rawFingerprint = raw.recoveryFingerprint ?? raw.recoveryKeyFingerprint
  if (rawFingerprint !== undefined && rawFingerprint !== null && rawFingerprint !== '') {
    if (typeof rawFingerprint !== 'string') {
      errors.push('recoveryFingerprint must be a 64-character SHA-256 hex string.')
    } else {
      const cleaned = rawFingerprint.trim().replace(/[-:\s]/g, '')
      if (!SHA256_HEX_RE.test(cleaned)) {
        errors.push('recoveryFingerprint must be a 64-character SHA-256 hex string.')
      } else {
        recoveryFingerprint = cleaned.toLowerCase()
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, manifest: null, errors, strippedSecretFields }
  }

  const manifest = {
    schemaVersion,
    createdAt: createdAt.trim(),
    appVersion: parsedAppVersion.raw,
    encrypted,
    cipher,
    sections,
    fileChecksums,
    unknownSections,
    recoveryFingerprint,
  }

  return { ok: true, manifest, errors: [], strippedSecretFields }
}

/**
 * Classifies backup compatibility relative to currentAppVersion ('0.10.0'):
 * - 'compatible': same major.minor (and backup patch <= current patch) within supported schema
 * - 'needs_migration': older guvercin release (e.g. v0.9.x -> v0.10.0)
 * - 'newer_unsupported': newer appVersion or unsupported future schemaVersion
 */
export function checkBackupCompatibility(manifest, currentAppVersion = CURRENT_APP_VERSION) {
  if (!isPlainObject(manifest)) {
    throw new TypeError('Expected a parsed backup manifest object.')
  }

  const backupVer = parseSemver(manifest.appVersion)
  const currentVer = parseSemver(currentAppVersion)
  if (!backupVer) {
    throw new TypeError('Manifest has an invalid appVersion.')
  }
  if (!currentVer) {
    throw new TypeError('currentAppVersion must be a valid semver string.')
  }

  const schemaVersion = manifest.schemaVersion
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new TypeError('Manifest has an invalid schemaVersion.')
  }

  const warnings = []
  const downgradeNotes = []

  const coreDiff = compareSemverCore(backupVer, currentVer)
  let status

  if (schemaVersion > MAX_SUPPORTED_SCHEMA_VERSION || coreDiff > 0) {
    status = 'newer_unsupported'
    if (schemaVersion > MAX_SUPPORTED_SCHEMA_VERSION) {
      warnings.push({
        code: 'unsupported_schema_version',
        severity: 'error',
        message: `Backup schema v${schemaVersion} is newer than the maximum supported schema v${MAX_SUPPORTED_SCHEMA_VERSION} in guvercin ${currentVer.raw}.`,
      })
    }
    if (coreDiff > 0) {
      warnings.push({
        code: 'newer_app_version',
        severity: 'error',
        message: `Backup was created with guvercin ${backupVer.raw}, which is newer than installed guvercin ${currentVer.raw}.`,
      })
    }
    downgradeNotes.push({
      code: 'no_downgrade_from_newer',
      message: `Downgrading a guvercin ${backupVer.raw} backup into guvercin ${currentVer.raw} is not supported. Update guvercin to ${backupVer.raw} or newer before restoring.`,
    })
  } else if (backupVer.major < currentVer.major || backupVer.minor < currentVer.minor) {
    status = 'needs_migration'
    warnings.push({
      code: 'migration_required',
      severity: 'warning',
      message: `Backup from guvercin ${backupVer.raw} requires a local offline migration to guvercin ${currentVer.raw}.`,
    })

    const v010Sections = ['smartViews', 'coldVault', 'themeStudio']
    const missingNewSections = v010Sections.filter((key) => !manifest.sections?.[key]?.included)
    if (missingNewSections.length > 0) {
      warnings.push({
        code: 'missing_v010_sections',
        severity: 'info',
        message: `Sections added in guvercin 0.10.0 (${missingNewSections.join(', ')}) are absent and will start with empty defaults after migration.`,
      })
    }

    downgradeNotes.push({
      code: 'migration_one_way',
      message: `Migrating from guvercin ${backupVer.raw} to guvercin ${currentVer.raw} is one-way. Keep the original ${backupVer.raw} archive unmodified if you ever need to restore on an older release.`,
    })
  } else {
    status = 'compatible'
    downgradeNotes.push({
      code: 'current_not_downgradeable',
      message: `Backups targeting guvercin ${currentVer.raw} cannot be downgraded to guvercin 0.9.x because newer local sections and schema fields are unsupported in older builds.`,
    })
  }

  if (manifest.encrypted === false) {
    warnings.push({
      code: 'unencrypted_backup',
      severity: 'warning',
      message: 'This backup manifest is marked as unencrypted. Store the archive only on encrypted local media.',
    })
  }

  if (Array.isArray(manifest.unknownSections) && manifest.unknownSections.length > 0) {
    warnings.push({
      code: 'unknown_sections',
      severity: 'warning',
      message: `Manifest lists unrecognized sections (${manifest.unknownSections.join(', ')}) that this version of guvercin cannot inspect.`,
    })
  }

  if (isPlainObject(manifest.fileChecksums) && Object.keys(manifest.fileChecksums).length === 0) {
    warnings.push({
      code: 'no_file_checksums',
      severity: 'warning',
      message: 'Manifest contains no file checksums to verify.',
    })
  }

  return {
    status,
    canRestore: status !== 'newer_unsupported',
    requiresMigration: status === 'needs_migration',
    backupVersion: backupVer.raw,
    currentVersion: currentVer.raw,
    schemaVersion,
    warnings,
    downgradeNotes,
  }
}

function toChecksumMap(source) {
  const map = new Map()
  const forbiddenFound = []
  if (source instanceof Map) {
    for (const [key, value] of source.entries()) {
      if (typeof key === 'string') {
        if (FORBIDDEN_KEYS.has(key)) {
          forbiddenFound.push(key)
        } else {
          map.set(key, value)
        }
      }
    }
    return { map, forbiddenFound }
  }
  if (isPlainObject(source)) {
    for (const key of Object.keys(source)) {
      if (FORBIDDEN_KEYS.has(key)) {
        forbiddenFound.push(key)
      } else {
        map.set(key, source[key])
      }
    }
    return { map, forbiddenFound }
  }
  return null
}

/**
 * Compares expected SHA-256 hex digests in manifest.fileChecksums against
 * actualChecksums using case-insensitive constant-time string comparison.
 */
export function verifyManifestChecksums(manifest, actualChecksums) {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.fileChecksums)) {
    throw new TypeError('Expected a manifest object with a fileChecksums map.')
  }

  const expectedResult = toChecksumMap(manifest.fileChecksums)
  const actualResult = toChecksumMap(actualChecksums)
  if (!actualResult) {
    throw new TypeError('actualChecksums must be a plain object or Map.')
  }
  const expectedMap = expectedResult.map
  const actualMap = actualResult.map

  let verifiedCount = 0
  const missingFiles = []
  const mismatchedFiles = [...expectedResult.forbiddenFound.sort(compareCodeUnits)]
  const extraFiles = [...actualResult.forbiddenFound.sort(compareCodeUnits)]

  const expectedPaths = [...expectedMap.keys()].sort(compareCodeUnits)
  for (const filePath of expectedPaths) {
    const expectedRaw = expectedMap.get(filePath)
    if (!actualMap.has(filePath) || actualMap.get(filePath) === undefined || actualMap.get(filePath) === null) {
      missingFiles.push(filePath)
      continue
    }

    const actualRaw = actualMap.get(filePath)
    if (
      typeof expectedRaw !== 'string' ||
      typeof actualRaw !== 'string' ||
      CONTROL_OR_BIDI_RE.test(expectedRaw) ||
      CONTROL_OR_BIDI_RE.test(actualRaw) ||
      !SHA256_HEX_RE.test(expectedRaw.trim()) ||
      !SHA256_HEX_RE.test(actualRaw.trim())
    ) {
      mismatchedFiles.push(filePath)
      continue
    }

    const expectedLower = expectedRaw.trim().toLowerCase()
    const actualLower = actualRaw.trim().toLowerCase()
    if (constantTimeEqual(expectedLower, actualLower)) {
      verifiedCount += 1
    } else {
      mismatchedFiles.push(filePath)
    }
  }

  for (const filePath of [...actualMap.keys()].sort(compareCodeUnits)) {
    if (!expectedMap.has(filePath)) {
      extraFiles.push(filePath)
    }
  }

  const ok =
    missingFiles.length === 0 &&
    mismatchedFiles.length === 0 &&
    extraFiles.length === 0

  return {
    ok,
    verifiedCount,
    missingFiles,
    mismatchedFiles,
    extraFiles,
  }
}

/**
 * Formats a 64-character SHA-256 hex digest or 32-byte digest view into
 * readable 4-character uppercase groups ("A1B2-C3D4-...").
 * Rejects arbitrary strings, wrong byte lengths, and key objects so raw key
 * material cannot accidentally be formatted or displayed.
 */
export function formatRecoveryFingerprint(hexOrBytes) {
  let hex = null

  if (typeof hexOrBytes === 'string') {
    const trimmed = hexOrBytes.trim()
    // Allow optional separators between hex characters (hyphens, colons, spaces)
    // but strictly reject non-hex characters, huge strings, or anything other than 64 hex chars.
    if (trimmed.length >= 64 && trimmed.length <= 256 && /^[0-9a-fA-F:\-\s]+$/.test(trimmed)) {
      const compact = trimmed.replace(/[:\-\s]/g, '')
      if (SHA256_HEX_RE.test(compact)) {
        hex = compact.toUpperCase()
      }
    }
  } else if (hexOrBytes instanceof ArrayBuffer) {
    if (hexOrBytes.byteLength === 32) {
      const bytes = new Uint8Array(hexOrBytes)
      hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
    }
  } else if (ArrayBuffer.isView(hexOrBytes)) {
    if (hexOrBytes.byteLength === 32) {
      const bytes = new Uint8Array(hexOrBytes.buffer, hexOrBytes.byteOffset, hexOrBytes.byteLength)
      hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
    }
  } else if (Array.isArray(hexOrBytes) && hexOrBytes.length === 32) {
    if (hexOrBytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
      hex = hexOrBytes.map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
    }
  }

  if (!hex) {
    throw new TypeError('Expected a 64-character SHA-256 hex string or 32-byte digest.')
  }

  const groups = []
  for (let i = 0; i < 64; i += 4) {
    groups.push(hex.slice(i, i + 4))
  }
  return groups.join('-')
}

/**
 * Derives a deterministic SHA-256 fingerprint from canonical manifest metadata
 * and sorted file checksums (excluding any secret or key material).
 */
export function deriveManifestFingerprint(manifest) {
  if (!isPlainObject(manifest)) {
    throw new TypeError('Expected a parsed backup manifest object.')
  }

  const canonicalSections = {}
  for (const name of BACKUP_SECTIONS) {
    const entry = manifest.sections?.[name]
    canonicalSections[name] = {
      included: Boolean(entry?.included),
      count: entry?.count ?? null,
      bytes: entry?.bytes ?? null,
    }
  }

  const canonicalChecksums = {}
  if (isPlainObject(manifest.fileChecksums)) {
    for (const filePath of Object.keys(manifest.fileChecksums).sort(compareCodeUnits)) {
      if (FORBIDDEN_KEYS.has(filePath)) continue
      const digest = manifest.fileChecksums[filePath]
      if (typeof digest === 'string') {
        canonicalChecksums[filePath] = digest.trim().toLowerCase()
      }
    }
  }

  const canonicalPayload = JSON.stringify({
    format: 'guvercin-backup-manifest',
    schemaVersion: manifest.schemaVersion,
    createdAt: manifest.createdAt,
    appVersion: manifest.appVersion,
    encrypted: Boolean(manifest.encrypted),
    cipher: manifest.cipher ?? null,
    sections: canonicalSections,
    fileChecksums: canonicalChecksums,
  })

  return sha256HexUtf8(canonicalPayload)
}
