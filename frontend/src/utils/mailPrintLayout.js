import { parseFragment } from 'parse5'

const tags = new Set('p div span br hr b strong em i u s small sub sup blockquote pre code ul ol li h1 h2 h3 h4 h5 h6 table caption thead tbody tfoot tr th td'.split(' '))
const discard = new Set('script style iframe object embed form template noscript head title audio video'.split(' '))
const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

function imageMarkup(attrs, allowRemote) {
  const { src = '', alt, width, height, style = '' } = Object.fromEntries(attrs.map(a => [a.name, a.value]))
  const tiny = value => /^\s*0*[01](?:\.0+)?(?:px)?\s*$/i.test(value)
  if (tiny(width) || tiny(height) || /(?:^|;)\s*(?:width|height)\s*:\s*0*[01](?:\.0+)?(?:px)?\s*(?:!important\s*)?(?:;|$)/i.test(style)) return ''
  const url = src.trim()
  const local = /^(?:cid:.+|data:image\/(?:png|gif|jpe?g|webp|avif|bmp)(?:;|,))/i.test(url)
  const remote = /^(?:https?:)?\/\//i.test(url)
  if (remote && !allowRemote) return '<span>[Remote image blocked]</span>'
  if (!local && !remote) return ''
  return `<img src="${escape(url)}" alt="${escape(alt)}">`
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

function label(value) {
  if (Array.isArray(value)) return value.map(label).join(', ')
  if (value && typeof value === 'object') {
    const address = value.address || value.email
    return value.name && address ? `${value.name} <${address}>` : address || value.name || value.text || ''
  }
  return value ?? ''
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
    ['Date', Number.isFinite(+date) ? date.toLocaleString(locale) : message.date],
  ]
  const headers = includeHeaders ? fields.map(([key, value]) => label(value)
    ? `<div><strong>${key}:</strong> ${escape(label(value))}</div>` : '').join('') : ''
  const html = message.html_body || message.html || message.bodyHtml || message.htmlBody
  const body = html ? sanitizePrintHtml(html, options)
    : `<pre>${escape(message.plain_body ?? message.plainBody ?? message.text ?? message.body)}</pre>`
  const files = includeAttachmentsList && Array.isArray(message.attachments)
    ? message.attachments.map(file => `<li>${escape(file?.filename || label(file))}</li>`).join('') : ''
  const notes = options.includePrivateNotes === true && label(message.privateNotes ?? message.private_notes ?? message.privateNote ?? message.private_note)
  return `<article><header><h2>${escape(message.subject || '(No subject)')}</h2>${headers}</header>
<section>${body}</section>
${files ? `<aside>Attachments<ul>${files}</ul></aside>` : ''}
${notes ? `<aside>Private notes<pre>${escape(notes)}</pre></aside>` : ''}</article>`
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
  return `<!doctype html><html lang="${escape(options.locale || 'en')}"><head>
<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: cid:${options.allowRemoteImages === true ? ' https: http:' : ''}; base-uri 'none'; form-action 'none'">
<title>${escape(options.pageTitle || list[0]?.subject || 'guvercin')}</title><style>${styles}</style></head>
<body class="${options.compactMode ? 'compact' : ''}">${list.map(m => article(m, options)).join('\n')}
<footer>guvercin</footer></body></html>`
}

// Approximate wrapped lines on A4. Image height and printer margins vary by device.
export function estimatePrintPageCount(messages, options = {}) {
  return estimateDocumentPages(buildPrintDocument(messages, options), options.compactMode)
}

// Reuse the rendered preview so large threads only need sanitizing once per change.
export function estimateDocumentPages(html, compactMode) {
  const body = html.split('</head>')[1]
  const lines = body.replace(/<img [^>]*>/g, '\n'.repeat(12))
    .replace(/<br>|<\/(?:div|p|li|h2|tr|pre|article)>/g, '\n')
    .replace(/<[^>]*>/g, '').replace(/&\w+;/g, 'x').split('\n')
  const width = compactMode ? 95 : 80
  const count = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width)), 0)
  return Math.ceil(count / (compactMode ? 56 : 40))
}
