import { apiFetch } from './api.js'

const MAX_IMPORT_BYTES = 50 * 1024 * 1024

// The English message suits logs; `code` lets the UI show a translation.
export const IMPORT_ERROR_MESSAGES = Object.freeze({
  account_required: 'Select an account to import mail into.',
  unsupported_format: 'Choose an MBOX archive or an EML message.',
  empty_file: 'The mail file is empty.',
  too_large: 'The mail file exceeds 50 MiB.',
  import_failed: 'Mail import failed.',
})

function importError(code, message = IMPORT_ERROR_MESSAGES[code]) {
  return Object.assign(new Error(message), { code })
}

export async function importMailFile(accountId, file, mailbox, { signal } = {}) {
  if (!accountId) throw importError('account_required')
  const name = file?.name?.toLowerCase()
  const format = name?.endsWith('.eml') ? 'eml'
    : name && (name.endsWith('.mbox') || !name.includes('.')) ? 'mbox' : null
  if (!format || !(file instanceof Blob)) {
    throw importError('unsupported_format')
  }
  if (!file.size) throw importError('empty_file')
  if (file.size > MAX_IMPORT_BYTES) throw importError('too_large')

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
    if (response.status === 413) throw importError('too_large')
    const error = await response.json().catch(() => null)
    if (error?.message) throw new Error(error.message)
    throw importError('import_failed', `Mail import failed (${response.status}).`)
  }
  return response.json()
}
