import { apiFetch } from './api.js'

const MAX_IMPORT_BYTES = 50 * 1024 * 1024

export async function importMailFile(accountId, file, mailbox, { signal } = {}) {
  if (!accountId) throw new Error('An account is required.')
  const name = file?.name?.toLowerCase()
  const format = name?.endsWith('.eml') ? 'eml'
    : name && (name.endsWith('.mbox') || !name.includes('.')) ? 'mbox' : null
  if (!format || !(file instanceof Blob)) {
    throw new Error('Choose an MBOX archive or an EML message.')
  }
  if (!file.size) throw new Error('The mail file is empty.')
  if (file.size > MAX_IMPORT_BYTES) throw new Error('The mail file exceeds 50 MiB.')

  const query = new URLSearchParams()
  if (mailbox?.trim()) query.set('mailbox', mailbox.trim())
  const path = `/api/offline/${encodeURIComponent(accountId)}/import/${format}`
  const response = await apiFetch(query.size ? `${path}?${query}` : path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
    signal,
  })
  if (!response.ok) {
    if (response.status === 413) throw new Error('The mail file exceeds 50 MiB.')
    const error = await response.json().catch(() => null)
    throw new Error(error?.message || `Mail import failed (${response.status}).`)
  }
  return response.json()
}
