import { parseFragment } from 'parse5'

const tags = new Set('p div span br hr b strong em i u s small sub sup blockquote pre code ul ol li h1 h2 h3 h4 h5 h6 table caption thead tbody tfoot tr th td'.split(' '))
const discard = new Set('script style iframe object embed applet form template noscript noembed noframes xmp textarea head title audio video canvas link meta base picture source track button input select option'.split(' '))
const BIDI_AND_CONTROL_RE = /[\u0000-\u001f\u007f\u061c\u202a-\u202e\u2066-\u2069]/g
const TINY_DIMENSION_RE = /^\s*(?:0+(?:\.\d+)?|\.\d+|0*1(?:\.0+)?)\s*(?:px|pt|em|rem|ex|ch|%)?\s*$/i
const ZERO_OPACITY_RE = /^0+(?:\.0+)?$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\u061c\u202a-\u202e\u2066-\u2069\ufffd]/
const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const cleanInline = value => String(value ?? '').replace(BIDI_AND_CONTROL_RE, '')

function isTinyDimension(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 32) return false
  return TINY_DIMENSION_RE.test(trimmed)
}

function hasHiddenOrTinyStyle(style) {
  if (typeof style !== 'string' || !style) return false
  const stripped = style.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const decl of stripped.split(';')) {
    const colon = decl.indexOf(':')
    if (colon <= 0) continue
    const prop = decl.slice(0, colon).trim().toLowerCase()
    const rawVal = decl.slice(colon + 1).replace(/!important\s*$/i, '').trim()
    const val = rawVal.toLowerCase()
    if (prop === 'display' && val === 'none') return true
    if (prop === 'visibility' && val === 'hidden') return true
    if (prop === 'opacity' && ZERO_OPACITY_RE.test(val)) return true
    if ((prop === 'width' || prop === 'height' || prop === 'max-width' || prop === 'max-height') && isTinyDimension(rawVal)) {
      return true
    }
  }
  return false
}

function imageMarkup(attrs, allowRemote) {
  const attrMap = Object.create(null)
  for (const attr of attrs) {
    if (!(attr.name in attrMap)) attrMap[attr.name] = attr.value
  }
  if ('hidden' in attrMap) return ''
  const src = attrMap.src ?? ''
  const alt = attrMap.alt
  const width = attrMap.width ?? ''
  const height = attrMap.height ?? ''
  const style = attrMap.style ?? ''
  if (isTinyDimension(width) || isTinyDimension(height) || hasHiddenOrTinyStyle(style)) return ''
  const url = src.trim()
  if (!url || CONTROL_CHARS_RE.test(url)) return ''
  const local = /^(?:cid:.+|data:image\/(?:png|gif|jpe?g|webp|avif|bmp)(?:;|,))/i.test(url)
  const remote = /^(?:https?:)?\/\//i.test(url)
  if (remote) {
    try {
      const parsed = new URL(url.startsWith('//') ? `https:${url}` : url)
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return ''
      }
    } catch {
      return ''
    }
    if (!allowRemote) return '<span>[Remote image blocked]</span>'
  }
  if (!local && !remote) return ''
  return `<img src="${escape(url)}" alt="${escape(cleanInline(alt))}">`
}

// Rebuild only inert formatting. Parsing never attaches untrusted nodes to a browser document.
export function sanitizePrintHtml(html, { allowRemoteImages = false } = {}) {
  const output = []
  const stack = [parseFragment(String(html ?? ''))]
  while (stack.length) {
    const node = stack.pop()
    if (typeof node === 'string') {
      output.push(node)
      continue
    }
    const tag = node.tagName
    if (node.nodeName === '#text') output.push(escape(node.value))
    if (discard.has(tag) || (tag && node.namespaceURI !== 'http://www.w3.org/1999/xhtml')) continue
    if (tag === 'img') output.push(imageMarkup(node.attrs, allowRemoteImages === true))
    if (tags.has(tag)) {
      output.push(`<${tag}>`)
      if (tag !== 'br' && tag !== 'hr') stack.push(`</${tag}>`)
    }
    for (let i = (node.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(node.childNodes[i])
  }
  return output.join('')
}

function label(value, depth = 0) {
  if (depth > 16) return ''
  if (Array.isArray(value)) return value.map(item => label(item, depth + 1)).join(', ')
  if (value && typeof value === 'object') {
    const address = value.address || value.email
    return value.name && address ? `${value.name} <${address}>` : address || value.name || value.text || ''
  }
  return value ?? ''
}

function formatDateSafely(date, locale) {
  try {
    return date.toLocaleString(locale)
  } catch {
    return date.toLocaleString('en')
  }
}

function timestamp(message) {
  const value = message.date_ms ?? message.dateMs ?? message.date
  return value == null ? NaN : new Date(value).getTime()
}

function article(message, options) {
  const { includeHeaders = true, includeAttachmentsList = true, locale = 'en' } = options
  const date = new Date(timestamp(message))
  const fields = [
    ['From', message.from || { name: message.from_name || message.name, address: message.from_address || message.address }],
    ['To', message.to || message.recipient_to],
    ['Cc', message.cc],
    ['Date', Number.isFinite(+date) ? formatDateSafely(date, locale) : message.date],
  ]
  const headers = includeHeaders ? fields.map(([key, value]) => cleanInline(label(value))
    ? `<div><strong>${key}:</strong> ${escape(cleanInline(label(value)))}</div>` : '').join('') : ''
  const html = message.html_body || message.html || message.bodyHtml || message.htmlBody
  const body = html ? sanitizePrintHtml(html, options)
    : `<pre>${escape(String(message.plain_body ?? message.plainBody ?? message.text ?? message.body ?? '').replace(/[\u061c\u202a-\u202e\u2066-\u2069]/g, ''))}</pre>`
  const files = includeAttachmentsList && Array.isArray(message.attachments)
    ? message.attachments.map(file => `<li>${escape(cleanInline(file?.filename || label(file)))}</li>`).join('') : ''
  const notes = options.includePrivateNotes === true && label(message.privateNotes ?? message.private_notes ?? message.privateNote ?? message.private_note)
  return `<article><header><h2>${escape(cleanInline(message.subject) || '(No subject)')}</h2>${headers}</header>
<section>${body}</section>
${files ? `<aside>Attachments<ul>${files}</ul></aside>` : ''}
${notes ? `<aside>Private notes<pre>${escape(String(notes).replace(/[\u061c\u202a-\u202e\u2066-\u2069]/g, ''))}</pre></aside>` : ''}</article>`
}

const styles = `
@page { margin: 18mm }
body { margin: auto; max-width: 48rem; padding: 2rem; font: 12pt/1.5 Georgia, serif; overflow-wrap: anywhere; color: black; background: white }
header, aside, footer { font: 10pt/1.45 system-ui, sans-serif }
header { margin-bottom: 1em; break-inside: avoid; page-break-inside: avoid; break-after: avoid }
h2 { font-size: 15pt; margin: 0 0 .5em }
article + article, footer, aside { border-top: 1px solid gray; margin-top: 1.5em; padding-top: 1em }
footer { text-align: center; color: dimgray }
pre { white-space: pre-wrap; font: inherit }
img { max-width: 100%; height: auto }
table { width: 100%; table-layout: fixed }
.compact { font-size: 10pt; line-height: 1.25 }
.compact article, .compact p { margin-block: .5em; padding-block: .25em }
@media print {
  body { max-width: none; padding: 0 }
  tr, img { break-inside: avoid }
  p { orphans: 3; widows: 3 }
}`

export function buildPrintDocument(messages, options = {}) {
  const list = [messages].flat().filter(Boolean)
  // Sort dated threads oldest first. Preserve supplied order for incomplete timelines.
  if (list.every(m => Number.isFinite(timestamp(m)))) {
    list.sort((a, b) => timestamp(a) - timestamp(b))
  }
  const safeLocale = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(String(options.locale || ''))
    ? String(options.locale)
    : 'en'
  const normalizedOptions = { ...options, locale: safeLocale }
  return `<!doctype html><html lang="${escape(safeLocale)}"><head>
<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: cid:${options.allowRemoteImages === true ? ' https: http:' : ''}; base-uri 'none'; form-action 'none'">
<title>${escape(cleanInline(options.pageTitle || list[0]?.subject) || 'guvercin')}</title><style>${styles}</style></head>
<body class="${options.compactMode ? 'compact' : ''}">${list.map(m => article(m, normalizedOptions)).join('\n')}
<footer>guvercin</footer></body></html>`
}

// Approximate wrapped lines on A4. Image height and printer margins vary by device.
export function estimatePrintPageCount(messages, options = {}) {
  return estimateDocumentPages(buildPrintDocument(messages, options), options.compactMode)
}

// Reuse the rendered preview so large threads only need sanitizing once per change.
export function estimateDocumentPages(html, compactMode) {
  const source = typeof html === 'string' ? html : ''
  const headIdx = source.indexOf('</head>')
  const body = headIdx === -1 ? source : source.slice(headIdx + 7)
  const lines = body.replace(/<img [^>]*>/g, '\n'.repeat(12))
    .replace(/<br>|<\/(?:div|p|li|h2|tr|pre|article)>/g, '\n')
    .replace(/<[^>]*>/g, '').replace(/&\w+;/g, 'x').split('\n')
  const width = compactMode ? 95 : 80
  const count = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width)), 0)
  return Math.max(1, Math.ceil(count / (compactMode ? 56 : 40)))
}
