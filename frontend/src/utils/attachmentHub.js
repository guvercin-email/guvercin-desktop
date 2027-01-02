/**
 * 100% local attachment classification, indexing, deduplication, filtering,
 * sorting, and storage summary helpers for guvercin.
 *
 * Pure deterministic functions — zero network access, zero DOM/storage side effects.
 */

export const ATTACHMENT_CATEGORIES = Object.freeze([
  'pdf',
  'image',
  'document',
  'spreadsheet',
  'archive',
  'calendar',
  'media',
  'code',
  'other',
])

export const SORT_MODES = Object.freeze([
  'date_desc',
  'date_asc',
  'size_desc',
  'name_asc',
])

const COMPOUND_ARCHIVE_EXTENSIONS = new Set([
  'tar.gz',
  'tar.bz2',
  'tar.xz',
  'tar.zst',
  'tar.lz',
  'tar.lzma',
])

const EXTENSION_CATEGORY_MAP = Object.freeze({
  // pdf
  pdf: 'pdf',

  // image
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  bmp: 'image',
  ico: 'image',
  tif: 'image',
  tiff: 'image',
  avif: 'image',
  heic: 'image',
  heif: 'image',

  // document
  doc: 'document',
  docx: 'document',
  odt: 'document',
  rtf: 'document',
  txt: 'document',
  md: 'document',
  markdown: 'document',
  pages: 'document',
  ppt: 'document',
  pptx: 'document',
  odp: 'document',
  key: 'document',
  epub: 'document',
  tex: 'document',

  // spreadsheet
  xls: 'spreadsheet',
  xlsx: 'spreadsheet',
  ods: 'spreadsheet',
  csv: 'spreadsheet',
  tsv: 'spreadsheet',
  numbers: 'spreadsheet',

  // archive
  zip: 'archive',
  tar: 'archive',
  gz: 'archive',
  tgz: 'archive',
  bz2: 'archive',
  xz: 'archive',
  '7z': 'archive',
  rar: 'archive',
  zst: 'archive',
  cab: 'archive',
  iso: 'archive',
  dmg: 'archive',

  // calendar
  ics: 'calendar',
  ical: 'calendar',
  ifb: 'calendar',
  icalendar: 'calendar',
  vcs: 'calendar',

  // media
  mp3: 'media',
  wav: 'media',
  ogg: 'media',
  flac: 'media',
  aac: 'media',
  m4a: 'media',
  opus: 'media',
  wma: 'media',
  mp4: 'media',
  mov: 'media',
  avi: 'media',
  mkv: 'media',
  webm: 'media',
  m4v: 'media',
  wmv: 'media',
  mpeg: 'media',
  mpg: 'media',
  '3gp': 'media',

  // code
  js: 'code',
  mjs: 'code',
  cjs: 'code',
  jsx: 'code',
  ts: 'code',
  tsx: 'code',
  py: 'code',
  rs: 'code',
  go: 'code',
  java: 'code',
  c: 'code',
  h: 'code',
  cpp: 'code',
  hpp: 'code',
  cc: 'code',
  cs: 'code',
  rb: 'code',
  php: 'code',
  swift: 'code',
  kt: 'code',
  kts: 'code',
  scala: 'code',
  sh: 'code',
  bash: 'code',
  zsh: 'code',
  fish: 'code',
  ps1: 'code',
  html: 'code',
  htm: 'code',
  css: 'code',
  scss: 'code',
  sass: 'code',
  less: 'code',
  json: 'code',
  jsonc: 'code',
  yaml: 'code',
  yml: 'code',
  toml: 'code',
  xml: 'code',
  sql: 'code',
  graphql: 'code',
  gql: 'code',
  vue: 'code',
  svelte: 'code',
  lua: 'code',
  r: 'code',
  pl: 'code',
  ex: 'code',
  exs: 'code',
  erl: 'code',
  zig: 'code',
  ini: 'code',
  cfg: 'code',
  conf: 'code',
  patch: 'code',
  diff: 'code',
})

const MIME_EXACT_CATEGORY_MAP = Object.freeze({
  'application/pdf': 'pdf',
  'application/x-pdf': 'pdf',

  'text/calendar': 'calendar',
  'application/ics': 'calendar',
  'application/x-icalendar': 'calendar',
  'text/x-vcalendar': 'calendar',

  'text/csv': 'spreadsheet',
  'text/tab-separated-values': 'spreadsheet',
  'application/vnd.ms-excel': 'spreadsheet',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'spreadsheet',
  'application/vnd.oasis.opendocument.spreadsheet': 'spreadsheet',
  'application/vnd.apple.numbers': 'spreadsheet',

  'text/plain': 'document',
  'text/markdown': 'document',
  'text/rtf': 'document',
  'application/rtf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.oasis.opendocument.text': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
  'application/vnd.oasis.opendocument.presentation': 'document',
  'application/epub+zip': 'document',
  'application/vnd.apple.pages': 'document',
  'application/vnd.apple.keynote': 'document',

  'application/zip': 'archive',
  'application/x-zip-compressed': 'archive',
  'application/gzip': 'archive',
  'application/x-gzip': 'archive',
  'application/x-tar': 'archive',
  'application/x-7z-compressed': 'archive',
  'application/vnd.rar': 'archive',
  'application/x-rar-compressed': 'archive',
  'application/x-bzip2': 'archive',
  'application/x-xz': 'archive',
  'application/zstd': 'archive',
  'application/x-compressed': 'archive',
  'application/x-apple-diskimage': 'archive',

  'application/json': 'code',
  'application/ld+json': 'code',
  'text/javascript': 'code',
  'application/javascript': 'code',
  'application/x-javascript': 'code',
  'text/typescript': 'code',
  'application/typescript': 'code',
  'text/html': 'code',
  'text/css': 'code',
  'application/xml': 'code',
  'text/xml': 'code',
  'application/x-sh': 'code',
  'text/x-shellscript': 'code',
  'text/x-python': 'code',
  'text/x-c': 'code',
  'text/x-c++': 'code',
  'text/x-java-source': 'code',
  'text/x-rust': 'code',
  'text/x-go': 'code',
  'application/sql': 'code',
  'application/x-yaml': 'code',
  'text/yaml': 'code',
  'application/toml': 'code',
  'text/x-diff': 'code',
})

const BIDI_AND_CTL_RE = /[\u0000-\u001f\u007f\u061c\u202a-\u202e\u2066-\u2069]/g

function sanitizeDisplayText(value) {
  if (typeof value !== 'string') return ''
  // Truncate at NUL byte to defeat C-string extension smuggling (e.g. "malware.exe\0.pdf").
  const nulIdx = value.indexOf('\u0000')
  const preNul = nulIdx === -1 ? value : value.slice(0, nulIdx)
  return preNul.replace(BIDI_AND_CTL_RE, '').trim()
}

function extractExtension(filename) {
  const trimmed = sanitizeDisplayText(filename)
  if (!trimmed) return ''
  const base = trimmed.split(/[\\/]/).pop() || ''
  const lower = base.toLowerCase()

  for (const compound of COMPOUND_ARCHIVE_EXTENSIONS) {
    if (lower.endsWith(`.${compound}`) && lower.length > compound.length + 1) {
      return compound
    }
  }

  const dotIndex = lower.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === lower.length - 1) return ''
  return lower.slice(dotIndex + 1)
}

function normalizeMimeType(mimeType) {
  if (typeof mimeType !== 'string') return ''
  const semi = mimeType.indexOf(';')
  const base = (semi === -1 ? mimeType : mimeType.slice(0, semi)).trim().toLowerCase()
  return base
}

/**
 * Classifies an attachment into one of the canonical guvercin hub categories.
 * Extension is checked first (case-insensitive), with MIME type as fallback.
 */
export function classifyAttachmentType(filename, mimeType) {
  const ext = extractExtension(filename)
  if (ext) {
    if (COMPOUND_ARCHIVE_EXTENSIONS.has(ext)) return 'archive'
    if (Object.hasOwn(EXTENSION_CATEGORY_MAP, ext)) {
      return EXTENSION_CATEGORY_MAP[ext]
    }
  }

  const mime = normalizeMimeType(mimeType)
  if (!mime) return 'other'

  if (Object.hasOwn(MIME_EXACT_CATEGORY_MAP, mime)) {
    return MIME_EXACT_CATEGORY_MAP[mime]
  }
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'media'
  if (mime.includes('spreadsheet') || mime.includes('excel')) return 'spreadsheet'
  if (mime.includes('wordprocessing') || mime.includes('presentation')) return 'document'
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return 'code'
  if (mime.includes('zip') || mime.includes('tar') || mime.includes('compressed')) return 'archive'

  return 'other'
}

function normalizeSizeBytes(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) return 0
  return Math.floor(num)
}

function normalizeSha256(value) {
  if (typeof value !== 'string') return null
  const clean = sanitizeDisplayText(value).toLowerCase()
  return clean.length > 0 ? clean : null
}

function normalizeSender(message) {
  if (!message || typeof message !== 'object') return ''
  const direct = message.sender ?? message.from
  if (typeof direct === 'string') {
    const clean = sanitizeDisplayText(direct)
    if (clean) return clean
  }
  if (direct && typeof direct === 'object') {
    const name = sanitizeDisplayText(direct.name)
    const address = sanitizeDisplayText(direct.address)
    if (name && address) return `${name} <${address}>`
    if (address || name) return address || name
  }
  const senderName = sanitizeDisplayText(message.senderName ?? message.sender_name)
  const senderAddress = sanitizeDisplayText(message.senderAddress ?? message.sender_address ?? message.address)
  if (senderName && senderAddress) return `${senderName} <${senderAddress}>`
  return senderAddress || senderName
}

function isInlineAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object') return true
  if (attachment.isInline === true || attachment.is_inline === true || attachment.inline === true) {
    return true
  }
  const disposition = attachment.disposition ?? attachment.contentDisposition ?? attachment.content_disposition
  if (typeof disposition === 'string' && disposition.trim().toLowerCase().startsWith('inline')) {
    return true
  }
  return false
}

function parseDateMs(value) {
  if (value == null || value === '') return null
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function normalizeDateValue(message) {
  const raw = message.date ?? message.receivedAt ?? message.received_at ?? message.dateMs ?? message.date_ms ?? null
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString() : null
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? new Date(raw).toISOString() : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed || null
  }
  return null
}

/**
 * Flattens all non-inline attachments across an array of cached messages.
 */
export function buildAttachmentIndex(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return []

  const index = []
  for (let msgIdx = 0; msgIdx < messages.length; msgIdx += 1) {
    const message = messages[msgIdx]
    if (!message || typeof message !== 'object') continue
    const attachments = Array.isArray(message.attachments) ? message.attachments : []
    if (attachments.length === 0) continue

    const rawMsgId = message.messageId ?? message.id ?? message.uid
    const messageId = (typeof rawMsgId === 'string' || typeof rawMsgId === 'number')
      ? String(rawMsgId)
      : ''
    const subject = sanitizeDisplayText(message.subject)
    const sender = normalizeSender(message)
    const date = normalizeDateValue(message)

    for (let attIdx = 0; attIdx < attachments.length; attIdx += 1) {
      const attachment = attachments[attIdx]
      if (!attachment || typeof attachment !== 'object') continue
      if (isInlineAttachment(attachment)) continue

      const rawFilename = attachment.filename ?? attachment.fileName ?? attachment.name ?? ''
      const trimmedFilename = sanitizeDisplayText(rawFilename)
      const rawMime = attachment.mimeType ?? attachment.mime_type ?? attachment.contentType ?? attachment.content_type ?? ''
      const mimeType = normalizeMimeType(rawMime) || 'application/octet-stream'
      const category = classifyAttachmentType(trimmedFilename, mimeType)
      const filename = trimmedFilename || 'attachment'
      const sizeBytes = normalizeSizeBytes(attachment.sizeBytes ?? attachment.size_bytes ?? attachment.size)
      const sha256 = normalizeSha256(attachment.sha256 ?? attachment.hash)
      const rawAttId = attachment.attachmentId ?? attachment.attachment_id ?? attachment.id
      const attachmentId = (typeof rawAttId === 'string' || typeof rawAttId === 'number')
        ? String(rawAttId)
        : null

      const entry = {
        id: `${messageId || `msg-${msgIdx}`}::${attachmentId ?? attIdx}`,
        messageId,
        subject,
        sender,
        date,
        filename,
        mimeType,
        sizeBytes,
        category,
      }
      if (sha256 !== null) {
        entry.sha256 = sha256
      }
      if (attachmentId !== null) {
        entry.attachmentId = attachmentId
      }

      index.push(entry)
    }
  }

  return index
}

/**
 * Computes the deterministic deduplication key for an attachment item.
 * Uses sha256 when present, otherwise normalized filename + sizeBytes.
 */
export function getAttachmentDedupKey(item) {
  if (!item || typeof item !== 'object') return ''
  const sha256 = normalizeSha256(item.sha256)
  if (sha256) return `sha256:${sha256}`
  const filename = typeof item.filename === 'string' ? item.filename.trim().toLowerCase() : ''
  const sizeBytes = normalizeSizeBytes(item.sizeBytes ?? item.size_bytes ?? item.size)
  return `meta:${filename}::${sizeBytes}`
}

/**
 * Groups duplicate attachments by sha256 (when present) or normalized filename + sizeBytes.
 * Returns { duplicateGroups, duplicateCount, reclaimableBytes }.
 */
export function detectDuplicateAttachments(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      duplicateGroups: [],
      duplicateCount: 0,
      reclaimableBytes: 0,
    }
  }

  const buckets = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const key = getAttachmentDedupKey(item)
    if (!key) continue
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = []
      buckets.set(key, bucket)
    }
    bucket.push(item)
  }

  const duplicateGroups = []
  let duplicateCount = 0
  let reclaimableBytes = 0

  for (const [key, groupItems] of buckets.entries()) {
    if (groupItems.length < 2) continue

    const isSha = key.startsWith('sha256:')
    const sizes = groupItems.map((item) => normalizeSizeBytes(item.sizeBytes ?? item.size_bytes ?? item.size))
    const totalBytes = sizes.reduce((sum, s) => sum + s, 0)
    const keptBytes = sizes[0] ?? 0
    const groupReclaimable = Math.max(0, totalBytes - keptBytes)
    const redundantCopies = groupItems.length - 1

    duplicateCount += redundantCopies
    reclaimableBytes += groupReclaimable

    duplicateGroups.push({
      key,
      matchBy: isSha ? 'sha256' : 'name_size',
      sha256: isSha ? key.slice('sha256:'.length) : null,
      filename: typeof groupItems[0].filename === 'string' ? groupItems[0].filename : 'attachment',
      sizeBytes: keptBytes,
      count: groupItems.length,
      duplicateCount: redundantCopies,
      reclaimableBytes: groupReclaimable,
      items: groupItems.slice(),
    })
  }

  duplicateGroups.sort((a, b) => {
    if (b.reclaimableBytes !== a.reclaimableBytes) return b.reclaimableBytes - a.reclaimableBytes
    if (b.count !== a.count) return b.count - a.count
    return a.key.localeCompare(b.key, 'en')
  })

  return {
    duplicateGroups,
    duplicateCount,
    reclaimableBytes,
  }
}

function compareNames(a, b) {
  const nameA = typeof a?.filename === 'string' ? a.filename.toLowerCase() : ''
  const nameB = typeof b?.filename === 'string' ? b.filename.toLowerCase() : ''
  return nameA.localeCompare(nameB, 'en', { numeric: true, sensitivity: 'base' })
}

function compareDatesDesc(a, b) {
  const msA = parseDateMs(a?.date)
  const msB = parseDateMs(b?.date)
  if (msA === msB) return 0
  if (msA === null) return 1
  if (msB === null) return -1
  return msB - msA
}

function compareDatesAsc(a, b) {
  const msA = parseDateMs(a?.date)
  const msB = parseDateMs(b?.date)
  if (msA === msB) return 0
  if (msA === null) return 1
  if (msB === null) return -1
  return msA - msB
}

/**
 * Filters and sorts indexed attachments without mutating the source array.
 * Supports sortBy: 'date_desc' | 'date_asc' | 'size_desc' | 'name_asc'.
 */
export function filterAndSortAttachments(
  items = [],
  {
    query = '',
    category = 'all',
    sender = '',
    minSizeBytes = 0,
    duplicatesOnly = false,
    sortBy = 'date_desc',
  } = {},
) {
  if (!Array.isArray(items) || items.length === 0) return []

  const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const normalizedCategory = typeof category === 'string' && category.trim()
    ? category.trim().toLowerCase()
    : 'all'
  const normalizedSender = typeof sender === 'string' ? sender.trim().toLowerCase() : ''
  const minBytes = Number.isFinite(Number(minSizeBytes)) && Number(minSizeBytes) > 0
    ? Number(minSizeBytes)
    : 0

  let duplicateKeySet = null
  if (duplicatesOnly) {
    const { duplicateGroups } = detectDuplicateAttachments(items)
    duplicateKeySet = new Set(duplicateGroups.map((group) => group.key))
  }

  const filtered = items.filter((item) => {
    if (!item || typeof item !== 'object') return false

    const itemCategory = typeof item.category === 'string' && item.category
      ? item.category.toLowerCase()
      : classifyAttachmentType(item.filename, item.mimeType)
    if (normalizedCategory !== 'all' && itemCategory !== normalizedCategory) {
      return false
    }

    const itemSize = normalizeSizeBytes(item.sizeBytes ?? item.size_bytes ?? item.size)
    if (minBytes > 0 && itemSize < minBytes) {
      return false
    }

    if (normalizedSender) {
      const itemSender = typeof item.sender === 'string' ? item.sender.toLowerCase() : ''
      if (!itemSender.includes(normalizedSender)) return false
    }

    if (duplicateKeySet) {
      const key = getAttachmentDedupKey(item)
      if (!duplicateKeySet.has(key)) return false
    }

    if (normalizedQuery) {
      const haystack = [
        item.filename,
        item.subject,
        item.sender,
        item.mimeType,
        itemCategory,
      ]
        .filter((part) => typeof part === 'string' && part.length > 0)
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(normalizedQuery)) return false
    }

    return true
  })

  const mode = SORT_MODES.includes(sortBy) ? sortBy : 'date_desc'

  return filtered.slice().sort((a, b) => {
    if (mode === 'date_asc') {
      return compareDatesAsc(a, b)
        || compareNames(a, b)
        || String(a.messageId ?? '').localeCompare(String(b.messageId ?? ''), 'en')
    }
    if (mode === 'size_desc') {
      const sizeA = normalizeSizeBytes(a.sizeBytes ?? a.size_bytes ?? a.size)
      const sizeB = normalizeSizeBytes(b.sizeBytes ?? b.size_bytes ?? b.size)
      if (sizeB !== sizeA) return sizeB - sizeA
      return compareDatesDesc(a, b) || compareNames(a, b)
    }
    if (mode === 'name_asc') {
      return compareNames(a, b)
        || compareDatesDesc(a, b)
        || (normalizeSizeBytes(b.sizeBytes) - normalizeSizeBytes(a.sizeBytes))
    }
    // date_desc (default)
    return compareDatesDesc(a, b)
      || compareNames(a, b)
      || String(a.messageId ?? '').localeCompare(String(b.messageId ?? ''), 'en')
  })
}

/**
 * Computes total bytes, total count, and per-category storage breakdown
 * with count, bytes, and sharePct (rounded to 1 decimal place).
 */
export function summarizeAttachmentStorage(items = []) {
  const validItems = Array.isArray(items)
    ? items.filter((item) => item && typeof item === 'object')
    : []

  const counts = Object.create(null)
  const bytesByCat = Object.create(null)
  for (const cat of ATTACHMENT_CATEGORIES) {
    counts[cat] = 0
    bytesByCat[cat] = 0
  }

  let totalBytes = 0
  for (const item of validItems) {
    const rawCat = typeof item.category === 'string' ? item.category.toLowerCase() : ''
    const cat = ATTACHMENT_CATEGORIES.includes(rawCat)
      ? rawCat
      : classifyAttachmentType(item.filename, item.mimeType)
    const size = normalizeSizeBytes(item.sizeBytes ?? item.size_bytes ?? item.size)
    counts[cat] += 1
    bytesByCat[cat] += size
    totalBytes += size
  }

  const byCategory = {}
  const breakdown = []
  for (const cat of ATTACHMENT_CATEGORIES) {
    const count = counts[cat]
    const bytes = bytesByCat[cat]
    const sharePct = totalBytes > 0 ? Math.round((bytes / totalBytes) * 1000) / 10 : 0
    byCategory[cat] = { count, bytes, sharePct }
    if (count > 0) {
      breakdown.push({ category: cat, count, bytes, sharePct })
    }
  }

  breakdown.sort((a, b) => {
    if (b.bytes !== a.bytes) return b.bytes - a.bytes
    if (b.count !== a.count) return b.count - a.count
    return a.category.localeCompare(b.category, 'en')
  })

  return {
    totalBytes,
    totalCount: validItems.length,
    byCategory,
    breakdown,
  }
}

/**
 * Deterministic human-readable byte size formatter (binary 1024 units).
 */
export function formatAttachmentBytes(value) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) bytes = 0
  let unitIndex = 0
  while (bytes >= 1024 && unitIndex < units.length - 1) {
    bytes /= 1024
    unitIndex += 1
  }
  if (unitIndex === 0) return `${Math.round(bytes)} B`
  const rounded = Math.round(bytes * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} ${units[unitIndex]}`
}
