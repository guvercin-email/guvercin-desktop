// Safety helpers for destructive mail actions and authorized downloads.
// Kept free of React/JSX so they can be unit-tested with node:test.

const TRASH_NAMES = new Set([
  'trash',
  'bin',
  'deleted',
  'deleted items',
  'deleted messages',
  'çöp kutusu',
  'cop kutusu',
])
const SPAM_NAMES = new Set(['spam', 'junk', 'junk e-mail', 'junk email', 'bulk mail', 'istenmeyen'])

function leafName(mailbox) {
  const clean = String(mailbox || '').trim()
  return (clean.split('/').filter(Boolean).pop() || clean).toLowerCase()
}

export function isTrashMailbox(mailbox, roles = {}) {
  if (!mailbox) return false
  if (roles?.[mailbox] === 'trash') return true
  return TRASH_NAMES.has(leafName(mailbox))
}

export function isSpamMailbox(mailbox, roles = {}) {
  if (!mailbox) return false
  if (roles?.[mailbox] === 'junk') return true
  return SPAM_NAMES.has(leafName(mailbox))
}

// Find the account's Trash folder: SPECIAL-USE role first, then common names.
// Returns null when no Trash folder is known, so callers never guess and
// never fall back to a silent permanent delete.
export function resolveTrashMailbox(folders = [], roles = {}) {
  const list = Array.isArray(folders) ? folders : []
  const byRole = list.find((folder) => roles?.[folder] === 'trash')
    || Object.keys(roles || {}).find((folder) => roles[folder] === 'trash')
  if (byRole) return byRole
  return list.find((folder) => TRASH_NAMES.has(leafName(folder))) || null
}

// Decide what a normal "Delete" does for a message living in `sourceMailbox`.
//   { type: 'move', destination } — move to Trash (the default, recoverable)
//   { type: 'permanent', reason }  — targeted expunge; caller MUST confirm first
export function planMailDelete({ sourceMailbox, folders, roles } = {}) {
  if (isTrashMailbox(sourceMailbox, roles)) return { type: 'permanent', reason: 'trash' }
  if (isSpamMailbox(sourceMailbox, roles)) return { type: 'permanent', reason: 'spam' }
  const trash = resolveTrashMailbox(folders, roles)
  if (!trash) return { type: 'permanent', reason: 'no-trash' }
  return { type: 'move', destination: trash }
}

// Split mail keys (JSON [mailbox, uid, uidValidity]) into Trash moves and
// keys that would need a confirmed permanent delete.
export function partitionDeleteKeys(keys, { folders, roles, fallbackMailbox = 'INBOX' } = {}) {
  const moves = new Map()
  const permanent = []
  for (const key of keys || []) {
    if (!key) continue
    let mailbox
    try {
      mailbox = JSON.parse(key)[0] || fallbackMailbox
    } catch {
      continue
    }
    const plan = planMailDelete({ sourceMailbox: mailbox, folders, roles })
    if (plan.type === 'move') {
      if (!moves.has(plan.destination)) moves.set(plan.destination, [])
      moves.get(plan.destination).push(key)
    } else {
      permanent.push(key)
    }
  }
  return { moves, permanent }
}

// Restrict a selection to keys that are currently visible (after filters,
// search and smart-category). Hidden selections are never acted upon.
export function intersectVisibleSelection(selectedKeys, visibleKeys) {
  const visible = visibleKeys instanceof Set ? visibleKeys : new Set(visibleKeys || [])
  const out = []
  const seen = new Set()
  for (const key of selectedKeys || []) {
    if (!key || seen.has(key) || !visible.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

export function attachmentPath(accountId, uid, attachmentId, mailbox, online, uidValidity) {
  const base = online
    ? `/api/mail/${accountId}/content/${encodeURIComponent(uid)}/attachments/${attachmentId}`
    : `/api/offline/${accountId}/local-content/${encodeURIComponent(uid)}/attachments/${attachmentId}`
  const query = new URLSearchParams({ mailbox: mailbox || 'INBOX', uid_validity: String(uidValidity ?? 0) })
  return `${base}?${query.toString()}`
}

// Download a backend file through the authorized fetcher (apiFetch), verify
// the HTTP status, and hand the blob to the browser only on success.
// Returns true when saved, false when aborted; throws on HTTP/network errors.
export async function downloadAuthorizedFile(fetcher, path, filename, {
  signal,
  doc = typeof document === 'undefined' ? null : document,
  urlApi = typeof URL === 'undefined' ? null : URL,
  schedule = (fn) => setTimeout(fn, 1000),
} = {}) {
  let response
  try {
    response = await fetcher(path, signal ? { signal } : {})
  } catch (error) {
    if (error?.name === 'AbortError') return false
    throw error
  }
  if (!response?.ok) {
    throw new Error(`Download failed (${response?.status ?? 'network error'})`)
  }
  let blob
  try {
    blob = await response.blob()
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return false
    throw error
  }
  if (signal?.aborted) return false
  if (!doc || !urlApi?.createObjectURL) throw new Error('Downloads are not available in this environment')
  const href = urlApi.createObjectURL(blob)
  try {
    const link = doc.createElement('a')
    link.href = href
    link.download = filename || 'attachment'
    link.rel = 'noopener'
    link.click()
    schedule(() => urlApi.revokeObjectURL(href))
  } catch (error) {
    urlApi.revokeObjectURL(href)
    throw error
  }
  return true
}
