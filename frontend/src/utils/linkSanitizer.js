const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'mc_eid', 'mc_cid',
  'yclid', 'igshid', '_hsenc', '_hsmi', 'mkt_tok', 'vero_id', 'oly_enc_id', 'oly_anon_id',
])

const SIGNATURE_PARAMS = new Set([
  'signature', 'sig', 'hmac', 'x-amz-signature', 'x-goog-signature',
])

const SENSITIVE_PATH = /(?:^|\/)(?:oauth2?|sso|saml|unsubscribe|reset[-_]password|password[-_]reset|magic[-_]link)(?:\/|$)|(?:^|\/)password\/reset(?:\/|$)/i

function decode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function preservesQuery(url, names) {
  const host = url.hostname.replace(/\.$/, '')
  if (host === 'urldefense.com' || host === 'urldefense.proofpoint.com'
    || host === 'safelinks.protection.outlook.com'
    || host.endsWith('.safelinks.protection.outlook.com')) return true

  return names.some((name) => SIGNATURE_PARAMS.has(name))
    || SENSITIVE_PATH.test(decode(url.pathname) ?? url.pathname)
    || (names.includes('code') && names.includes('state'))
}

/**
 * Strip known tracking keys from an HTTP(S) link without reserializing its
 * surviving fields. Signed links and known application/security links keep
 * their original query bytes.
 */
export function analyzeLink(url) {
  const unchanged = { url, removed: 0, preserved: false }
  if (typeof url !== 'string' || !/^(?:https?:)?\/\/[^/?#]/i.test(url)) return unchanged
  if (/[\s\p{Cc}\\]/u.test(url)) return unchanged

  let parsed
  try {
    parsed = new URL(url, 'https://example.invalid')
  } catch {
    return unchanged
  }
  if (parsed.username || parsed.password) return unchanged

  const hashAt = url.indexOf('#')
  const queryAt = url.indexOf('?')
  if (queryAt === -1 || (hashAt !== -1 && queryAt > hashAt)) return unchanged

  const fields = url.slice(queryAt + 1, hashAt === -1 ? undefined : hashAt).split('&')
  const names = fields.map((field) => decode(field.split('=', 1)[0])?.toLowerCase())
  if (preservesQuery(parsed, names)) return { ...unchanged, preserved: true }

  const kept = fields.filter((_, index) => {
    const name = names[index]
    return !name?.startsWith('utm_') && !TRACKING_PARAMS.has(name)
  })
  if (kept.length === fields.length) return unchanged

  const query = kept.length ? `?${kept.join('&')}` : ''
  const fragment = hashAt === -1 ? '' : url.slice(hashAt)
  return {
    url: `${url.slice(0, queryAt)}${query}${fragment}`,
    removed: fields.length - kept.length,
    preserved: false,
  }
}

export function sanitizeLink(url) {
  return analyzeLink(url).url
}
