import { apiFetch, apiReady, apiUrl, downloadApiFile, downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from './api.js'

const accountPath = (accountId) => `/api/offline/${encodeURIComponent(accountId)}`

export async function listAttachments(
  accountId,
  { category = 'all', search, sender, minSize, limit = 50, offset = 0, signal } = {},
) {
  const query = new URLSearchParams({ category, limit, offset })
  if (search) query.set('search', search)
  if (sender) query.set('sender', sender)
  if (minSize != null) query.set('min_size', minSize)

  const response = await apiFetch(`${accountPath(accountId)}/attachments?${query}`, {
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.message || `Could not load attachments (${response.status})`)
  }
  return normalizeAttachmentPage(await response.json(), accountId)
}

// The hub renders every row, so a malformed page or row must not crash it.
function normalizeAttachmentPage(page, accountId) {
  const attachments = Array.isArray(page?.attachments)
    ? page.attachments
      .filter((item) => item && typeof item === 'object'
        && (item.account_id == null || String(item.account_id) === String(accountId)))
      .map((item) => (typeof item.filename === 'string' && item.filename
        ? item
        : { ...item, filename: 'attachment' }))
    : []
  const nextOffset = Number.isSafeInteger(page?.next_offset) && page.next_offset > 0 ? page.next_offset : null
  return { ...(page && typeof page === 'object' ? page : {}), attachments, next_offset: nextOffset }
}

// A missing generation must never become a wildcard in the cache query.
// Legacy downloads can only match unversioned rows. Previews require a known generation.
export function hasPreviewIdentity({ account_id, mailbox, uid, uid_validity, attachment_id }) {
  const validSegment = (value) => (typeof value === 'string' || Number.isSafeInteger(value))
    && /^[a-zA-Z0-9_-]+$/.test(value)
  return validSegment(account_id) && validSegment(uid) && validSegment(attachment_id)
    && typeof mailbox === 'string' && mailbox.length > 0
    && validSegment(uid_validity) && /^\d+$/.test(uid_validity) && Number(uid_validity) > 0 && Number(uid_validity) <= 0xffffffff
}

export function attachmentPath(attachment) {
  const { account_id, mailbox, uid, uid_validity, attachment_id } = attachment
  const query = new URLSearchParams({ mailbox, uid_validity: uid_validity ?? 0 })
  return `${accountPath(account_id)}/local-content/${encodeURIComponent(uid)}/attachments/${encodeURIComponent(attachment_id)}?${query}`
}

export async function fetchAttachmentPreview(attachment, signal) {
  if (!hasPreviewIdentity(attachment)) throw new Error('Missing attachment identity')
  const startupError = await apiReady
  if (startupError) throw startupError
  signal?.throwIfAborted()
  const path = attachmentPath(attachment)
  const { protocol, hostname } = new URL(apiUrl(path))
  const local = ['http:', 'https:'].includes(protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(hostname)
  const demo = import.meta.env?.MODE === 'demo'
  if (!local && !(demo && hostname === 'guvercin-demo.invalid')) throw new Error('Non-local attachment source')
  // The in-memory demo handler doesn't check the account or generation itself.
  if (demo && (String(attachment.account_id) !== '1' || Number(attachment.uid_validity) !== 1)) {
    throw new Error('Unknown demo generation')
  }
  return apiFetch(path, { signal, cache: 'no-store', redirect: 'error' })
}

// Reader callers can already have the bytes. Decode only enough complete
// base64 quartets for a text prefix, without making another cache request.
export function decodeAttachmentData(data, cap) {
  const binary = atob(cap == null ? data : data.slice(0, Math.ceil(cap / 3) * 4))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function downloadAttachment(attachment) {
  if (typeof attachment.data_base64 === 'string') {
    const blob = new Blob([decodeAttachmentData(attachment.data_base64)], { type: 'application/octet-stream' })
    return isNativeDownloadAvailable() ? saveNativeDownload(blob, attachment.filename) : downloadBlob(blob, attachment.filename)
  }
  return downloadApiFile(attachmentPath(attachment), attachment.filename)
}

export function formatAttachmentSize(value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes < 0) bytes = 0
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit += 1
  }
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[unit]}`
}
