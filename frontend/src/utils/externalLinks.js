import { apiFetch } from './api.js'
import { sanitizeLink } from './linkSanitizer.js'
import { mailboxIdentity } from './mailIdentity.js'
import { invoke } from '@tauri-apps/api/core'

const WEB_FALLBACK_KEY = 'guv_link_click_behavior'

export function isProbablyTauri() {
  return typeof window !== 'undefined' && !!(window.__TAURI_INTERNALS__ || window.__TAURI__)
}

function normalizeExternalUrl(input) {
  let u = String(input || '')
  // Some HTML/JS content includes zero-width chars that break URL parsing.
  u = u.replace(/[\u200B-\u200D\uFEFF]/g, '')
  u = u.trim()
  if (!u) return null

  // Protocol-relative URLs (common in HTML emails)
  if (u.startsWith('//')) return `https:${u}`

  if (/^(https?:\/\/|mailto:|tel:)/i.test(u)) {
    return u
  }

  // Common emails/buttons use scheme-less URLs like "www.example.com" or "example.com/path".
  // Normalize to https:// so both open/copy and URL parsing work consistently.
  if (u.toLowerCase().startsWith('www.')) return `https://${u}`

  // Very small heuristic: treat plain domains as https://<domain>
  // (avoid spaces, angle brackets, quotes, and obvious non-domains).
  if (
    /^[a-z0-9.-]+\.[a-z]{2,}(?::\d{2,5})?(?:[/?#][^\s<>"']*)?$/i.test(u)
    && !u.includes('@')
  ) {
    return `https://${u}`
  }

  return null
}

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid', 'igshid',
  '_hsenc', '_hsmi', 'vero_id', 'oly_enc_id', 'oly_anon_id',
])

function isTrackingParam(pair) {
  let name = pair.split('=', 1)[0]
  try {
    name = decodeURIComponent(name)
  } catch {
    // Malformed escapes: compare the name as written.
  }
  name = name.toLowerCase()
  return name.startsWith('utm_') || TRACKING_PARAMS.has(name)
}

/**
 * Remove known tracking parameters from a web link's query string. The rest of
 * the URL is returned exactly as written: re-serializing it could break signed
 * or unusually encoded links. Non-web URLs are returned unchanged.
 */
export function stripTrackingParams(url) {
  if (typeof url !== 'string' || !/^\s*(?:https?:)?\/\//i.test(url)) return url
  const hashAt = url.indexOf('#')
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt)
  const hash = hashAt === -1 ? '' : url.slice(hashAt)
  const queryAt = beforeHash.indexOf('?')
  if (queryAt === -1) return url
  const pairs = beforeHash.slice(queryAt + 1).split('&')
  const kept = pairs.filter((pair) => !isTrackingParam(pair))
  if (kept.length === pairs.length) return url
  const query = kept.length ? `?${kept.join('&')}` : ''
  return `${beforeHash.slice(0, queryAt)}${query}${hash}`
}

async function tryInvoke(command, args) {
  try {
    return await invoke(command, args)
  } catch {
    return null
  }
}

export function isAllowedExternalUrl(url) {
  return !!normalizeExternalUrl(url)
}

export function getUrlDomain(url) {
  try {
    const normalized = normalizeExternalUrl(url)
    if (!normalized) return null
    const u = new URL(normalized)
    return u.hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Sanitize email HTML to neutralize all external links.
 *
 * Every <a> with an external href gets its href moved to
 * `data-external-href` and replaced with "#", so the browser never
 * attempts to navigate the sandboxed iframe to an external URL.
 * <base> tags and target attributes on links are also stripped.
 *
 * The link interceptor (installIframeLinkInterceptor) reads from
 * data-external-href to present the open/copy prompt.
 */
// Resolve the app's current text color so mail rendered in the
// sandboxed iframe inherits a readable color for the active theme.
// Guarded for non-browser (unit test) environments.
function readThemeCanvas() {
  const fallback = { textColor: '#1a1a1a' }
  try {
    if (typeof document === 'undefined' || !document.documentElement) return fallback
    const root = document.documentElement
    const themeName = (root.dataset.themeBase || root.dataset.theme || '').toLowerCase()
    let isDark
    if (themeName.includes('dark')) isDark = true
    else if (themeName.includes('light')) isDark = false
    else isDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    const text = getComputedStyle(root).getPropertyValue('--c-text-1').trim()
    const textColor = text || (isDark ? '#e8e8e8' : '#1a1a1a')
    return { textColor }
  } catch {
    return fallback
  }
}

/** Marks a document whose remote images were withheld. */
export const BLOCKED_REMOTE_ATTR = 'data-blocked-remote'

const REMOTE_BAR_ID = '__guvercin_remote_bar'

const DEFAULT_REMOTE_LABELS = {
  blocked: 'Remote images in this message were not loaded.',
  load: 'Load images',
}

function isRemoteUrl(value) {
  return /^\s*(https?:)?\/\//i.test(String(value || ''))
}

/**
 * Withhold anything that would make the reading pane talk to the sender's
 * server on open — the tracking-pixel problem. Remote `src` values are parked
 * in `data-blocked-src` (so "load images" can put them back without
 * re-fetching the message) and remote `url()` backgrounds are dropped from
 * inline styles. Returns how many elements were held back.
 */
function blockRemoteAssets(doc) {
  let blocked = 0

  doc.querySelectorAll('img[src]:not([data-guv-cached])').forEach((el) => {
    const src = el.getAttribute('src')
    if (!isRemoteUrl(src)) return
    el.setAttribute('data-blocked-src', src)
    el.removeAttribute('src')
    blocked += 1
  })

  doc.querySelectorAll('[style]').forEach((el) => {
    const style = el.getAttribute('style') || ''
    if (!/url\(/i.test(style)) return
    const stripped = style.replace(/url\(\s*['"]?\s*(?:https?:)?\/\/[^)]*\)/gi, 'none')
    if (stripped === style) return
    el.setAttribute('data-blocked-style', style)
    el.setAttribute('style', stripped)
    blocked += 1
  })

  // Stylesheets the message brings with it can pull remote assets too, and
  // there is no way to rewrite them reliably — drop the external ones.
  doc.querySelectorAll('link[rel~="stylesheet"][href]').forEach((el) => {
    if (!isRemoteUrl(el.getAttribute('href'))) return
    el.remove()
    blocked += 1
  })

  return blocked
}

/**
 * Add the "remote images were not loaded / load images" bar to a document
 * whose assets were withheld.
 *
 * The parent frame handles the button click.
 */
function appendRemoteImageBar(doc, labels, accountId) {
  const body = doc.body
  if (!body) return

  const bar = doc.createElement('div')
  bar.id = REMOTE_BAR_ID
  const text = doc.createElement('span')
  text.textContent = labels.blocked
  const button = doc.createElement('button')
  button.type = 'button'
  if (accountId) button.dataset.accountId = String(accountId)
  button.textContent = labels.load
  bar.appendChild(text)
  bar.appendChild(button)
  body.insertBefore(bar, body.firstChild)

  const style = doc.createElement('style')
  style.textContent =
    `#${REMOTE_BAR_ID}{display:flex !important;align-items:center;gap:.75em;` +
    'flex-wrap:wrap;margin:0 0 1em;padding:.6em .8em;border-radius:6px;' +
    'background:rgba(127,127,127,.16) !important;font:inherit;font-size:.9em}' +
    `#${REMOTE_BAR_ID} button{cursor:pointer;padding:.35em .8em;border-radius:5px;` +
    'border:1px solid currentColor;background:transparent !important;' +
    'color:inherit !important;font:inherit;font-size:inherit}'
  doc.head.appendChild(style)


}

function normalizeMailImageScope(options = {}) {
  const source = options?.message || options?.mail || {}
  const rawAccountId = options?.accountId ?? source?.accountId ?? source?.account_id ?? null
  const accountId = rawAccountId != null && String(rawAccountId).trim() !== ''
    ? String(rawAccountId).trim()
    : null
  const rawMailbox = options?.mailbox ?? options?.folder ?? source?.mailbox ?? source?.folder ?? null
  const mailbox = typeof rawMailbox === 'string' && rawMailbox.trim()
    ? mailboxIdentity(rawMailbox.trim())
    : null
  const rawUid = options?.uid ?? source?.uid ?? source?.id ?? null
  const uid = rawUid != null && String(rawUid).trim() !== ''
    ? String(rawUid).trim()
    : null
  const rawUidValidity = options?.uidValidity ?? options?.uid_validity ?? source?.uidValidity ?? source?.uid_validity
  let uidValidity = null
  if (rawUidValidity !== undefined && rawUidValidity !== null && String(rawUidValidity).trim() !== '') {
    const parsed = Number(rawUidValidity)
    if (Number.isInteger(parsed) && parsed >= 0) uidValidity = parsed
  }
  const rawAttachments = options?.attachments ?? source?.attachments
  let attachmentIds = null
  if (Array.isArray(rawAttachments)) {
    attachmentIds = new Set(
      rawAttachments
        .map((item) => (typeof item === 'object' && item !== null ? item.id : item))
        .filter((id) => id !== undefined && id !== null && String(id).trim() !== '')
        .map((id) => String(id).trim()),
    )
  }
  const rawInlineAssets = options?.inlineAssetIds ?? source?.inlineAssetIds
  let inlineAssetIds = null
  if (Array.isArray(rawInlineAssets) || rawInlineAssets instanceof Set) {
    inlineAssetIds = new Set(
      Array.from(rawInlineAssets)
        .filter((id) => id !== undefined && id !== null && String(id).trim() !== '')
        .map((id) => String(id).trim()),
    )
  }
  return { accountId, mailbox, uid, uidValidity, attachmentIds, inlineAssetIds }
}

function normalizeLocalApiImagePath(src) {
  const trimmed = String(src || '').trim()
  if (!trimmed) return null
  if (/^\/api\//i.test(trimmed)) return trimmed
  if (/^(?:https?:)?\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/api\//i.test(trimmed)) {
    return trimmed.replace(/^(?:https?:)?\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?=\/api\/)/i, '')
  }
  return null
}

function parseLocalAttachmentPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || path.includes('\\')) return null
  let parsedUrl
  try {
    parsedUrl = new URL(path, 'http://local.invalid')
  } catch {
    return null
  }
  if (parsedUrl.origin !== 'http://local.invalid' || parsedUrl.hash) return null
  const match = /^\/api\/(offline|mail)\/(\d+)\/(local-content|content)\/([^/]+)\/attachments\/(\d+)$/.exec(parsedUrl.pathname)
  if (!match) return null
  const [, kind, accountId, segment, rawUid, attachmentId] = match
  if ((kind === 'offline' && segment !== 'local-content') || (kind === 'mail' && segment !== 'content')) {
    return null
  }
  let uid
  try {
    uid = decodeURIComponent(rawUid).trim()
  } catch {
    return null
  }
  if (!uid || uid === '.' || uid === '..' || uid.includes('/') || uid.includes('\\')) return null
  for (const key of parsedUrl.searchParams.keys()) {
    if (key !== 'mailbox' && key !== 'uid_validity') return null
  }
  const mailboxes = parsedUrl.searchParams.getAll('mailbox')
  if (mailboxes.length !== 1 || !mailboxes[0].trim()) return null
  const uidValidities = parsedUrl.searchParams.getAll('uid_validity')
  if (uidValidities.length > 1) return null
  let uidValidity = null
  if (uidValidities.length === 1) {
    if (!/^\d+$/.test(uidValidities[0])) return null
    uidValidity = Number(uidValidities[0])
    if (!Number.isSafeInteger(uidValidity) || uidValidity < 0) return null
  }
  return {
    accountId,
    uid,
    attachmentId,
    mailbox: mailboxIdentity(mailboxes[0].trim()),
    uidValidity,
  }
}

function parseInlineAssetPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || path.includes('\\')) return null
  let parsedUrl
  try {
    parsedUrl = new URL(path, 'http://local.invalid')
  } catch {
    return null
  }
  if (parsedUrl.origin !== 'http://local.invalid' || parsedUrl.hash || parsedUrl.search) return null
  const match = /^\/api\/offline\/(\d+)\/inline-assets\/([\w-]+)$/.exec(parsedUrl.pathname)
  if (!match) return null
  return { accountId: match[1], assetId: match[2] }
}

function isAllowedProxyImagePath(path, scope) {
  if (typeof path !== 'string' || !path.startsWith('/api/mail/') || path.includes('\\')) return false
  let parsedUrl
  try {
    parsedUrl = new URL(path, 'http://local.invalid')
  } catch {
    return false
  }
  if (parsedUrl.origin !== 'http://local.invalid' || parsedUrl.hash) return false
  const match = /^\/api\/mail\/(\d+)\/proxy-image$/.exec(parsedUrl.pathname)
  if (!match) return false
  if (scope?.accountId !== null && scope?.accountId !== undefined && match[1] !== scope.accountId) return false
  for (const key of parsedUrl.searchParams.keys()) {
    if (key !== 'url') return false
  }
  const urls = parsedUrl.searchParams.getAll('url')
  if (urls.length !== 1) return false
  try {
    const target = new URL(urls[0])
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
    const host = target.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return false
    return true
  } catch {
    return false
  }
}

export function isAllowedAttachmentImagePath(rawPath, options = {}) {
  const path = normalizeLocalApiImagePath(rawPath)
  if (!path) return false
  const scope = normalizeMailImageScope(options)

  const attachment = parseLocalAttachmentPath(path)
  if (attachment) {
    if (!scope.accountId || !scope.mailbox || !scope.uid) return false
    if (attachment.accountId !== scope.accountId) return false
    if (attachment.uid !== scope.uid) return false
    if (attachment.mailbox !== scope.mailbox) return false
    if (scope.uidValidity !== null) {
      if (scope.uidValidity > 0) {
        if (attachment.uidValidity !== scope.uidValidity) return false
      } else if (attachment.uidValidity !== null && attachment.uidValidity !== 0) {
        return false
      }
    }
    if (scope.attachmentIds !== null && !scope.attachmentIds.has(attachment.attachmentId)) {
      return false
    }
    return true
  }

  const inlineAsset = parseInlineAssetPath(path)
  if (inlineAsset) {
    return Boolean(
      scope.accountId
      && inlineAsset.accountId === scope.accountId
      && scope.inlineAssetIds !== null
      && scope.inlineAssetIds.has(inlineAsset.assetId),
    )
  }

  return false
}

/**
 * Put back what blockRemoteAssets() withheld, in a live document. Used by the
 * "load images" control so the message does not have to be re-fetched.
 */
export function allowRemoteAssets(doc, accountId, options) {
  if (!doc) return 0
  let restored = 0
  doc.querySelectorAll('[data-blocked-src]').forEach((el) => {
    const url = normalizeExternalUrl(el.getAttribute('data-blocked-src'))
    if (!accountId || !url || !/^https?:/i.test(url)) return
    el.setAttribute('data-guv-image', `/api/mail/${accountId}/proxy-image?url=${encodeURIComponent(url)}`)
    el.removeAttribute('data-blocked-src')
    restored += 1
  })
  doc.getElementById?.(REMOTE_BAR_ID)?.remove()
  if (doc.body) doc.body.removeAttribute(BLOCKED_REMOTE_ATTR)
  void loadMailImages(doc, { ...options, accountId })
  return restored
}

export async function loadMailImages(doc, options = {}) {
  const scope = normalizeMailImageScope(options)
  const { signal } = options
  const hasMessageScope = Boolean(scope.accountId && scope.mailbox && scope.uid)
  await Promise.all(Array.from(doc?.querySelectorAll('img[data-guv-image]') ?? [], async (img) => {
    const path = img.getAttribute('data-guv-image')
    img.removeAttribute('data-guv-image')
    const allowed = isAllowedProxyImagePath(path, scope)
      || (hasMessageScope
        ? isAllowedAttachmentImagePath(path, scope)
        : (() => {
          const parsed = parseLocalAttachmentPath(path)
          if (!parsed) return false
          if (scope.accountId !== null && parsed.accountId !== scope.accountId) return false
          return true
        })())
    if (!allowed || signal?.aborted) return
    try {
      const response = await apiFetch(path, { signal })
      if (!response.ok) return
      const blob = await response.blob()
      if (signal?.aborted) return
      const mime = blob.type.split(';', 1)[0].trim()
      if (!/^image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/i.test(mime)) return
      const reader = new FileReader()
      reader.onload = () => {
        if (!signal?.aborted) img.setAttribute('src', reader.result)
      }
      await new Promise((resolve) => {
        reader.onloadend = resolve
        reader.readAsDataURL(blob)
      })
    } catch (error) {
      if (!signal?.aborted) console.error('Could not load the mail image:', error)
    }
  }))
}

/** How many remote assets a sanitized document is currently withholding. */
export function countBlockedRemoteAssets(doc) {
  const raw = doc?.body?.getAttribute?.(BLOCKED_REMOTE_ATTR)
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * @param {string} html
 * @param {{ remoteImages?: 'auto'|'block'|'prompt',
 *           labels?: { blocked?: string, load?: string } }} [options]
 *   `auto` loads remote assets, `block` withholds them for good, `prompt`
 *   withholds them behind a "load images" bar. Omitting it withholds them: a
 *   caller that forgets to pass the account preference should fail towards
 *   privacy, not away from it. `labels` supplies translated bar text.
 */
export function sanitizeMailHtml(html, options = {}) {
  if (!html) return html
  const remoteImages = ['auto', 'block', 'prompt'].includes(options.remoteImages)
    ? options.remoteImages
    : 'block'
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')

    const extractUrlFromJs = (js) => {
      let s = String(js || '')
      if (!s) return null
      // Convert common escaped JS string forms to plain URLs.
      s = s.replace(/\\\//g, '/')
      s = s.replace(/\\u002f/gi, '/')
      s = s.replace(/[\u200B-\u200D\uFEFF]/g, '')

      // Try to find a URL-like token in common redirect patterns.
      // Keep it conservative: first matching candidate wins.
      const candidates = []
      // http(s)://... or //example.com/... (protocol-relative)
      const m0 = s.match(/((?:https?:)?\/\/[^\s"'<>]+)/i)
      if (m0?.[1]) candidates.push(m0[1])
      const m2 = s.match(/(mailto:[^\s"'<>]+)/i)
      if (m2?.[1]) candidates.push(m2[1])
      const m3 = s.match(/(tel:[^\s"'<>]+)/i)
      if (m3?.[1]) candidates.push(m3[1])
      const m4 = s.match(/(www\.[^\s"'<>]+)/i)
      if (m4?.[1]) candidates.push(m4[1])
      const m5 = s.match(/(?:^|[="'\s])(?!javascript:)([a-z0-9.-]+\.[a-z]{2,}(?:[^\s"'<>]*)?)/i)
      if (m5?.[1]) candidates.push(m5[1])

      for (const c of candidates) {
        const normalized = normalizeExternalUrl(c)
        if (normalized) return normalized
      }
      return null
    }

    const markElementAsExternalLink = (el, url) => {
      const normalized = normalizeExternalUrl(url)
      if (!normalized) return
      el.setAttribute('data-external-href', stripTrackingParams(normalized))
      if (el.tagName !== 'A') {
        // Make it feel clickable inside the sandboxed iframe.
        if (!el.getAttribute('role')) el.setAttribute('role', 'link')
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0')
        try {
          el.style.cursor = 'pointer'
        } catch {
          // ignore
        }
      }
    }

    // ── Remove dangerous elements ──────────────────────────────────
    // Scripts, iframes, objects, embeds, applets, and forms can all
    // execute code or trick the user into submitting data.
    doc.querySelectorAll(
      'script, iframe, frame, frameset, object, embed, applet, form, link, svg, math, audio, video, source, template, base, meta[http-equiv]'
    ).forEach((el) => el.remove())

    doc.querySelectorAll('*').forEach((el) => {
      for (const attribute of ['data-blocked-src', 'data-blocked-style', 'data-guv-cached', 'data-guv-image', BLOCKED_REMOTE_ATTR]) {
        el.removeAttribute(attribute)
      }
      if (el.id === REMOTE_BAR_ID) el.removeAttribute('id')
      // Remove all on* attributes (onclick, onload, onerror, etc.)
      const attrsToRemove = []
      for (const attr of el.attributes) {
        if (/^on/i.test(attr.name)) {
          // Preserve simple redirect intent (common in "button" emails) as a safe data-external-href.
          const inferred = extractUrlFromJs(attr.value)
          if (inferred) markElementAsExternalLink(el, inferred)
          attrsToRemove.push(attr.name)
        }
      }
      attrsToRemove.forEach((name) => el.removeAttribute(name))

      // Neutralize javascript: hrefs (but not data-external-href ones)
      const href = el.getAttribute('href')
      if (href && /^\s*javascript\s*:/i.test(href)) {
        const inferred = extractUrlFromJs(href)
        if (inferred) markElementAsExternalLink(el, inferred)
        el.setAttribute('href', '#')
      }
      const src = el.getAttribute('src')
      if (src && /^\s*javascript\s*:/i.test(src)) {
        el.removeAttribute('src')
      }

      // Some templates use formaction on <button>/<input> outside real forms.
      const formaction = el.getAttribute('formaction')
      if (formaction) {
        markElementAsExternalLink(el, formaction)
        el.removeAttribute('formaction')
      }

      // Some email builders store the real link in data-* attributes.
      // If present, preserve them as a safe clickable external link.
      const dataLinkCandidates = [
        el.getAttribute('data-external-href'),
        el.getAttribute('data-saferedirecturl'),
        el.getAttribute('data-mce-href'),
        el.getAttribute('data-cke-saved-href'),
        el.getAttribute('data-href'),
        el.getAttribute('data-url'),
        el.getAttribute('data-link'),
      ]
      for (const candidate of dataLinkCandidates) {
        const normalized = normalizeExternalUrl(candidate)
        if (normalized) {
          markElementAsExternalLink(el, normalized)
          break
        }
      }
    })

    // ── Neutralize external links ──────────────────────────────────
    doc.querySelectorAll('a[href], area[href]').forEach((linkEl) => {
      const candidates = [
        linkEl.getAttribute('data-external-href'),
        linkEl.getAttribute('href'),
        linkEl.getAttribute('data-saferedirecturl'),
        linkEl.getAttribute('data-mce-href'),
        linkEl.getAttribute('data-cke-saved-href'),
        linkEl.getAttribute('data-href'),
        linkEl.getAttribute('data-url'),
        linkEl.getAttribute('data-link'),
      ]
      const normalized = candidates.map((c) => normalizeExternalUrl(c)).find(Boolean) || null
      linkEl.removeAttribute('ping')
      linkEl.removeAttribute('href')
      if (normalized) {
        // Store original URL and neutralize the link
        linkEl.setAttribute('data-external-href', stripTrackingParams(normalized))
        linkEl.setAttribute('href', '#')
        linkEl.removeAttribute('target')
        if (linkEl.tagName === 'A') {
          linkEl.style.cursor = 'pointer'
        }
      }
    })

    // Also remove target attributes from any remaining links
    doc.querySelectorAll('a[target]').forEach((anchor) => {
      anchor.removeAttribute('target')
    })

    // ── Neutralize image loading issues ────────────────────────────
    // Sandboxed iframes often have issues with loading="lazy", causing images
    // to flash and disappear or fail to load depending on viewport intersection.
    doc.querySelectorAll('img').forEach((img) => {
      try {
        // If an <img> only provides a srcset (no src), move the first candidate
        // to src so the image remains visible after we strip srcset.
        const currentSrc = img.getAttribute('src')
        const srcset = img.getAttribute('srcset')
        if ((!currentSrc || String(currentSrc).trim() === '') && srcset) {
          // In a srcset candidate the URL ends at whitespace. A comma inside
          // it can be part of a data URL or an ordinary URL path.
          const first = srcset.trim().split(/\s+/, 1)[0].replace(/,+$/, '')
          if (first && !/^\s*javascript\s*:/i.test(first)) {
            img.setAttribute('src', first)
          }
        }
      } catch {
        // ignore any DOM quirks
      }
      const src = img.getAttribute('src') || ''
      const localApiPath = normalizeLocalApiImagePath(src)
      const cachedAsset = localApiPath && isAllowedAttachmentImagePath(localApiPath, options)
      if (cachedAsset) {
        img.removeAttribute('src')
        img.setAttribute('data-guv-image', localApiPath)
        img.setAttribute('data-guv-cached', '')
      } else if (localApiPath) {
        // Reject cross-message, unscoped, or non-attachment local API URLs
        // so they are never preloaded, retained, or proxied.
        img.removeAttribute('src')
      } else if (!/^(?:https?:\/\/|\/\/|cid:|data:image\/(?:png|jpeg|gif|webp|avif);base64,)/i.test(src)) {
        img.removeAttribute('src')
      }
      if (!cachedAsset && !localApiPath && remoteImages === 'auto' && isRemoteUrl(src)) {
        const url = normalizeExternalUrl(src)
        if (options.accountId && url) {
          img.removeAttribute('src')
          img.setAttribute('data-guv-image', `/api/mail/${options.accountId}/proxy-image?url=${encodeURIComponent(url)}`)
        }
      }
      img.removeAttribute('loading')
      // Some emails use srcset which can cause similar issues in WebKit/WebView2
      // if the source resolutions fail or are blocked. We'll strip it to ensure
      // the fallback src is always used reliably.
      img.removeAttribute('srcset')
    })

    // ── Blend mail into the current theme ──────────────────────────
    // Emails render in a sandboxed iframe. Whatever background the message
    // hardcodes (or the UA canvas default) paints a box that stands out
    // from the app — and forcing color-scheme:dark makes the canvas solid
    // black, which is the same problem. Instead make the whole document
    // transparent so the app's real background shows straight through, and
    // force every element to the app's text color so the message stays
    // readable in the active theme. color-scheme:normal keeps the UA from
    // repainting an opaque canvas behind the transparent document.
    const { textColor } = readThemeCanvas()
    let head = doc.head
    if (!head) {
      head = doc.createElement('head')
      doc.documentElement.insertBefore(head, doc.documentElement.firstChild)
    }
    const baseStyle = doc.createElement('style')
    baseStyle.textContent =
      'html,body{color-scheme:normal !important;background:transparent !important}' +
      `html,body,body *{background-color:transparent !important;background-image:none !important;color:${textColor} !important}` +
      'a,a *{color:inherit !important;text-decoration:underline}'
    if (!options.forPrint) {
      // Sender inline !important declarations otherwise survive the reader
      // palette and can leave light text on a light canvas (or vice versa).
      for (const element of doc.querySelectorAll('[style]')) {
        for (const property of ['color', 'background', 'background-color', 'background-image', 'color-scheme', '-webkit-text-fill-color']) {
          if (element.style.getPropertyPriority(property) === 'important' || property === '-webkit-text-fill-color') {
            element.style.removeProperty(property)
          }
        }
      }
      head.appendChild(baseStyle)
    }
    const policy = doc.createElement('meta')
    policy.httpEquiv = 'Content-Security-Policy'
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"
    head.prepend(policy)
    const referrer = doc.createElement('meta')
    referrer.name = 'referrer'
    referrer.content = 'no-referrer'
    head.prepend(referrer)

    // ── Withhold remote assets ─────────────────────────────────────
    // Last, so it also catches the src values moved out of srcset above.
    if (remoteImages !== 'auto') {
      const blocked = blockRemoteAssets(doc)
      if (blocked > 0 && doc.body) {
        doc.body.setAttribute(BLOCKED_REMOTE_ATTR, String(blocked))
        // 'block' is "never load"; only 'prompt' offers the way back.
        if (remoteImages === 'prompt') {
          appendRemoteImageBar(doc, { ...DEFAULT_REMOTE_LABELS, ...(options.labels || {}) }, options.accountId)
        }
      }
    }

    // Serialize back — use the full document including <html>/<head>/<body>
    // so styles/meta are preserved
    return doc.documentElement.outerHTML
  } catch {
    return ''
  }
}

export async function getLinkClickBehavior(url) {
  const domain = url ? getUrlDomain(url) : null
  
  if (isProbablyTauri()) {
    if (domain) {
      const dv = await tryInvoke('get_domain_link_behavior', { domain })
      if (dv === 'open' || dv === 'copy' || dv === 'ask') return dv
    }
    const v = await tryInvoke('get_link_click_behavior', {})
    if (v === 'ask' || v === 'open' || v === 'copy') return v
    return 'ask'
  }

  // Web fallback (using a prefixed key for domains in localStorage if we want, but let's keep it simple for now)
  if (domain) {
    const dv = window.localStorage?.getItem(`${WEB_FALLBACK_KEY}_domain_${domain}`)
    if (dv === 'open' || dv === 'copy' || dv === 'ask') return dv
  }
  const v = window.localStorage?.getItem(WEB_FALLBACK_KEY)
  return v === 'ask' || v === 'open' || v === 'copy' ? v : 'ask'
}

export async function setLinkClickBehavior(value, { throwOnError = false } = {}) {
  const v = value === 'open' || value === 'copy' || value === 'ask' ? value : 'ask'
  if (isProbablyTauri()) {
    const write = throwOnError ? invoke : tryInvoke
    await write('set_link_click_behavior', { behavior: v })
    return
  }
  window.localStorage?.setItem(WEB_FALLBACK_KEY, v)
}

export async function setDomainLinkBehavior(domain, value, { throwOnError = false } = {}) {
  const v = value === 'open' || value === 'copy' || value === 'ask' ? value : 'ask'
  if (!domain) return
  if (isProbablyTauri()) {
    const write = throwOnError ? invoke : tryInvoke
    await write('set_domain_link_behavior', { domain, behavior: v })
    return
  }
  window.localStorage?.setItem(`${WEB_FALLBACK_KEY}_domain_${domain}`, v)
}

export async function removeDomainLinkBehavior(domain, { throwOnError = false } = {}) {
  if (!domain) return
  if (isProbablyTauri()) {
    const write = throwOnError ? invoke : tryInvoke
    await write('remove_domain_link_behavior', { domain })
    return
  }
  window.localStorage?.removeItem(`${WEB_FALLBACK_KEY}_domain_${domain}`)
}

export async function getAllDomainLinkBehaviors() {
  if (isProbablyTauri()) {
    return (await tryInvoke('get_all_domain_link_behaviors', {})) || {}
  }
  
  // Web fallback
  const results = {}
  const prefix = `${WEB_FALLBACK_KEY}_domain_`
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key.startsWith(prefix)) {
      results[key.slice(prefix.length)] = localStorage.getItem(key)
    }
  }
  return results
}

// Check canonical hosts in both the prompt and the web fallback. Only the
// native command can additionally check the addresses returned by DNS.
export function isAllowedPeekUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\/[^/?#]/i.test(url) || /[\s\p{Cc}\\]/u.test(url)) return false
  if (/^https?:\/\/[^/?#]*@/i.test(url)) return false
  let host
  try {
    host = new URL(url).hostname.replace(/\.$/, '')
  } catch {
    return false
  }

  // URL normalizes abbreviated, integer, hexadecimal and octal IPv4 first.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || (b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113))
  }
  if (host.startsWith('[')) {
    const [a, b] = host.slice(1, -1).split(':', 2).map((part) => parseInt(part || '0', 16))
    return a >= 0x2000 && a < 0x3fff && a !== 0x2002
      && !(a === 0x2001 && (b < 0x200 || b === 0xdb8))
  }
  return host.includes('.') && !/(^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(host)
    && host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

export async function openEphemeralPeekUrl(url) {
  if (!isAllowedPeekUrl(url)) return false
  // Match the prompt's tracking removal and signed-query preservation.
  const cleaned = sanitizeLink(url)
  try {
    if (isProbablyTauri()) {
      await invoke('open_ephemeral_peek_window', { url: cleaned })
    } else {
      window.open(cleaned, '_blank', 'noopener,noreferrer')
    }
    return true
  } catch {
    // A failed native preview must never silently open the regular browser.
    return false
  }
}

export async function openExternalUrl(url, { throwOnError = false, preserveUrl = false } = {}) {
  const external = normalizeExternalUrl(url)
  const normalized = preserveUrl ? external : stripTrackingParams(external)
  if (!normalized) {
    if (throwOnError) throw new Error('Invalid external URL.')
    return
  }

  if (isProbablyTauri()) {
    const open = throwOnError ? invoke : tryInvoke
    await open('open_external_url', { url: normalized })
    return
  }

  window.open(normalized, '_blank', 'noopener,noreferrer')
}

export async function copyTextToClipboard(text, { throwOnError = false } = {}) {
  const t = String(text ?? '')
  if (isProbablyTauri()) {
    const copy = throwOnError ? invoke : tryInvoke
    await copy('copy_to_clipboard', { text: t })
    return
  }

  if (navigator?.clipboard?.writeText) {
    await navigator.clipboard.writeText(t)
    return
  }

  const el = document.createElement('textarea')
  el.value = t
  el.setAttribute('readonly', 'true')
  el.style.position = 'fixed'
  el.style.left = '-9999px'
  document.body.appendChild(el)
  try {
    el.select()
    const copied = document.execCommand('copy')
    if (!copied && throwOnError) throw new Error('Clipboard copy failed.')
  } finally {
    el.remove()
  }
}

/**
 * Install a link-click interceptor on an iframe's document.
 *
 * This works with sanitizeMailHtml(): links have their original
 * href in data-external-href and their actual href set to "#".
 * When the user clicks a link, the callback receives the original URL.
 *
 * Supports both:
 *   - Sanitized HTML (data-external-href) — preferred, always works
 *   - Unsanitized HTML (regular href) — fallback for legacy callsites
 */
export function installIframeLinkInterceptor(iframe, onUrl, options = {}) {
  if (!iframe) return () => {}

  let disposed = false
  const controller = new AbortController()
  const imageOptions = { ...options, signal: controller.signal }
  let attachedDoc = null
  let handler = null
  let keyHandler = null

  const extractHref = (element) => {
    if (!element?.getAttribute) return null

    // Prefer data-external-href (set by sanitizeMailHtml)
    const externalHref = element.getAttribute('data-external-href')
    const normalizedExternal = normalizeExternalUrl(externalHref)
    if (normalizedExternal) return normalizedExternal

    // Fallback: regular href (for unsanitized HTML)
    const raw = element.getAttribute('href') || ''
    const href = element.href || raw
    const normalizedHref = normalizeExternalUrl(href)
    if (normalizedHref) return normalizedHref
    return null
  }

  const findAnchorFromEvent = (event) => {
    const path = typeof event?.composedPath === 'function' ? event.composedPath() : null
    if (Array.isArray(path)) {
      for (const node of path) {
        if (!node || node === window) continue
        const el = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node
        if (el?.getAttribute?.('data-external-href')) return el
        if ((el?.tagName === 'A' || el?.tagName === 'AREA') && el.getAttribute?.('href')) return el
        const clickable = el?.closest?.('[data-external-href], a[href], area[href]')
        if (clickable) return clickable
      }
    }
    const target = event?.target
    const elementTarget = target?.nodeType === Node.TEXT_NODE ? target.parentElement : target
    return elementTarget?.closest?.('[data-external-href], a[href], area[href]') || null
  }

  const tryAttach = () => {
    if (disposed) return
    const doc = iframe.contentDocument
    if (!doc || doc === attachedDoc) return

    attachedDoc = doc
    void loadMailImages(doc, imageOptions)
    handler = (event) => {
      try {
        const remoteButton = doc.getElementById(REMOTE_BAR_ID)?.querySelector('button')
        if (remoteButton && event.target === remoteButton) {
          if (event.type === 'click' && event.isTrusted) {
            allowRemoteAssets(doc, remoteButton.dataset.accountId, imageOptions)
          }
          return
        }
        const anchor = findAnchorFromEvent(event)
        if (!anchor) return

        const href = extractHref(anchor)
        if (!href) return

        event.preventDefault()
        event.stopImmediatePropagation?.()
        event.stopPropagation()
        onUrl?.(href)
      } catch {
        // ignore
      }
    }

    keyHandler = (event) => {
      try {
        const key = event?.key
        if (key !== 'Enter' && key !== ' ') return
        const active = doc.activeElement
        const element = active?.closest?.('[data-external-href], a[href], area[href]') || ((active?.tagName === 'A' || active?.tagName === 'AREA') ? active : null)
        if (!element) return
        const href = extractHref(element)
        if (!href) return
        event.preventDefault()
        event.stopImmediatePropagation?.()
        event.stopPropagation()
        onUrl?.(href)
      } catch {
        // ignore
      }
    }

    doc.addEventListener('click', handler, true)
    doc.addEventListener('auxclick', handler, true)
    doc.addEventListener('keydown', keyHandler, true)
  }

  tryAttach()

  return () => {
    disposed = true
    controller.abort()
    try {
      if (attachedDoc && handler) {
        attachedDoc.removeEventListener('click', handler, true)
        attachedDoc.removeEventListener('auxclick', handler, true)
      }
      if (attachedDoc && keyHandler) {
        attachedDoc.removeEventListener('keydown', keyHandler, true)
      }
    } catch {
      // ignore
    }
  }
}
