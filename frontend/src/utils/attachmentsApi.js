import { apiFetch, downloadApiFile } from './api.js'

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
  return normalizeAttachmentPage(await response.json())
}

// The hub renders every row, so a malformed page or row must not crash it.
function normalizeAttachmentPage(page) {
  const attachments = Array.isArray(page?.attachments)
    ? page.attachments
      .filter((item) => item && typeof item === 'object')
      .map((item) => (typeof item.filename === 'string' && item.filename
        ? item
        : { ...item, filename: 'attachment' }))
    : []
  const nextOffset = Number.isSafeInteger(page?.next_offset) && page.next_offset > 0 ? page.next_offset : null
  return { ...(page && typeof page === 'object' ? page : {}), attachments, next_offset: nextOffset }
}

export function attachmentPath(attachment) {
  const { account_id, mailbox, uid, uid_validity, attachment_id } = attachment
  const query = new URLSearchParams({ mailbox })
  if (uid_validity != null) query.set('uid_validity', uid_validity)
  return `${accountPath(account_id)}/local-content/${encodeURIComponent(uid)}/attachments/${encodeURIComponent(attachment_id)}?${query}`
}

export function downloadAttachment(attachment) {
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
