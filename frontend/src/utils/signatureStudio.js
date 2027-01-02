// 100% local multi-identity signature studio helpers for guvercin v0.10.0.
// Pure deterministic logic with zero network egress and zero DOM dependency.

export const SIGNATURE_PACK_FORMAT = 'guvercin.signatures'
export const SIGNATURE_PACK_VERSION = 2
export const MAX_SIGNATURE_PACK_BYTES = 512 * 1024
export const MAX_SIGNATURES_PER_PACK = 200
export const SIGNATURE_STORAGE_KEY = 'guvercin_signature_studio_v2'

export const ALLOWED_SIGNATURE_TAGS = Object.freeze([
  'p',
  'br',
  'strong',
  'em',
  'a',
  'span',
  'small',
  'ul',
  'li',
])

const ALLOWED_TAG_SET = new Set(ALLOWED_SIGNATURE_TAGS)
const VOID_ALLOWED_TAGS = new Set(['br'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const BIDI_OVERRIDE_RE = /[\u061c\u202a-\u202e\u2066-\u2069]/
const BIDI_OVERRIDE_GLOBAL_RE = /[\u061c\u202a-\u202e\u2066-\u2069]/g

function hasForbiddenOwnKey(obj) {
  if (!obj || typeof obj !== 'object') return false
  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(obj, key)) return true
  }
  return false
}

// Elements whose entire inner text/content must be discarded, not unwrapped.
const DROP_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'template',
  'noscript',
  'noframes',
  'noembed',
  'head',
  'title',
  'textarea',
  'xmp',
])

// Void/media/tracking elements stripped completely.
const DROP_EMPTY_TAGS = new Set([
  'img',
  'picture',
  'source',
  'video',
  'audio',
  'track',
  'canvas',
  'link',
  'meta',
  'base',
  'input',
  'button',
  'select',
  'option',
  'area',
  'map',
  'hr',
  'wbr',
  'param',
])

export const SIGNATURE_VARIABLES = Object.freeze([
  Object.freeze({ key: 'name', token: '{{name}}', label: 'Name' }),
  Object.freeze({ key: 'title', token: '{{title}}', label: 'Title' }),
  Object.freeze({ key: 'company', token: '{{company}}', label: 'Company' }),
  Object.freeze({ key: 'email', token: '{{email}}', label: 'Email' }),
  Object.freeze({ key: 'pgpFingerprint', token: '{{pgpFingerprint}}', label: 'PGP Fingerprint' }),
  Object.freeze({ key: 'pronouns', token: '{{pronouns}}', label: 'Pronouns' }),
])

const SAFE_VARIABLE_KEYS = new Set(SIGNATURE_VARIABLES.map((item) => item.key))
const VARIABLE_TOKEN_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
})

function escapeHtmlText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeHtmlAttr(value) {
  return escapeHtmlText(value)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function decodeHtmlEntities(input) {
  return String(input ?? '').replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,8}));?/g,
    (match, hex, dec, named) => {
      if (hex) {
        const code = parseInt(hex, 16)
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code)
          } catch {
            return ''
          }
        }
        return ''
      }
      if (dec) {
        const code = parseInt(dec, 10)
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code)
          } catch {
            return ''
          }
        }
        return ''
      }
      const lower = named.toLowerCase()
      if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]
      return match
    },
  )
}

function sanitizeHref(rawHref) {
  if (typeof rawHref !== 'string') return null
  const decoded = decodeHtmlEntities(rawHref)
  // Reject any ASCII control characters, newlines, or Unicode bidi overrides
  // (browsers ignore tabs/newlines inside schemes like "java\tscript:").
  const trimmed = decoded.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || BIDI_OVERRIDE_RE.test(trimmed)) return null

  const lower = trimmed.toLowerCase()
  if (lower.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null
      return parsed.href
    } catch {
      return null
    }
  }

  if (lower.startsWith('mailto:')) {
    const rest = trimmed.slice('mailto:'.length)
    if (!rest || /[\s<>"'`\\]/.test(rest)) return null
    if (/^\{\{\s*email\s*\}\}$/.test(rest)) return 'mailto:{{email}}'
    const qIndex = rest.indexOf('?')
    const addressPart = qIndex === -1 ? rest : rest.slice(0, qIndex)
    const queryPart = qIndex === -1 ? '' : rest.slice(qIndex + 1)
    if (queryPart) {
      if (/%0[0ad]/i.test(queryPart) || /(?:^|&)\s*(?:bcc|cc|to|from|reply-to)\s*=/i.test(queryPart)) {
        return null
      }
    }
    if (!addressPart || !addressPart.includes('@')) return null
    const [local, domain, ...extra] = addressPart.split('@')
    if (!local || !domain || extra.length > 0 || !domain.includes('.')) return null
    const normalizedDomain = normalizeDomain(domain)
    if (!normalizedDomain || normalizedDomain.startsWith('*.')) return null
    return `mailto:${rest}`
  }

  return null
}

function parseAttributes(attrSource) {
  const attrs = Object.create(null)
  const len = attrSource.length
  let i = 0

  while (i < len) {
    while (i < len && /[\s/]/.test(attrSource[i])) i += 1
    if (i >= len) break

    const nameStart = i
    while (i < len && !/[\s=/>]/.test(attrSource[i])) i += 1
    const name = attrSource.slice(nameStart, i).toLowerCase()
    if (!name) {
      i += 1
      continue
    }

    while (i < len && /\s/.test(attrSource[i])) i += 1
    let value = ''
    if (attrSource[i] === '=') {
      i += 1
      while (i < len && /\s/.test(attrSource[i])) i += 1
      if (attrSource[i] === '"' || attrSource[i] === "'") {
        const quote = attrSource[i]
        i += 1
        const valStart = i
        while (i < len && attrSource[i] !== quote) i += 1
        value = attrSource.slice(valStart, i)
        if (i < len && attrSource[i] === quote) i += 1
      } else {
        const valStart = i
        while (i < len && !/[\s>]/.test(attrSource[i])) i += 1
        value = attrSource.slice(valStart, i)
      }
    }

    // Never allow event handlers or prototype keys; keep first occurrence.
    if (!name.startsWith('on') && !Object.hasOwn(attrs, name)) {
      attrs[name] = value
    }
  }

  return attrs
}

function findTagEnd(source, startIndex) {
  let i = startIndex
  const len = source.length
  let quote = ''
  while (i < len) {
    const ch = source[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
    i += 1
  }
  return -1
}

/**
 * Sanitizes signature HTML using a strict allowlist of formatting tags:
 * p, br, strong, em, a[href=https/mailto], span, small, ul, li.
 * Strips all scripts, styles, event handlers, tracking pixels, and remote images.
 * Pure, deterministic, zero DOM dependency, and idempotent.
 */
export function sanitizeSignatureHtml(html) {
  if (typeof html !== 'string' || !html) return ''

  const source = html.replace(/\r\n?/g, '\n')
  const len = source.length
  let i = 0
  let out = ''
  let dropDepth = 0
  let dropTag = ''
  const openStack = []
  const openCounts = Object.create(null)
  let emittedAnchorCount = 0

  const pushOpen = (tag, emit) => {
    openStack.push({ tag, emit })
    openCounts[tag] = (openCounts[tag] || 0) + 1
    if (tag === 'a' && emit) emittedAnchorCount += 1
  }

  const popOpen = () => {
    const popped = openStack.pop()
    openCounts[popped.tag] -= 1
    if (popped.tag === 'a' && popped.emit) emittedAnchorCount -= 1
    return popped
  }

  const appendText = (raw) => {
    if (!raw || dropDepth > 0) return
    out += escapeHtmlText(decodeHtmlEntities(raw))
  }

  while (i < len) {
    const lt = source.indexOf('<', i)
    if (lt === -1) {
      appendText(source.slice(i))
      break
    }

    if (lt > i) {
      appendText(source.slice(i, lt))
    }

    // Comments: <!-- ... -->, HTML5 abrupt-closing <!--> / <!--->, and --!>
    if (source.startsWith('<!--', lt)) {
      if (source[lt + 4] === '>') {
        i = lt + 5
        continue
      }
      if (source[lt + 4] === '-' && source[lt + 5] === '>') {
        i = lt + 6
        continue
      }
      const endStd = source.indexOf('-->', lt + 4)
      const endBang = source.indexOf('--!>', lt + 4)
      if (endStd === -1 && endBang === -1) {
        i = len
      } else if (endBang !== -1 && (endStd === -1 || endBang < endStd)) {
        i = endBang + 4
      } else {
        i = endStd + 3
      }
      continue
    }

    // Declarations / CDATA / processing instructions: <!...> or <?...>
    if (source[lt + 1] === '!' || source[lt + 1] === '?') {
      const gt = source.indexOf('>', lt + 2)
      i = gt === -1 ? len : gt + 1
      continue
    }

    // Closing tag or opening tag must start with optional '/' + ASCII letter.
    let cursor = lt + 1
    let isClosing = false
    if (source[cursor] === '/') {
      isClosing = true
      cursor += 1
    }

    if (cursor >= len || !/[a-zA-Z]/.test(source[cursor])) {
      appendText('<')
      i = lt + 1
      continue
    }

    const nameStart = cursor
    while (cursor < len && /[a-zA-Z0-9:-]/.test(source[cursor])) cursor += 1
    const tagName = source.slice(nameStart, cursor).toLowerCase()

    const gt = findTagEnd(source, cursor)
    if (gt === -1) {
      // Malformed unclosed tag; treat literally as text if not dropping.
      appendText(source.slice(lt))
      break
    }

    const rawAttrs = source.slice(cursor, gt)
    const selfClosing = !isClosing && /\/\s*$/.test(rawAttrs)
    i = gt + 1

    // Inside a dropped element (script, style, svg, etc.)
    if (dropDepth > 0) {
      if (tagName === dropTag) {
        if (isClosing) {
          dropDepth -= 1
          if (dropDepth === 0) dropTag = ''
        } else if (!selfClosing) {
          dropDepth += 1
        }
      }
      continue
    }

    // Start of a dropped element
    if (DROP_CONTENT_TAGS.has(tagName)) {
      if (!isClosing && !selfClosing) {
        dropDepth = 1
        dropTag = tagName
      }
      continue
    }

    // Void/media/tracking elements (img, source, link, etc.)
    if (DROP_EMPTY_TAGS.has(tagName)) {
      continue
    }

    // Disallowed non-drop tag: strip tag only, keep inner text
    if (!ALLOWED_TAG_SET.has(tagName)) {
      continue
    }

    // Allowed void tag (<br>)
    if (VOID_ALLOWED_TAGS.has(tagName)) {
      if (!isClosing) out += '<br>'
      continue
    }

    if (isClosing) {
      // Skip unmatched closing tags in O(1) to prevent quadratic stack scans.
      if (!openCounts[tagName]) continue
      for (let s = openStack.length - 1; s >= 0; s -= 1) {
        const entry = openStack[s]
        if (entry.tag === tagName) {
          while (openStack.length > s) {
            const popped = popOpen()
            if (popped.emit) out += `</${popped.tag}>`
          }
          break
        }
      }
      continue
    }

    // Opening allowed tag
    if (tagName === 'a') {
      const hasOpenAnchor = emittedAnchorCount > 0
      const attrs = parseAttributes(rawAttrs)
      const safeHref = !hasOpenAnchor ? sanitizeHref(attrs.href) : null
      if (safeHref) {
        out += `<a href="${escapeHtmlAttr(safeHref)}">`
        if (selfClosing) {
          out += '</a>'
        } else {
          pushOpen('a', true)
        }
      } else if (!selfClosing) {
        // Track un-emitted anchor so its matching </a> is consumed cleanly.
        pushOpen('a', false)
      }
      continue
    }

    out += `<${tagName}>`
    if (selfClosing) {
      out += `</${tagName}>`
    } else {
      pushOpen(tagName, true)
    }
  }

  // Close any unclosed allowed tags in LIFO order.
  while (openStack.length > 0) {
    const entry = popOpen()
    if (entry.emit) out += `</${entry.tag}>`
  }

  return out
}

function readSafeContext(context) {
  const safe = Object.create(null)
  if (!context || typeof context !== 'object') return safe
  for (const key of SAFE_VARIABLE_KEYS) {
    if (Object.hasOwn(context, key) && context[key] != null) {
      safe[key] = String(context[key])
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .replace(BIDI_OVERRIDE_GLOBAL_RE, '')
    } else {
      safe[key] = ''
    }
  }
  return safe
}

function expandVariables(template, safeContext, { escapeHtml = false } = {}) {
  return String(template ?? '').replace(VARIABLE_TOKEN_RE, (token, key) => {
    if (!SAFE_VARIABLE_KEYS.has(key)) return token
    const value = safeContext[key] ?? ''
    return escapeHtml ? escapeHtmlAttr(value) : value
  })
}

function htmlToCleanPlainText(sanitizedHtml) {
  if (!sanitizedHtml) return ''

  // Format anchors so links remain readable in plain text when label differs from URL.
  let text = sanitizedHtml.replace(
    /<a href="([^"]*)">([\s\S]*?)<\/a>/gi,
    (_match, encodedHref, innerHtml) => {
      const href = decodeHtmlEntities(encodedHref)
      const label = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, '')).trim()
      const displayTarget = href.startsWith('mailto:') ? href.slice('mailto:'.length) : href
      if (!label) return displayTarget
      if (label.toLowerCase().includes(displayTarget.toLowerCase())) return label
      return `${label} (${displayTarget})`
    },
  )

  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/ul>/gi, '\n')
    .replace(/<[^>]+>/g, '')

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return text
}

function withRfc3676Delimiter(plainBody) {
  const normalized = String(plainBody ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\n+|\s+$/g, '')
  if (!normalized) return ''
  if (normalized.startsWith('-- \n')) return normalized
  return `-- \n${normalized}`
}

/**
 * Expands safe variables ({{name}}, {{title}}, {{company}}, {{email}},
 * {{pgpFingerprint}}, {{pronouns}}) in both HTML mode (with HTML escaping and
 * strict sanitization) and plain-text mode (with RFC 3676 '-- \n' delimiter).
 */
export function renderSignatureTemplate(signature, context = {}) {
  const record = typeof signature === 'string'
    ? { html: signature, text: '' }
    : (signature && typeof signature === 'object' ? signature : {})

  const safeContext = readSafeContext(context)
  const rawHtml = typeof record.html === 'string' ? record.html : ''
  const rawText = typeof record.text === 'string'
    ? record.text
    : typeof record.plainText === 'string'
      ? record.plainText
      : typeof record.plain === 'string'
        ? record.plain
        : ''

  // Expand with escaping first (so mailto:{{email}} works safely and context values
  // cannot inject markup), then run strict allowlist sanitization.
  const expandedHtml = expandVariables(rawHtml, safeContext, { escapeHtml: true })
  const html = sanitizeSignatureHtml(expandedHtml)

  const plainSource = rawText.trim()
    ? expandVariables(rawText, safeContext, { escapeHtml: false })
    : htmlToCleanPlainText(html)

  const text = withRfc3676Delimiter(plainSource)

  return { html, text, plainText: text }
}

export function normalizeDomain(value) {
  if (typeof value !== 'string') return ''
  let domain = value.trim().toLowerCase()
  if (!domain) return ''

  // Allow email addresses like "alice@acme.example" or "Alice <alice@acme.example>"
  const angleMatch = domain.match(/<([^<>]+)>/)
  if (angleMatch) domain = angleMatch[1].trim()
  const atIndex = domain.lastIndexOf('@')
  if (atIndex !== -1) domain = domain.slice(atIndex + 1).trim()

  // Strip optional wildcard prefix while recording it
  let wildcard = false
  if (domain.startsWith('*.')) {
    wildcard = true
    domain = domain.slice(2)
  }

  // Linear dot trim (avoids polynomial regex backtracking on repeated dots)
  let start = 0
  let end = domain.length
  while (start < end && domain[start] === '.') start += 1
  while (end > start && domain[end - 1] === '.') end -= 1
  domain = domain.slice(start, end)
  if (!domain || domain.length > 253 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    return ''
  }

  return wildcard ? `*.${domain}` : domain
}

export function parseDomainList(input) {
  const rawItems = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;]+/)
      : []

  const unique = []
  const seen = new Set()
  for (const item of rawItems) {
    const normalized = normalizeDomain(item)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      unique.push(normalized)
    }
  }
  return unique
}

function normalizeAccountId(accountId) {
  if (accountId == null || accountId === '') return null
  return String(accountId).trim() || null
}

function domainMatchesRule(recipientDomain, ruleDomain) {
  if (!recipientDomain || !ruleDomain) return 0
  if (ruleDomain.startsWith('*.')) {
    const base = ruleDomain.slice(2)
    if (recipientDomain === base || recipientDomain.endsWith(`.${base}`)) {
      return 1 // wildcard match
    }
    return 0
  }
  return recipientDomain === ruleDomain ? 2 : 0 // exact match outranks wildcard
}

function applyReplyBehavior(candidate, allSignatures, isReply) {
  if (!candidate) return null
  if (!isReply) return candidate
  if (candidate.skipOnReply) return null

  const replyId = typeof candidate.replySignatureId === 'string' ? candidate.replySignatureId.trim() : ''
  if (replyId && replyId !== candidate.id) {
    const replyTarget = allSignatures.find((sig) => sig && sig.id === replyId && sig.enabled !== false)
    if (replyTarget) return replyTarget
  }

  return candidate
}

/**
 * Deterministic auto-selection for compose:
 * (1) explicit recipient-domain match (account-scoped preferred over global, exact over wildcard),
 * (2) account default (respecting skipOnReply / replySignatureId),
 * (3) global default (respecting skipOnReply / replySignatureId),
 * (4) null.
 */
export function selectSignatureForCompose(
  signatures,
  { accountId = null, recipientDomains = [], isReply = false } = {},
) {
  if (!Array.isArray(signatures) || signatures.length === 0) return null

  const active = signatures.filter((sig) => sig && typeof sig === 'object' && sig.enabled !== false)
  if (active.length === 0) return null

  const targetAccountId = normalizeAccountId(accountId)
  const normalizedRecipients = parseDomainList(recipientDomains).map((d) =>
    d.startsWith('*.') ? d.slice(2) : d,
  )

  const eligible = active.filter((sig) => {
    const sigAccount = normalizeAccountId(sig.accountId)
    return sigAccount === null || (targetAccountId !== null && sigAccount === targetAccountId)
  })

  // (1) Explicit recipient-domain match
  if (normalizedRecipients.length > 0) {
    let best = null
    let bestRank = null

    for (let sigIndex = 0; sigIndex < eligible.length; sigIndex += 1) {
      const sig = eligible[sigIndex]
      const rules = parseDomainList(sig.recipientDomains ?? sig.domains ?? [])
      if (rules.length === 0) continue

      const sigAccount = normalizeAccountId(sig.accountId)
      const isAccountScoped = targetAccountId !== null && sigAccount === targetAccountId ? 1 : 0

      for (let recIndex = 0; recIndex < normalizedRecipients.length; recIndex += 1) {
        const recipientDomain = normalizedRecipients[recIndex]
        for (const rule of rules) {
          const matchStrength = domainMatchesRule(recipientDomain, rule)
          if (matchStrength === 0) continue

          // Higher is better: accountScoped > matchStrength (exact > wildcard) > earlier recipient > earlier signature
          const rank = [isAccountScoped, matchStrength, -recIndex, -sigIndex]
          if (
            !bestRank
            || rank[0] > bestRank[0]
            || (rank[0] === bestRank[0] && rank[1] > bestRank[1])
            || (rank[0] === bestRank[0] && rank[1] === bestRank[1] && rank[2] > bestRank[2])
            || (rank[0] === bestRank[0] && rank[1] === bestRank[1] && rank[2] === bestRank[2] && rank[3] > bestRank[3])
          ) {
            best = sig
            bestRank = rank
          }
        }
      }
    }

    if (best) {
      return applyReplyBehavior(best, active, Boolean(isReply))
    }
  }

  // (2) Account default (respecting skipOnReply / replySignatureId)
  if (targetAccountId !== null) {
    const accountDefault = active.find((sig) => {
      const sigAccount = normalizeAccountId(sig.accountId)
      return sigAccount === targetAccountId && Boolean(sig.isAccountDefault || sig.isDefault)
    })
    if (accountDefault) {
      return applyReplyBehavior(accountDefault, active, Boolean(isReply))
    }
  }

  // (3) Global default
  const globalDefault = active.find((sig) => {
    const sigAccount = normalizeAccountId(sig.accountId)
    return Boolean(sig.isGlobalDefault) || (Boolean(sig.isDefault) && sigAccount === null)
  })
  if (globalDefault) {
    return applyReplyBehavior(globalDefault, active, Boolean(isReply))
  }

  // (4) None
  return null
}

function slugId(name, index) {
  const base = String(name || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  return base ? `sig-${base}-${index + 1}` : `sig-${index + 1}`
}

function normalizeSignatureRecord(entry, index, seenIds, { rejectForbiddenKeys = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError(`Invalid signature entry at index ${index}`)
  }
  if (rejectForbiddenKeys && hasForbiddenOwnKey(entry)) {
    throw new TypeError(`Forbidden prototype key in signature entry at index ${index}`)
  }

  const rawName = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!rawName || rawName.length > 100 || /[\u0000-\u001f\u007f]/.test(rawName) || BIDI_OVERRIDE_RE.test(rawName)) {
    throw new TypeError(`Invalid signature name at index ${index}`)
  }

  let id = typeof entry.id === 'string' ? entry.id.trim() : ''
  if (!id || id.length > 80 || !/^[A-Za-z0-9._-]+$/.test(id) || FORBIDDEN_KEYS.has(id) || seenIds.has(id)) {
    let candidate = slugId(rawName, index)
    let suffix = 2
    while (seenIds.has(candidate)) {
      candidate = `${slugId(rawName, index)}-${suffix}`
      suffix += 1
    }
    id = candidate
  }
  seenIds.add(id)

  const html = sanitizeSignatureHtml(typeof entry.html === 'string' ? entry.html : '')
  const rawText = typeof entry.text === 'string'
    ? entry.text
    : typeof entry.plainText === 'string'
      ? entry.plainText
      : ''
  const text = rawText
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(BIDI_OVERRIDE_GLOBAL_RE, '')

  const accountId = normalizeAccountId(entry.accountId)
  const recipientDomains = parseDomainList(entry.recipientDomains ?? entry.domains ?? [])
  const isAccountDefault = Boolean(entry.isAccountDefault) && accountId !== null
  const isGlobalDefault = Boolean(entry.isGlobalDefault)
  const skipOnReply = Boolean(entry.skipOnReply)
  const rawReplyId = typeof entry.replySignatureId === 'string' ? entry.replySignatureId.trim() : ''
  const replySignatureId = rawReplyId && rawReplyId !== id && !FORBIDDEN_KEYS.has(rawReplyId) ? rawReplyId : null

  return {
    id,
    name: rawName,
    html,
    text,
    accountId,
    recipientDomains,
    isAccountDefault,
    isGlobalDefault,
    skipOnReply,
    replySignatureId,
  }
}

/**
 * Builds a deterministic, sanitized local JSON export pack for guvercin signatures.
 */
export function buildSignatureExportPack(signatures) {
  if (!Array.isArray(signatures)) {
    throw new TypeError('Signatures must be an array')
  }
  if (signatures.length > MAX_SIGNATURES_PER_PACK) {
    throw new TypeError('Too many signatures to export')
  }

  const seenIds = new Set()
  const cleanSignatures = signatures.map((entry, index) =>
    normalizeSignatureRecord(entry, index, seenIds),
  )

  return JSON.stringify(
    {
      format: SIGNATURE_PACK_FORMAT,
      version: SIGNATURE_PACK_VERSION,
      signatures: cleanSignatures,
    },
    null,
    2,
  )
}

/**
 * Parses and validates a local JSON signature export pack, stripping all unsafe
 * HTML, tracking pixels, event handlers, and disallowed attributes on import.
 */
export function parseSignatureImportPack(json) {
  if (typeof json !== 'string' || !json.trim()) {
    throw new TypeError('Signature pack must be a non-empty JSON string')
  }
  if (json.length > MAX_SIGNATURE_PACK_BYTES || new TextEncoder().encode(json).length > MAX_SIGNATURE_PACK_BYTES) {
    throw new TypeError('Signature pack exceeds maximum allowed size')
  }

  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new TypeError('Invalid signature pack JSON')
  }

  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || hasForbiddenOwnKey(parsed)
    || !Object.hasOwn(parsed, 'format')
    || !Object.hasOwn(parsed, 'version')
    || !Object.hasOwn(parsed, 'signatures')
    || parsed.format !== SIGNATURE_PACK_FORMAT
    || parsed.version !== SIGNATURE_PACK_VERSION
    || !Array.isArray(parsed.signatures)
    || parsed.signatures.length > MAX_SIGNATURES_PER_PACK
  ) {
    throw new TypeError('Unsupported or invalid guvercin signature pack')
  }

  const seenIds = new Set()
  const signatures = parsed.signatures.map((entry, index) =>
    normalizeSignatureRecord(entry, index, seenIds, { rejectForbiddenKeys: true }),
  )

  return {
    format: SIGNATURE_PACK_FORMAT,
    version: SIGNATURE_PACK_VERSION,
    signatures,
  }
}

export function createEmptySignature({ accountId = null, name = '', id = '' } = {}) {
  const normalizedAccount = normalizeAccountId(accountId)
  return {
    id: id || `sig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    html: '<p><strong>{{name}}</strong><br>{{title}}, {{company}}</p>',
    text: '',
    accountId: normalizedAccount,
    recipientDomains: [],
    isAccountDefault: false,
    isGlobalDefault: false,
    skipOnReply: false,
    replySignatureId: null,
  }
}

export function loadLocalSignatures(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return []
  try {
    const raw = storage.getItem(SIGNATURE_STORAGE_KEY)
    if (!raw) return []
    return parseSignatureImportPack(raw).signatures
  } catch {
    return []
  }
}

export function saveLocalSignatures(signatures, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return false
  try {
    storage.setItem(SIGNATURE_STORAGE_KEY, buildSignatureExportPack(signatures))
    return true
  } catch {
    return false
  }
}
