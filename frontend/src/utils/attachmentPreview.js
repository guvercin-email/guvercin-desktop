import { decodeAttachmentData, fetchAttachmentPreview, hasPreviewIdentity } from './attachmentsApi.js'

export const MAX_PREVIEW_BYTES = 25 * 1024 * 1024
export const MAX_TEXT_BYTES = 128 * 1024
export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024
const MAX_PIXELS = 24_000_000
const MAX_SVG_BYTES = 1024 * 1024

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'])
const textTypes = new Set([
  'text/plain', 'text/markdown', 'text/x-markdown', 'text/log', 'text/x-log', 'text/tab-separated-values',
  'text/javascript', 'application/javascript', 'text/typescript', 'application/typescript', 'text/css',
  'application/json', 'text/json', 'application/ld+json', 'application/x-ndjson', 'application/xml', 'text/xml',
  'application/yaml', 'text/yaml', 'text/x-yaml', 'application/x-sh', 'application/sql', 'text/x-sql',
])
const imageExtensions = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
  ['webp', 'image/webp'], ['svg', 'image/svg+xml'],
])
const textExtension = /^(txt|text|log|md|markdown|json|jsonl|ndjson|tsv|yaml|yml|toml|ini|xml|css|js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|sh|sql|php|diff|patch)$/
const codeType = /^text\/x-(c|c\+\+|csrc|csharp|java|java-source|python|ruby|go|rust|shellscript|sh|php|typescript|diff|patch)$/
const genericType = (type) => !type || type === 'application/octet-stream'
const mimeType = (value) => typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : ''

// Never promote an explicitly unsupported MIME type based on its filename.
export function classifyAttachment({ filename, content_type }, thumbnail = false) {
  const ext = /\.([^.]+)$/.exec(filename)?.[1].toLowerCase() || ''
  if (/^(html?|xhtml|shtml|mht|mhtml|svgz|exe|com|dll|bat|cmd|msi|scr|lnk|jar|zip|rar|7z|gz)$/.test(ext)) return null
  let type = mimeType(content_type)
  if (type === 'image/jpg') type = 'image/jpeg'
  const expected = imageExtensions.get(ext) || (ext === 'pdf' ? 'application/pdf' : null)
  if (genericType(type)) {
    type = expected || (ext === 'csv' ? 'text/csv' : textExtension.test(ext) ? 'text/plain' : '')
  }
  if (expected && type !== expected) return null
  if ((textExtension.test(ext) || ext === 'csv') && (imageTypes.has(type) || type === 'application/pdf')) return null
  if (imageTypes.has(type) || (thumbnail && type === 'image/avif')) return { kind: 'image', type }
  if (type === 'application/pdf') return { kind: 'pdf', type }
  if (type === 'text/csv' || type === 'application/csv' || (ext === 'csv' && type === 'text/plain')) {
    return { kind: 'csv', type }
  }
  if (textTypes.has(type) || codeType.test(type)) return { kind: 'text', type }
  return null
}

function byteLimit(type, thumbnail) {
  if (type === 'image/svg+xml') return MAX_SVG_BYTES
  return thumbnail ? MAX_THUMBNAIL_BYTES : MAX_PREVIEW_BYTES
}

export function canPreviewAttachment(attachment, thumbnail = false) {
  const format = classifyAttachment(attachment, thumbnail)
  if (!format || (thumbnail && (format.kind !== 'image' || format.type === 'image/svg+xml'))) return false
  const size = attachment.size_bytes ?? attachment.size
  const limit = byteLimit(format.type, thumbnail)
  if (!Number.isSafeInteger(size) || size < 0 || size > limit) return false
  const data = attachment.data_base64
  if (data == null) return hasPreviewIdentity(attachment)
  if (typeof data !== 'string' || data.length > Math.ceil(limit / 3) * 4) return false
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor((data.length - padding) * 3 / 4) === size
}

// Stop reading as soon as a text prefix is complete. Never fall back to blob()
// or arrayBuffer() on an unbounded response, even with a small Content-Length.
async function readPreview(response, format, limit, cap, signal) {
  const length = response.headers.get('content-length')
  const type = mimeType(response.headers.get('content-type'))
  const reader = response.body?.getReader()
  let done = false
  try {
    if (response.status === 404) return { missing: true }
    if (!response.ok || !reader || (length != null && (!/^\d+$/.test(length) || Number(length) > limit))) {
      throw new Error('Invalid preview response')
    }
    if (!genericType(type) && type !== format.type && !(type === 'image/jpg' && format.type === 'image/jpeg')) {
      throw new Error('Unexpected attachment type')
    }
    const chunks = []
    let total = 0
    while (true) {
      signal?.throwIfAborted()
      const chunk = await reader.read()
      signal?.throwIfAborted()
      if (chunk.done) {
        done = true
        break
      }
      const remaining = cap - total
      total += chunk.value.byteLength
      if (total > limit) throw new Error('Preview too large')
      if (total > cap) {
        chunks.push(chunk.value.subarray(0, remaining))
        break
      }
      chunks.push(chunk.value)
    }
    const bytes = new Uint8Array(Math.min(total, cap))
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { bytes, truncated: total > cap }
  } finally {
    if (!done) void reader?.cancel().catch(() => {})
    reader?.releaseLock()
  }
}

function matches(bytes, offset, ascii) {
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false
  }
  return true
}

function jpegDimensions(bytes, view) {
  if (!matches(bytes, 0, '\xff\xd8\xff')) return
  let i = 2
  while (i < bytes.length && bytes[i] === 0xff) {
    while (bytes[i] === 0xff) i++
    const marker = bytes[i++]
    const length = view.getUint16(i)
    if (length < 2 || i + length > bytes.length || marker === 0xda) return
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return [view.getUint16(i + 5), view.getUint16(i + 3)]
    }
    i += length
  }
}

// Read dimensions before passing compressed bytes to an image decoder.
function imageDimensions(bytes, type) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (type === 'image/jpeg') return jpegDimensions(bytes, view)
  if (type === 'image/png' && matches(bytes, 0, '\x89PNG\r\n\x1a\n') && matches(bytes, 12, 'IHDR')) {
    return [view.getUint32(16), view.getUint32(20)]
  }
  if (type === 'image/gif' && (matches(bytes, 0, 'GIF87a') || matches(bytes, 0, 'GIF89a'))) {
    return [view.getUint16(6, true), view.getUint16(8, true)]
  }
  if (type === 'image/webp' && matches(bytes, 0, 'RIFF') && matches(bytes, 8, 'WEBP')) {
    if (matches(bytes, 12, 'VP8X')) {
      const uint24 = (i) => view.getUint16(i, true) + view.getUint8(i + 2) * 65536
      return [uint24(24) + 1, uint24(27) + 1]
    }
    if (matches(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
    }
    if (matches(bytes, 12, 'VP8 ') && matches(bytes, 23, '\x9d\x01\x2a')) {
      return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff]
    }
  }
}

// Only static SVG graphics. Parse as detached XML, never as HTML or inline JSX.
// Reject active content and resource references even if opened outside <img>.
function staticSvg(bytes) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (/<!DOCTYPE|<\?(?!xml\s)/i.test(source)) throw new Error('Unsafe SVG')
  const doc = new DOMParser().parseFromString(source, 'image/svg+xml')
  const root = doc.documentElement
  if (!(root instanceof SVGSVGElement)) throw new Error('Invalid SVG')
  for (const node of doc.querySelectorAll('*')) {
    if (node.namespaceURI !== root.namespaceURI || !/^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|text|tspan|title|desc|defs|linearGradient|radialGradient|stop|clipPath)$/.test(node.localName)) {
      throw new Error('Unsupported SVG element')
    }
    for (const { localName, value } of node.attributes) {
      if (/^(on|href$|src$|style$|base$)/i.test(localName) || /\\|\/\*|url\s*\((?!#[\w-]+\))/i.test(value)) {
        throw new Error('Unsafe SVG attribute')
      }
    }
  }
  return new XMLSerializer().serializeToString(root)
}

export function parsePreviewCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  let truncated = false
  function endField() {
    if (row.length < 20) row.push(field)
    else truncated = true
    field = ''
  }
  for (let i = 0; i < text.length; i++) {
    if (rows.length === 100) return { rows, truncated: true }
    const char = text[i]
    if (quoted && char === '"' && text[i + 1] === '"') {
      field += '"'
      i++
    } else if (char === '"' && (quoted || !field)) quoted = !quoted
    else if (!quoted && char === ',') endField()
    else if (!quoted && (char === '\n' || char === '\r')) {
      endField()
      rows.push(row)
      row = []
      if (char === '\r' && text[i + 1] === '\n') i++
    } else field += char
  }
  if (field || row.length || text.endsWith('"')) {
    endField()
    rows.push(row)
  }
  return { rows, truncated }
}

export async function loadAttachmentPreview(attachment, { signal, thumbnail = false } = {}) {
  if (!canPreviewAttachment(attachment, thumbnail)) throw new Error('Unavailable preview')
  const format = classifyAttachment(attachment, thumbnail)
  const { kind, type } = format
  signal?.throwIfAborted()
  const limit = byteLimit(type, thumbnail)
  const cap = kind === 'text' || kind === 'csv' ? MAX_TEXT_BYTES : limit
  const response = attachment.data_base64 == null
    ? await fetchAttachmentPreview(attachment, signal)
    : new Response(decodeAttachmentData(attachment.data_base64, cap + 1))
  const { bytes, truncated, missing } = await readPreview(response, format, limit, cap, signal)
  if (missing) return { kind: 'missing' }
  if (kind === 'text' || kind === 'csv') {
    // Streaming mode leaves an incomplete final code point out of a cut prefix.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
    if (text.includes('\0')) throw new Error('Binary content')
    if (kind === 'text') return { kind, text, truncated }
    const csv = parsePreviewCsv(text)
    return { kind, rows: csv.rows, truncated: truncated || csv.truncated }
  }
  if (kind === 'pdf') {
    if (!matches(bytes, 0, '%PDF-')) throw new Error('Invalid PDF')
  } else if (type === 'image/avif') {
    // Preserve the hub's existing AVIF thumbnails without enabling full previews.
    if (!matches(bytes, 4, 'ftypavif') && !matches(bytes, 4, 'ftypavis')) throw new Error('Invalid AVIF')
  } else if (type === 'image/svg+xml') {
    return { kind, blob: new Blob([staticSvg(bytes)], { type }) }
  } else {
    const [width, height] = imageDimensions(bytes, type) || []
    if (!width || !height || width * height > MAX_PIXELS) throw new Error('Invalid image')
  }
  return { kind, blob: new Blob([bytes], { type }) }
}

// Use opaque pairs only. A translucent surface cannot guarantee contrast over
// arbitrary attachment content behind the dialog.
export function hasPreviewContrast(foreground, background) {
  function luminance(color) {
    const channels = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color)
    if (!channels) return NaN
    const [r, g, b] = channels.slice(1).map((value) => {
      const c = Number(value) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5
}
