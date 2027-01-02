/**
 * 100% local email provider migration planner for guvercin.
 * Pure deterministic helpers — zero network calls, zero remote URL reads.
 */

export const MIGRATION_SOURCES = Object.freeze([
  Object.freeze({ id: 'gmail_takeout_mbox', label: 'Gmail Takeout' }),
  Object.freeze({ id: 'thunderbird_profile', label: 'Thunderbird' }),
  Object.freeze({ id: 'apple_mail_mbox', label: 'Apple Mail' }),
  Object.freeze({ id: 'outlook_eml_bundle', label: 'Outlook' }),
  Object.freeze({ id: 'generic_mbox_eml', label: 'MBOX/EML' }),
])

export const VALID_SOURCE_TYPES = Object.freeze(MIGRATION_SOURCES.map((source) => source.id))

export const CANONICAL_FOLDERS = Object.freeze([
  'Inbox',
  'Sent',
  'Drafts',
  'Archive',
  'Spam',
  'Trash',
])

export const DISK_HEADROOM_MULTIPLIER = 2.2
export const OVERSIZED_MBOX_BYTES = 4 * 1024 ** 3
export const AVERAGE_MBOX_MESSAGE_BYTES = 75 * 1024
export const ARCHIVE_RETENTION_DAYS = 7

const PROPRIETARY_EXTENSIONS = new Set(['.pst', '.ost', '.olm'])
const METADATA_EXTENSIONS = new Set(['.msf', '.plist', '.json', '.xml', '.dat', '.ini', '.txt', '.html', '.htm', '.db', '.sqlite', '.idx'])
const SINGLE_MESSAGE_EXTENSIONS = new Set(['.eml', '.emlx'])
const MBOX_EXTENSIONS = new Set(['.mbox', '.mbx'])

const REMOTE_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i

const DEFAULT_SOURCE_FOLDERS = Object.freeze({
  gmail_takeout_mbox: Object.freeze([
    'Inbox',
    '[Gmail]/All Mail',
    '[Gmail]/Sent Mail',
    '[Gmail]/Drafts',
    '[Gmail]/Spam',
    '[Gmail]/Trash',
    'Projects/Clients',
  ]),
  thunderbird_profile: Object.freeze([
    'INBOX',
    'Sent',
    'Drafts',
    'Archives',
    'Junk',
    'Trash',
    'Work.sbd/Invoices',
  ]),
  apple_mail_mbox: Object.freeze([
    'INBOX.mbox',
    'Sent Messages.mbox',
    'Drafts.mbox',
    'Archive.mbox',
    'Junk.mbox',
    'Deleted Messages.mbox',
    'Receipts.mbox',
  ]),
  outlook_eml_bundle: Object.freeze([
    'Inbox',
    'Sent Items',
    'Drafts',
    'Archive',
    'Junk E-mail',
    'Deleted Items',
    'Contracts/2026',
  ]),
  generic_mbox_eml: Object.freeze([
    'INBOX',
    'Sent',
    'Drafts',
    'Archive',
    'Spam',
    'Trash',
    'Personal/Notes',
  ]),
})

const CANONICAL_FOLDER_ALIASES = Object.freeze({
  // Inbox
  inbox: 'Inbox',
  'gelen kutusu': 'Inbox',
  posteingang: 'Inbox',
  'boite de reception': 'Inbox',
  'boîte de réception': 'Inbox',

  // Sent
  sent: 'Sent',
  'sent mail': 'Sent',
  'sent items': 'Sent',
  'sent messages': 'Sent',
  'gönderilmiş postalar': 'Sent',
  gonderilmis: 'Sent',
  gönderilenler: 'Sent',
  gesendet: 'Sent',
  'éléments envoyés': 'Sent',
  'elements envoyes': 'Sent',

  // Drafts
  draft: 'Drafts',
  drafts: 'Drafts',
  taslaklar: 'Drafts',
  entwürfe: 'Drafts',
  entwurfe: 'Drafts',
  brouillons: 'Drafts',

  // Archive
  archive: 'Archive',
  archives: 'Archive',
  'all mail': 'Archive',
  'all mail including spam and trash': 'Archive',
  'all messages': 'Archive',
  arşiv: 'Archive',
  arsiv: 'Archive',
  archiv: 'Archive',
  'tous les messages': 'Archive',

  // Spam
  spam: 'Spam',
  junk: 'Spam',
  'junk mail': 'Spam',
  'junk email': 'Spam',
  'junk e-mail': 'Spam',
  'bulk mail': 'Spam',
  istenmeyen: 'Spam',
  önemsiz: 'Spam',
  onemsiz: 'Spam',
  'courrier indésirable': 'Spam',
  'courrier indesirable': 'Spam',

  // Trash
  trash: 'Trash',
  bin: 'Trash',
  deleted: 'Trash',
  'deleted items': 'Trash',
  'deleted messages': 'Trash',
  'çöp kutusu': 'Trash',
  'cop kutusu': 'Trash',
  'silinmiş öğeler': 'Trash',
  'silinmis ogeler': 'Trash',
  papierkorb: 'Trash',
  corbeille: 'Trash',
  'éléments supprimés': 'Trash',
  'elements supprimes': 'Trash',
})

function isValidSourceType(sourceType) {
  return typeof sourceType === 'string' && VALID_SOURCE_TYPES.includes(sourceType)
}

export function normalizeSourceType(sourceType) {
  return isValidSourceType(sourceType) ? sourceType : 'generic_mbox_eml'
}

export function isRemoteUrlPath(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  // Explicitly reject remote URL schemes (http, https, ftp, ws, s3, etc.)
  // while keeping Windows drive paths like C:\... untouched.
  return REMOTE_URL_PATTERN.test(trimmed)
}

function extractEntryPath(entry) {
  if (typeof entry === 'string') return entry.trim()
  if (!entry || typeof entry !== 'object') return ''
  for (const field of ['webkitRelativePath', 'path', 'filePath', 'fileName', 'name']) {
    if (typeof entry[field] === 'string' && entry[field].trim()) {
      return entry[field].trim()
    }
  }
  return ''
}

function normalizeLocalPath(rawPath) {
  return rawPath.replace(/\\+/g, '/').replace(/\/+/g, '/').trim()
}

function getExtension(normalizedPath) {
  const lower = normalizedPath.toLowerCase()
  const base = lower.split('/').pop() || ''
  if (base.endsWith('.partial.emlx')) return '.emlx'
  const dotIndex = base.lastIndexOf('.')
  if (dotIndex <= 0) return ''
  return base.slice(dotIndex)
}

function safeNonNegativeBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

export function formatMigrationBytes(value, locale = 'en') {
  const size = safeNonNegativeBytes(value)
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unitIndex = 0
  let scaled = size
  while (scaled >= 1024 && unitIndex < units.length - 1) {
    scaled /= 1024
    unitIndex += 1
  }
  const amount = scaled.toLocaleString(locale, { maximumFractionDigits: unitIndex === 0 ? 0 : 1 })
  return `${amount} ${units[unitIndex]}`
}

export function getDefaultSourceFolders(sourceType = 'generic_mbox_eml') {
  const resolved = normalizeSourceType(sourceType)
  return [...DEFAULT_SOURCE_FOLDERS[resolved]]
}

/**
 * Identify the local email migration source format from local file/folder paths.
 * Never fetches or parses remote URLs.
 */
export function detectMigrationSource(fileNames = []) {
  if (!Array.isArray(fileNames) || fileNames.length === 0) {
    return 'generic_mbox_eml'
  }

  const scores = {
    gmail_takeout_mbox: 0,
    thunderbird_profile: 0,
    apple_mail_mbox: 0,
    outlook_eml_bundle: 0,
  }

  let hasEml = false
  let hasMbox = false
  let hasOutlookFolderHint = false
  let hasTakeoutHint = false
  let hasAppleMailHint = false

  for (const entry of fileNames) {
    const raw = extractEntryPath(entry)
    if (!raw || isRemoteUrlPath(raw)) continue

    const normalized = normalizeLocalPath(raw)
    const lower = normalized.toLowerCase()
    const base = lower.split('/').pop() || ''
    const ext = getExtension(lower)

    if (ext === '.eml') hasEml = true
    if (MBOX_EXTENSIONS.has(ext)) hasMbox = true

    // Thunderbird profile markers
    if (ext === '.msf') scores.thunderbird_profile += 12
    if (/(?:^|\/)[^/]+\.sbd(?:\/|$)/.test(lower)) scores.thunderbird_profile += 12
    if (/(?:^|\/)thunderbird\/profiles?\//.test(lower)) scores.thunderbird_profile += 15
    if (/(?:^|\/)(?:imapmail|mail\/local folders)\//.test(lower)) scores.thunderbird_profile += 12
    if (['popstate.dat', 'msgfilterrules.dat', 'panacea.dat', 'foldertree.json'].includes(base)) {
      scores.thunderbird_profile += 10
    }
    if (/(?:^|\/)[^/]+\.default(?:-release|-esr)?(?:\/|$)/.test(lower)) {
      scores.thunderbird_profile += 8
    }

    // Apple Mail markers
    if (ext === '.emlx') scores.apple_mail_mbox += 15
    if (/\.mbox\/(?:mbox|table_of_contents|info\.plist|content_index|data\/)/.test(lower)) {
      scores.apple_mail_mbox += 14
    }
    if (/(?:^|\/)library\/mail\/v\d+\//.test(lower)) scores.apple_mail_mbox += 14
    if (base === 'envelope index' || base.startsWith('envelope index-')) {
      scores.apple_mail_mbox += 12
    }
    if (/(?:^|\/)apple\s*mail(?:\/|$)/.test(lower)) {
      hasAppleMailHint = true
      scores.apple_mail_mbox += 8
    }

    // Gmail Takeout markers
    if (/(?:^|\/)takeout\/mail(?:\/|$)/.test(lower)) {
      hasTakeoutHint = true
      scores.gmail_takeout_mbox += 16
    } else if (/(?:^|\/)takeout(?:[-_][^/]*)?(?:\/|$)/.test(lower)) {
      hasTakeoutHint = true
      scores.gmail_takeout_mbox += 6
    }
    if (base === 'all mail including spam and trash.mbox') {
      scores.gmail_takeout_mbox += 18
    }
    if (base === 'archive_browser.html' && lower.includes('takeout')) {
      scores.gmail_takeout_mbox += 10
    }
    if (/(?:^|\/)\[(?:gmail|google mail)\](?:\/|$)/.test(lower) && !lower.includes('.sbd') && ext !== '.msf') {
      scores.gmail_takeout_mbox += 12
    }
    if (/^category\s+(?:personal|social|promotions|updates|forums)\.mbox$/.test(base)) {
      scores.gmail_takeout_mbox += 10
    }

    // Outlook markers
    if (PROPRIETARY_EXTENSIONS.has(ext) || ext === '.msg') {
      scores.outlook_eml_bundle += 15
    }
    if (/(?:^|\/)outlook(?:[^/]*)?(?:\/|$)/.test(lower)) {
      scores.outlook_eml_bundle += 10
    }
    if (/(?:^|\/)(?:sent items|deleted items|junk e-mail|junk email|conversation history|clutter)(?:\/|$)/.test(lower)) {
      hasOutlookFolderHint = true
      scores.outlook_eml_bundle += 6
    }
  }

  if (hasTakeoutHint && hasMbox) scores.gmail_takeout_mbox += 6
  if (hasAppleMailHint && hasMbox) scores.apple_mail_mbox += 6
  if (hasOutlookFolderHint && hasEml) scores.outlook_eml_bundle += 8

  let bestSource = 'generic_mbox_eml'
  let bestScore = 0
  for (const candidate of ['gmail_takeout_mbox', 'thunderbird_profile', 'apple_mail_mbox', 'outlook_eml_bundle']) {
    if (scores[candidate] > bestScore) {
      bestScore = scores[candidate]
      bestSource = candidate
    }
  }
  return bestSource
}

function cleanFolderDisplayPath(rawFolder) {
  let cleaned = normalizeLocalPath(rawFolder).replace(/^\/+|\/+$/g, '')
  if (!cleaned) return ''

  // Strip wrapper export path prefixes such as Takeout/Mail/ or ImapMail/host/
  cleaned = cleaned
    .replace(/^takeout\/mail\//i, '')
    .replace(/^mail\/local folders\//i, '')
    .replace(/^imapmail\/[^/]+\//i, '')

  // Clean Thunderbird .sbd directory markers and file extensions
  const segments = cleaned
    .split('/')
    .map((segment) =>
      segment
        .trim()
        .replace(/\.sbd$/i, '')
        .replace(/\.(?:mbox|mbx|msf|eml|emlx)$/i, ''),
    )
    .filter(Boolean)

  return segments.join('/')
}

function resolveCanonicalFolder(cleanedPath) {
  const withoutProviderPrefix = cleanedPath
    .replace(/^\[(?:gmail|google mail)\]\//i, '')
    .replace(/^inbox[/.]/i, '')
    .trim()

  const directKey = cleanedPath.toLowerCase()
  if (Object.hasOwn(CANONICAL_FOLDER_ALIASES, directKey)) {
    return CANONICAL_FOLDER_ALIASES[directKey]
  }

  const strippedKey = withoutProviderPrefix.toLowerCase()
  if (Object.hasOwn(CANONICAL_FOLDER_ALIASES, strippedKey)) {
    return CANONICAL_FOLDER_ALIASES[strippedKey]
  }

  return null
}

/**
 * Map provider-specific folder names onto canonical guvercin folders
 * (Inbox, Sent, Drafts, Archive, Spam, Trash) while preserving custom labels/folders.
 */
export function buildFolderMappingPreview(sourceFolders = [], sourceType = 'generic_mbox_eml') {
  if (!Array.isArray(sourceFolders) || sourceFolders.length === 0) return []
  const resolvedSource = normalizeSourceType(sourceType)
  const seen = new Set()
  const mappings = []

  for (const entry of sourceFolders) {
    const rawName = typeof entry === 'string'
      ? entry.trim()
      : (entry && typeof entry === 'object' && typeof entry.name === 'string' ? entry.name.trim() : '')

    if (!rawName || isRemoteUrlPath(rawName)) continue
    if (seen.has(rawName)) continue
    seen.add(rawName)

    const cleaned = cleanFolderDisplayPath(rawName)
    if (!cleaned) continue

    const canonical = resolveCanonicalFolder(cleaned)
    if (canonical) {
      mappings.push({
        sourceFolder: rawName,
        targetFolder: canonical,
        isCanonical: true,
        mappingType: 'canonical',
        sourceType: resolvedSource,
      })
    } else {
      const preservedLabel = cleaned.replace(/^\[(?:gmail|google mail)\]\//i, '').trim() || cleaned
      mappings.push({
        sourceFolder: rawName,
        targetFolder: preservedLabel,
        isCanonical: false,
        mappingType: 'custom',
        sourceType: resolvedSource,
      })
    }
  }

  return mappings
}

function isMboxLikeFile(normalizedPath, ext) {
  if (MBOX_EXTENSIONS.has(ext)) return true
  if (SINGLE_MESSAGE_EXTENSIONS.has(ext)) return false
  if (PROPRIETARY_EXTENSIONS.has(ext) || ext === '.msg') return false
  if (METADATA_EXTENSIONS.has(ext)) return false
  // Thunderbird stores local mailboxes as extensionless files (e.g. INBOX, Sent, Archives)
  if (ext === '') {
    const base = (normalizedPath.split('/').pop() || '').toLowerCase()
    return base.length > 0 && base !== 'table_of_contents' && !base.startsWith('envelope index')
  }
  return false
}

function extractFileSize(entry) {
  if (!entry || typeof entry !== 'object') return 0
  for (const field of ['size', 'sizeBytes', 'size_bytes', 'bytes']) {
    if (typeof entry[field] === 'number') {
      return safeNonNegativeBytes(entry[field])
    }
  }
  return 0
}

/**
 * Compute total archive bytes, estimated message count, 2.2x disk headroom requirement,
 * and warnings for oversized (>4 GiB) single MBOX files or proprietary formats (.pst/.ost).
 */
export function estimateMigrationPlan(files = [], options = {}) {
  const availableDiskBytes =
    options && typeof options.availableDiskBytes === 'number' && Number.isFinite(options.availableDiskBytes) && options.availableDiskBytes >= 0
      ? Math.floor(options.availableDiskBytes)
      : null

  const entries = Array.isArray(files) ? files : []
  let totalBytes = 0
  let estimatedMessages = 0
  let fileCount = 0
  const localPaths = []
  const warnings = []

  for (const entry of entries) {
    const rawPath = extractEntryPath(entry)
    if (!rawPath) continue

    if (isRemoteUrlPath(rawPath)) {
      warnings.push({
        code: 'remote_url_ignored',
        severity: 'warning',
        fileName: rawPath,
        message: 'Remote URLs are ignored. guvercin migration runs 100% locally.',
      })
      continue
    }

    const normalized = normalizeLocalPath(rawPath)
    const ext = getExtension(normalized)
    const sizeBytes = extractFileSize(entry)

    fileCount += 1
    localPaths.push(normalized)
    totalBytes += sizeBytes

    if (PROPRIETARY_EXTENSIONS.has(ext)) {
      warnings.push({
        code: 'unsupported_proprietary_format',
        severity: 'error',
        fileName: rawPath,
        extension: ext,
        sizeBytes,
        message: `Unsupported proprietary format (${ext}). Convert locally to MBOX or EML before importing into guvercin.`,
      })
      continue
    }

    if (entry && typeof entry === 'object' && Number.isSafeInteger(entry.messageCount) && entry.messageCount >= 0) {
      estimatedMessages += entry.messageCount
    } else if (SINGLE_MESSAGE_EXTENSIONS.has(ext)) {
      estimatedMessages += 1
    } else if (isMboxLikeFile(normalized, ext) && sizeBytes > 0) {
      estimatedMessages += Math.max(1, Math.ceil(sizeBytes / AVERAGE_MBOX_MESSAGE_BYTES))
    }

    if (isMboxLikeFile(normalized, ext) && sizeBytes > OVERSIZED_MBOX_BYTES) {
      warnings.push({
        code: 'oversized_mbox',
        severity: 'warning',
        fileName: rawPath,
        sizeBytes,
        limitBytes: OVERSIZED_MBOX_BYTES,
        message: 'Single MBOX file exceeds 4 GiB. Split it locally by year or label for faster, safer import into guvercin.',
      })
    }
  }

  const requiredHeadroomBytes = Math.ceil(totalBytes * DISK_HEADROOM_MULTIPLIER)
  const detectedSource = detectMigrationSource(localPaths)

  let headroomStatus = 'unknown'
  let shortfallBytes = 0
  if (availableDiskBytes !== null) {
    if (availableDiskBytes >= requiredHeadroomBytes) {
      headroomStatus = 'ok'
    } else {
      headroomStatus = 'insufficient'
      shortfallBytes = requiredHeadroomBytes - availableDiskBytes
      warnings.push({
        code: 'insufficient_disk_headroom',
        severity: 'error',
        requiredHeadroomBytes,
        availableDiskBytes,
        shortfallBytes,
        message: 'Available local disk space is below the 2.2x safety headroom required for migration.',
      })
    }
  }

  const hasBlockingError = warnings.some((warning) => warning.severity === 'error')

  return {
    totalBytes,
    estimatedMessages,
    requiredHeadroomBytes,
    headroomMultiplier: DISK_HEADROOM_MULTIPLIER,
    availableDiskBytes,
    headroomStatus,
    shortfallBytes,
    fileCount,
    detectedSource,
    hasBlockingError,
    warnings,
  }
}

const EXPORT_STEP_BY_SOURCE = Object.freeze({
  gmail_takeout_mbox:
    'Export your Gmail archive locally via Google Takeout and extract the MBOX files onto this device.',
  thunderbird_profile:
    'Close Thunderbird and locate your local profile Mail or ImapMail directory on this device.',
  apple_mail_mbox:
    'In Apple Mail, choose Mailbox -> Export Mailbox to save local .mbox bundles to this Mac.',
  outlook_eml_bundle:
    'Export Outlook folders locally as EML files, or convert .pst/.ost archives locally to MBOX/EML first.',
  generic_mbox_eml:
    'Collect your local .mbox or .eml files into a single readable folder on this device.',
})

/**
 * Return ordered zero-cloud migration checklist steps for the selected provider.
 */
export function buildMigrationChecklist(sourceType = 'generic_mbox_eml') {
  const resolvedSource = normalizeSourceType(sourceType)

  return [
    {
      id: 'export_locally',
      order: 1,
      title: 'Export locally',
      description: EXPORT_STEP_BY_SOURCE[resolvedSource],
      localOnly: true,
    },
    {
      id: 'verify_disk_headroom',
      order: 2,
      title: 'Verify disk headroom',
      description:
        'Confirm your local drive has at least 2.2x the archive size free for staging, indexing, and safe rollback.',
      localOnly: true,
    },
    {
      id: 'run_local_import',
      order: 3,
      title: 'Run local import',
      description:
        'Import the exported files directly into guvercin with zero cloud uploads and review mapped folders.',
      localOnly: true,
    },
    {
      id: 'verify_counts',
      order: 4,
      title: 'Verify counts',
      description:
        'Compare imported message counts across canonical guvercin folders (Inbox, Sent, Drafts, Archive, Spam, Trash) and custom labels.',
      localOnly: true,
    },
    {
      id: 'keep_archive_7_days',
      order: 5,
      title: 'Keep original archive 7 days',
      description:
        'Keep your original local export untouched for at least 7 days before removing it.',
      localOnly: true,
      retentionDays: ARCHIVE_RETENTION_DAYS,
    },
  ]
}
