import {
  apiFetch,
  downloadBlob,
  isNativeDownloadAvailable,
  sanitizeDownloadFilename,
  saveNativeDownload,
} from './api.js'

const SENSITIVE_KEY_PATTERN =
  'password|passwd|pwd|passphrase|secret|access_token|refresh_token|id_token|oauth_token|auth_token|api_token|client_secret|api_key|x-api-key|[a-z0-9_-]+_(?:password|passwd|passphrase|secret|token)'

const PRAGMA_KEY_RE = /\b(PRAGMA\s+(?:rekey|hexkey|key)\s*=\s*)([^;\r\n]+)/gi
const BEARER_RE = /\b(Bearer)[ \t]+([A-Za-z0-9._~+/=-]+)/gi
const AUTH_BASIC_RE = /(Authorization["']?\s*:\s*["']?\s*Basic)[ \t]+([A-Za-z0-9+/=_-]+)/gi
const STANDALONE_BASIC_RE = /\b(Basic)[ \t]+([A-Za-z0-9+/=_-]{8,})\b/g
const URL_CREDENTIAL_RE = /(:\/\/)([^\s/?#"'>)]+@)/g
const QUOTED_KV_RE = new RegExp(
  `((?:["']?)(?:${SENSITIVE_KEY_PATTERN})(?:["']?)\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\2)[^\\r\\n])*)\\2`,
  'gi',
)
const UNQUOTED_KV_RE = new RegExp(
  `(\\b(?:${SENSITIVE_KEY_PATTERN})\\s*[:=]\\s*)([^\\s&;,}\\]\\)"']+)`,
  'gi',
)
const GOOGLE_OAUTH_RE = /\bya29\.[A-Za-z0-9._~+/=-]{4,}/g
const EMAIL_RE =
  /\b[A-Za-z0-9_%+-](?:[A-Za-z0-9._%+-]*[A-Za-z0-9_%+-])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}\b/g

function looksLikeBase64Credential(token) {
  const hasUpper = /[A-Z]/.test(token)
  const hasLower = /[a-z]/.test(token)
  const hasDigit = /\d/.test(token)
  const hasSymbol = /[+/=]/.test(token)
  return (hasUpper && hasLower) || hasDigit || hasSymbol
}

/**
 * Scrubs emails, Bearer/OAuth tokens, Basic auth headers, PRAGMA key lines,
 * URL credentials, and password fields from arbitrary error details or text.
 */
export function redactSensitiveText(input) {
  if (input == null) return ''
  const raw = input instanceof Error
    ? [input.name && input.message ? `${input.name}: ${input.message}` : input.message || String(input), input.stack]
      .filter(Boolean)
      .join('\n')
    : String(input)

  return raw
    .replace(PRAGMA_KEY_RE, '$1[REDACTED]')
    .replace(BEARER_RE, (_, scheme) => `${scheme} [REDACTED]`)
    .replace(AUTH_BASIC_RE, '$1 [REDACTED]')
    .replace(STANDALONE_BASIC_RE, (match, scheme, token) => (
      looksLikeBase64Credential(token) ? `${scheme} [REDACTED]` : match
    ))
    .replace(URL_CREDENTIAL_RE, '$1[REDACTED]@')
    .replace(QUOTED_KV_RE, '$1$2[REDACTED]$2')
    .replace(UNQUOTED_KV_RE, (match, prefix, value) => (
      value === 'null' || value === 'true' || value === 'false' || value === '[REDACTED]'
        ? match
        : `${prefix}[REDACTED]`
    ))
    .replace(GOOGLE_OAUTH_RE, '[REDACTED_TOKEN]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
}

export function redactErrorDetails(error) {
  if (error == null) return null
  if (typeof error === 'string' || error instanceof Error) {
    return { message: redactSensitiveText(error) }
  }
  if (typeof error === 'object') {
    const out = {}
    for (const [key, value] of Object.entries(error)) {
      if (value == null) continue
      if (typeof value === 'string' || value instanceof Error) {
        out[key] = redactSensitiveText(value)
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        out[key] = value
      }
    }
    return out
  }
  return { message: redactSensitiveText(String(error)) }
}

export function buildDiagnosticsFilename(generatedAt) {
  const parsed = generatedAt ? new Date(generatedAt) : new Date()
  const stamp = Number.isNaN(parsed.getTime())
    ? new Date().toISOString().slice(0, 10)
    : parsed.toISOString().slice(0, 10)
  return sanitizeDownloadFilename(`guvercin-diagnostics-${stamp}.json`)
}

export function formatDiagnosticsBundle(bundle) {
  return `${JSON.stringify(bundle, null, 2)}\n`
}

export async function fetchDiagnosticsBundle() {
  const response = await apiFetch('/api/security/diagnostics', {
    method: 'GET',
    cache: 'no-store',
  })
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null)
    const detail = errorBody?.message
      ? redactSensitiveText(errorBody.message)
      : `Diagnostics request failed (${response.status})`
    throw new Error(detail)
  }
  return response.json()
}

export async function downloadDiagnosticsBundle(bundle, filename) {
  const safeName = sanitizeDownloadFilename(
    filename || buildDiagnosticsFilename(bundle?.generated_at),
  )
  const blob = new Blob([formatDiagnosticsBundle(bundle)], {
    type: 'application/json;charset=utf-8',
  })
  const status = isNativeDownloadAvailable()
    ? await saveNativeDownload(blob, safeName)
    : downloadBlob(blob, safeName)
  return { filename: safeName, blob, status }
}

export async function exportDiagnosticsBundle({ clientErrors, filename } = {}) {
  const bundle = await fetchDiagnosticsBundle()
  const payload = Array.isArray(clientErrors) && clientErrors.length > 0
    ? {
      ...bundle,
      client_errors: clientErrors.map(redactErrorDetails).filter(Boolean),
    }
    : bundle
  const result = await downloadDiagnosticsBundle(payload, filename)
  return { ...result, bundle: payload }
}
