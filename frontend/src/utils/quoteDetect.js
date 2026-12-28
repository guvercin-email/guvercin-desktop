// Quoted-reply and signature detection for the reading pane.
//
// Two entry points:
//  - splitPlainQuote(text): lossless split of a plain-text body into the
//    part the reader wrote, its signature and the trailing quoted history.
//  - foldHtmlQuotes(html) / foldQuotesInDocument(doc): wrap the trailing quoted
//    history (and stand-alone signatures) of an HTML body in
//    <details class="guv-quote-fold"> so it starts collapsed. Nothing is
//    removed: the text stays in the DOM, and print shows it expanded.
//
// Safety invariant shared by both: nothing is folded unless meaningful
// non-quoted content precedes it. A message that is entirely quoted (or
// entirely signature) is always shown in full.

const MEANINGFUL_RE = /[\p{L}\p{N}]/u

/** True when the text contains at least one letter or digit. */
export function hasMeaningfulText(text) {
  return MEANINGFUL_RE.test(`${text || ''}`)
}

// ---------------------------------------------------------------------------
// Quote headers ("attribution lines")
// ---------------------------------------------------------------------------

// Gmail and most clients wrap long attribution lines, so headers are matched
// against up to three joined lines. Each pattern must match the whole joined
// string, which keeps ordinary prose that merely mentions "wrote" out.
const QUOTE_HEADER_PATTERNS = [
  // EN: "On Mon, 3 Jun 2024 at 10:00, Ada <ada@example.com> wrote:"
  /^On\b.{4,300}\bwrote:$/i,
  // TR: "3 Haz 2024 Pzt, 10:00 tarihinde Ada <ada@example.com> şunu yazdı:"
  /^.{0,200}\btarihinde\b.{1,300}\byazd[ıi]:$/iu,
  // DE: "Am Mo., 3. Juni 2024 um 10:00 Uhr schrieb Ada <ada@example.com>:"
  /^Am\b.{4,300}\bschrieb\b.{0,300}:$/i,
  // FR: "Le lun. 3 juin 2024 à 10:00, Ada <ada@example.com> a écrit :"
  /^Le\b.{4,300}\ba écrit\s?:$/i,
  // ES: "El lun, 3 jun 2024 a las 10:00, Ada (<ada@example.com>) escribió:"
  /^El\b.{4,300}\bescribió:$/i,
  // NL: "Op ma 3 jun. 2024 om 10:00 schreef Ada <ada@example.com>:"
  /^Op\b.{4,300}\bschreef\b.{0,300}:$/i,
]

const ORIGINAL_MESSAGE_RE = /^\s*-{2,}\s*(?:Original Message|Ursprüngliche Nachricht|Orijinal (?:İleti|Mesaj)|Özgün ileti|Message d'origine|Mensaje original|Oorspronkelijk bericht)\s*-{2,}\s*$/iu
const UNDERSCORE_RULE_RE = /^\s*_{10,}\s*$/
// Outlook-style header block: From:, then Sent:/Date:, then To:/Subject:.
const HEADER_FROM_RE = /^\s*\*?(?:From|Von|Kimden|De|Van|Da)\*?\s*:\s*\S/iu
const HEADER_SENT_RE = /^\s*\*?(?:Sent|Date|Gesendet|Datum|Gönderildi|Gönderilme|Tarih|Envoyé|Enviado|Verzonden|Inviato)\*?\s*:\s*\S/iu
const HEADER_TO_RE = /^\s*\*?(?:To|An|Kime|À|Para|Aan|A|Subject|Betreff|Konu|Objet|Asunto|Onderwerp|Oggetto)\*?\s*:/iu

const SIGNATURE_DELIMITER_RE = /^-- ?$/
const MOBILE_SIGNATURE_RE = /^(?:Sent from my \S.{0,40}|Get Outlook for \S.{0,30}|Von meinem \S.{0,40} gesendet|\S.{0,30}(?:'?(?:umdan|imden|undan|inden|dan|den)) gönderildi)$/iu

function normalizeHeaderCandidate(value) {
  return `${value || ''}`.replace(/\s+/g, ' ').trim()
}

/** True when the given (possibly multi-line) string is a reply attribution line. */
export function isQuoteHeader(text) {
  const candidate = normalizeHeaderCandidate(text)
  if (!candidate || candidate.length > 400) return false
  return QUOTE_HEADER_PATTERNS.some((re) => re.test(candidate))
}

// ---------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------

function splitLinesKeepEnds(text) {
  const lines = []
  const re = /[^\n]*\n|[^\n]+$/g
  let match
  while ((match = re.exec(text)) !== null) {
    if (match[0] === '') break
    lines.push(match[0])
  }
  return lines
}

const stripEol = (line) => line.replace(/\r?\n$/, '')
const isBlank = (line) => stripEol(line).trim() === ''
const isQuotedLine = (line) => /^\s*>/.test(line)

/**
 * Index of the line where an attribution header starts if the header ends on
 * `endIndex` (headers wrap over at most three lines), else -1.
 */
function headerStartEndingAt(lines, endIndex) {
  for (let span = 1; span <= 3; span += 1) {
    const start = endIndex - span + 1
    if (start < 0) break
    const joined = lines.slice(start, endIndex + 1).map(stripEol).join(' ')
    if (isQuoteHeader(joined)) return start
  }
  return -1
}

function isOutlookHeaderBlock(lines, index) {
  if (!HEADER_FROM_RE.test(stripEol(lines[index]))) return false
  let sawSent = false
  for (let i = index + 1; i < Math.min(lines.length, index + 6); i += 1) {
    const line = stripEol(lines[i])
    if (HEADER_SENT_RE.test(line)) sawSent = true
    else if (sawSent && HEADER_TO_RE.test(line)) return true
  }
  return false
}

function hasContentAfter(lines, index) {
  for (let i = index + 1; i < lines.length; i += 1) {
    if (!isBlank(lines[i])) return true
  }
  return false
}

/** Line index where the trailing quoted history begins, or -1. */
function findPlainQuoteStart(lines) {
  // 1) Attribution header or Outlook separator/header block: everything from
  //    there on is the previous message.
  for (let i = 0; i < lines.length; i += 1) {
    const line = stripEol(lines[i])
    if (ORIGINAL_MESSAGE_RE.test(line) && hasContentAfter(lines, i)) return i
    if (UNDERSCORE_RULE_RE.test(line)) {
      let next = i + 1
      while (next < lines.length && isBlank(lines[next])) next += 1
      if (next < lines.length && isOutlookHeaderBlock(lines, next)) return i
    }
    if (isOutlookHeaderBlock(lines, i)) return i
    if (isQuotedLine(line)) continue
    const headerStart = headerStartEndingAt(lines, i)
    if (headerStart >= 0 && hasContentAfter(lines, i)) {
      // Only treat it as a quote header when quoted lines follow it.
      let next = i + 1
      while (next < lines.length && isBlank(lines[next])) next += 1
      if (next < lines.length && isQuotedLine(lines[next])) return headerStart
    }
  }

  // 2) A trailing run of "> " lines (blank lines allowed inside). Interleaved
  //    replies keep their quotes visible: only the tail is folded.
  let end = lines.length - 1
  while (end >= 0 && isBlank(lines[end])) end -= 1
  if (end < 0 || !isQuotedLine(lines[end])) return -1
  let start = end
  while (start - 1 >= 0 && (isQuotedLine(lines[start - 1]) || isBlank(lines[start - 1]))) start -= 1
  while (start < end && isBlank(lines[start])) start += 1
  // Pull in an attribution header right above the quoted run.
  let above = start - 1
  while (above >= 0 && isBlank(lines[above])) above -= 1
  if (above >= 0) {
    const headerStart = headerStartEndingAt(lines, above)
    if (headerStart >= 0) return headerStart
  }
  return start
}

function findSignatureStart(lines, limit) {
  for (let i = limit - 1; i >= 0; i -= 1) {
    if (SIGNATURE_DELIMITER_RE.test(stripEol(lines[i]))) return i
  }
  // A lone mobile footer ("Sent from my iPhone") right before the quote/end.
  let last = limit - 1
  while (last >= 0 && isBlank(lines[last])) last -= 1
  if (last >= 0 && MOBILE_SIGNATURE_RE.test(stripEol(lines[last]).trim())) return last
  return -1
}

/**
 * Split a plain-text body into { main, signature, quote }.
 *
 * The split is lossless (`main + signature + quote === text`). `hasFold` is
 * true when something can be collapsed; when the body holds no meaningful text
 * outside the quote/signature everything stays in `main`.
 */
export function splitPlainQuote(text) {
  const source = typeof text === 'string' ? text : `${text ?? ''}`
  const whole = { main: source, signature: '', quote: '', hasFold: false }
  if (!source.trim()) return whole

  const lines = splitLinesKeepEnds(source)
  const quoteIndex = findPlainQuoteStart(lines)
  const limit = quoteIndex >= 0 ? quoteIndex : lines.length
  const signatureIndex = findSignatureStart(lines, limit)
  const mainEnd = signatureIndex >= 0 ? signatureIndex : limit

  const main = lines.slice(0, mainEnd).join('')
  // Safety invariant: never hide everything.
  if (!hasMeaningfulText(main)) return whole

  const signature = lines.slice(mainEnd, limit).join('')
  const quote = lines.slice(limit).join('')
  if (!signature && !quote) return whole
  return { main, signature, quote, hasFold: true }
}

/**
 * Number of lines in a folded plain-text quote, for the toggle's label. Blank
 * lines inside the quote and its attribution line ("On … wrote:") count;
 * trailing blank lines do not. 0 when there is nothing quoted.
 */
export function countQuoteLines(quote) {
  const trimmed = `${quote ?? ''}`.replace(/\s+$/, '')
  if (!trimmed) return 0
  return trimmed.split(/\r\n|\n|\r/).length
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

export const QUOTE_FOLD_CLASS = 'guv-quote-fold'
export const SIGNATURE_FOLD_CLASS = 'guv-signature-fold'
const STYLE_ID = 'guv-quote-fold-style'
const FOLDED_ATTR = 'data-guv-quotes-folded'

export const QUOTE_FOLD_CSS = `
details.${QUOTE_FOLD_CLASS}{margin:8px 0}
details.${QUOTE_FOLD_CLASS}>summary{display:inline-flex;align-items:center;gap:6px;cursor:pointer;list-style:none;padding:1px 8px;border-radius:9px;border:1px solid rgba(128,128,128,.45);font:12px/1.6 system-ui,-apple-system,sans-serif;color:#666;background:rgba(128,128,128,.12);user-select:none}
details.${QUOTE_FOLD_CLASS}>summary::-webkit-details-marker{display:none}
details.${QUOTE_FOLD_CLASS}>summary:focus-visible{outline:2px solid #3b82f6;outline-offset:2px}
details.${QUOTE_FOLD_CLASS}>summary .guv-fold-hide{display:none}
details.${QUOTE_FOLD_CLASS}[open]>summary .guv-fold-show{display:none}
details.${QUOTE_FOLD_CLASS}[open]>summary .guv-fold-hide{display:inline}
@media print{
details.${QUOTE_FOLD_CLASS}>summary{display:none}
details.${QUOTE_FOLD_CLASS}::details-content{content-visibility:visible;display:contents}
}
`

// Containers that hold the quoted history itself. Content after them that is
// not quoted means an interleaved reply, so they only fold when trailing.
const CONTAINER_SELECTORS = [
  'div.gmail_quote_container',
  'div.gmail_quote',
  'div.yahoo_quoted',
  'div[id^="yahoo_quoted"]',
  'blockquote[type="cite"]',
]

// Separators that start the quoted history: the original message follows as
// siblings, so everything after them folds.
const SEPARATOR_SELECTORS = [
  '#divRplyFwdMsg',
  '#x_divRplyFwdMsg',
]

const SIGNATURE_SELECTORS = [
  'div.gmail_signature',
  '.moz-signature',
  'div#Signature',
  'div#x_Signature',
]

const NON_FLOW_PARENTS = new Set(['TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'UL', 'OL', 'DL', 'SELECT', 'COLGROUP', 'HTML'])

function isElement(node) {
  return !!node && node.nodeType === 1
}

const NON_RENDERED_TAGS = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'TITLE', 'NOSCRIPT'])

function isRenderedText(node) {
  return node.nodeType === 3 && !NON_RENDERED_TAGS.has(node.parentNode?.tagName) && hasMeaningfulText(node.textContent)
}

/** Meaningful rendered text inside an element (ignores <style> and the like). */
function elementHasMeaningfulText(element) {
  if (NON_RENDERED_TAGS.has(element.tagName)) return false
  const walker = element.ownerDocument.createTreeWalker(element, 0x4)
  let node = walker.nextNode()
  while (node) {
    if (isRenderedText(node)) return true
    node = walker.nextNode()
  }
  return false
}

function previousMeaningfulSibling(node) {
  let current = node.previousSibling
  while (current) {
    if (isElement(current) && current.tagName === 'BR') { current = current.previousSibling; continue }
    if (current.nodeType === 3 && !current.textContent.trim()) { current = current.previousSibling; continue }
    if (current.nodeType === 8) { current = current.previousSibling; continue }
    return current
  }
  return null
}

function hasMedia(node) {
  if (!isElement(node)) return false
  if (/^(IMG|VIDEO|SVG|CANVAS|PICTURE)$/i.test(node.tagName)) return true
  return !!node.querySelector?.('img,video,svg,canvas,picture')
}

/** Meaningful text or media in the body that comes before `point` in document order. */
function hasMeaningfulBefore(doc, point) {
  const walker = doc.createTreeWalker(doc.body, 0x1 | 0x4) // elements + text
  let node = walker.nextNode()
  while (node) {
    if (node === point) return false
    if (node.contains?.(point)) { node = walker.nextNode(); continue }
    if (node.nodeType === 3) {
      if (isRenderedText(node)) return true
    } else if (/^(IMG|VIDEO|CANVAS|PICTURE|SVG)$/i.test(node.tagName)) {
      return true
    }
    node = walker.nextNode()
  }
  return false
}

/** Meaningful text or media after `node` (outside it) in document order. */
function hasMeaningfulAfter(doc, node) {
  let current = node
  while (current && current !== doc.body) {
    let sibling = current.nextSibling
    while (sibling) {
      if (isRenderedText(sibling)) return true
      if (isElement(sibling) && (elementHasMeaningfulText(sibling) || hasMedia(sibling))) return true
      sibling = sibling.nextSibling
    }
    current = current.parentNode
  }
  return false
}

function startsWithHeaderText(element) {
  const text = normalizeHeaderCandidate(element.textContent).slice(0, 120)
  return HEADER_FROM_RE.test(text)
}

function borderTopSeparators(doc) {
  return Array.from(doc.body.querySelectorAll('div[style], p[style]')).filter((el) => {
    const style = (el.getAttribute('style') || '').toLowerCase()
    return /border-top\s*:\s*[^;]*solid/.test(style) && startsWithHeaderText(el)
  })
}

function outermost(elements) {
  return elements.filter((el) => !elements.some((other) => other !== el && other.contains(el)))
}

function documentOrder(a, b) {
  if (a === b) return 0
  // DOCUMENT_POSITION_FOLLOWING = 4
  return a.compareDocumentPosition(b) & 4 ? -1 : 1
}

/** Extend a fold point to an attribution line or rule sitting right before it. */
function extendToHeader(point) {
  let start = point
  for (let i = 0; i < 2; i += 1) {
    const previous = previousMeaningfulSibling(start)
    if (!isElement(previous)) break
    if (previous.tagName === 'HR' || (previous.id || '').endsWith('appendonsend')) { start = previous; continue }
    // Thunderbird puts its (localized) attribution in div.moz-cite-prefix.
    if (previous.classList?.contains('moz-cite-prefix')) { start = previous; continue }
    if (previous.textContent.length < 400 && isQuoteHeader(previous.textContent)) { start = previous; continue }
    break
  }
  return start
}

function collectQuoteCandidates(doc) {
  const body = doc.body
  const candidates = []
  const containers = outermost(CONTAINER_SELECTORS.flatMap((selector) => Array.from(body.querySelectorAll(selector))))
  for (const el of containers) candidates.push({ point: extendToHeader(el), anchor: el, trailingOnly: true })
  const separators = [
    ...SEPARATOR_SELECTORS.flatMap((selector) => Array.from(body.querySelectorAll(selector))),
    ...borderTopSeparators(doc),
  ]
  for (const el of outermost(separators)) {
    candidates.push({ point: extendToHeader(el), anchor: el, trailingOnly: false })
  }
  return candidates.sort((a, b) => documentOrder(a.point, b.point))
}

function createFold(doc, className, showLabel, hideLabel) {
  const details = doc.createElement('details')
  details.className = className
  const summary = doc.createElement('summary')
  const dots = doc.createElement('span')
  dots.setAttribute('aria-hidden', 'true')
  dots.textContent = '•••'
  const show = doc.createElement('span')
  show.className = 'guv-fold-show'
  show.textContent = showLabel
  const hide = doc.createElement('span')
  hide.className = 'guv-fold-hide'
  hide.textContent = hideLabel
  summary.append(dots, show, hide)
  details.appendChild(summary)
  return details
}

/** Move `point` and everything after it (document order) into `details`. */
function wrapFromPoint(doc, point, details) {
  const parent = point.parentNode
  parent.insertBefore(details, point)
  let node = point
  while (node) {
    const next = node.nextSibling
    details.appendChild(node)
    node = next
  }
  // Content following the ancestors of the fold point is quoted history too.
  let ancestor = parent
  while (ancestor && ancestor !== doc.body && !NON_FLOW_PARENTS.has(ancestor.parentNode?.tagName)) {
    let sibling = ancestor.nextSibling
    while (sibling) {
      const next = sibling.nextSibling
      details.appendChild(sibling)
      sibling = next
    }
    ancestor = ancestor.parentNode
  }
}

function canHostFold(node) {
  return !!node?.parentNode && isElement(node.parentNode) && !NON_FLOW_PARENTS.has(node.parentNode.tagName)
}

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = QUOTE_FOLD_CSS
  ;(doc.head || doc.documentElement).appendChild(style)
}

/**
 * Fold quoted history and signatures inside `doc` in place.
 * Returns { quote: boolean, signatures: number }.
 */
export function foldQuotesInDocument(doc, options = {}) {
  const result = { quote: false, signatures: 0 }
  const body = doc?.body
  if (!body || body.hasAttribute(FOLDED_ATTR)) return result
  const labels = {
    showQuote: options.showQuoteLabel || 'Show quoted text',
    hideQuote: options.hideQuoteLabel || 'Hide quoted text',
    showSignature: options.showSignatureLabel || 'Show signature',
    hideSignature: options.hideSignatureLabel || 'Hide signature',
  }

  let quoteFold = null
  for (const candidate of collectQuoteCandidates(doc)) {
    if (!canHostFold(candidate.point)) continue
    if (candidate.trailingOnly && hasMeaningfulAfter(doc, candidate.anchor)) continue
    // Safety invariant: only fold when the sender wrote something above it.
    if (!hasMeaningfulBefore(doc, candidate.point)) break
    quoteFold = createFold(doc, QUOTE_FOLD_CLASS, labels.showQuote, labels.hideQuote)
    wrapFromPoint(doc, candidate.point, quoteFold)
    result.quote = true
    break
  }

  if (options.foldSignatures !== false) {
    const signatures = outermost(SIGNATURE_SELECTORS.flatMap((selector) => Array.from(body.querySelectorAll(selector))))
    for (const signature of signatures) {
      if (quoteFold?.contains(signature)) continue
      if (!canHostFold(signature) || !elementHasMeaningfulText(signature)) continue
      if (!hasMeaningfulBefore(doc, signature)) continue
      const fold = createFold(doc, `${QUOTE_FOLD_CLASS} ${SIGNATURE_FOLD_CLASS}`, labels.showSignature, labels.hideSignature)
      signature.parentNode.insertBefore(fold, signature)
      fold.appendChild(signature)
      result.signatures += 1
    }
  }

  if (result.quote || result.signatures > 0) {
    ensureStyle(doc)
    body.setAttribute(FOLDED_ATTR, '1')
  }
  return result
}

/**
 * Return `html` with its quoted history folded into <details class="guv-quote-fold">.
 * Uses the global DOMParser unless one is passed. Input that cannot be parsed,
 * or that has nothing to fold, is returned unchanged.
 */
export function foldHtmlQuotes(html, options = {}) {
  const source = `${html ?? ''}`
  const Parser = options.DOMParser || globalThis.DOMParser
  if (!source.trim() || typeof Parser !== 'function') return source
  let doc
  try {
    doc = new Parser().parseFromString(source, 'text/html')
  } catch {
    return source
  }
  const result = foldQuotesInDocument(doc, options)
  if (!result.quote && result.signatures === 0) return source
  const doctype = /^\s*<!doctype/i.test(source) ? '<!DOCTYPE html>' : ''
  return `${doctype}${doc.documentElement.outerHTML}`
}
