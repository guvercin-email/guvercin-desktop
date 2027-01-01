import { mailboxIdentity } from './mailIdentity.js'

const MiB = 1024 ** 2
const GiB = 1024 ** 3

export const CACHE_BUDGETS = Object.freeze({
  unlimited: null,
  '512 MiB': 512 * MiB,
  '1 GiB': GiB,
  '2 GiB': 2 * GiB,
  '5 GiB': 5 * GiB,
})

function validId(id) {
  return (typeof id === 'string' && id.trim() !== '') || Number.isSafeInteger(id)
}

function validBudget(value) {
  return typeof value === 'string' && Object.hasOwn(CACHE_BUDGETS, value)
}

// Only the preference crosses the storage boundary. Never persist the inventory.
export function getCacheBudget(accountId) {
  if (!validId(accountId)) return 'unlimited'
  try {
    const value = localStorage.getItem(`cache_budget_${accountId}`)
    if (validBudget(value)) return value
  } catch {}
  return 'unlimited'
}

export function setCacheBudget(accountId, value) {
  if (!validId(accountId) || !validBudget(value)) return false
  try {
    localStorage.setItem(`cache_budget_${accountId}`, value)
    return true
  } catch {
    return false
  }
}

function bytes(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function formatCacheSize(value, locale = 'en') {
  const size = bytes(value)
  const unit = size >= GiB ? 3 : size >= MiB ? 2 : size >= 1024 ? 1 : 0
  const amount = (size / 1024 ** unit).toLocaleString(locale, { maximumFractionDigits: 1 })
  return `${amount} ${['B', 'KiB', 'MiB', 'GiB'][unit]}`
}

export function cacheBudgetStatus(totalBytes, budget) {
  const limitBytes = validBudget(budget) ? CACHE_BUDGETS[budget] : null
  const overBytes = limitBytes === null ? 0 : Math.max(0, bytes(totalBytes) - limitBytes)
  return { limitBytes, overBytes }
}

function messageKey(accountId, row) {
  if (!validId(accountId) || !validId(row?.account_id) || String(row.account_id) !== String(accountId)
    || typeof row.mailbox !== 'string' || !row.mailbox.trim() || !validId(row.uid)) return null
  return JSON.stringify([String(accountId), mailboxIdentity(row.mailbox), row.uid_validity ?? 0, String(row.uid)])
}

function canEvict(row) {
  return row.can_refetch === true && !row.is_draft && !row.is_imported && !row.has_pending_actions
    && row.draft_send_options == null && row.mailbox_role !== 'drafts'
    && !/(^|[/.])(drafts|taslaklar)$/i.test(row.mailbox.trim())
    && Number.isInteger(row.uid_validity) && row.uid_validity > 0 && row.uid_validity <= 0xffffffff
    && /^[1-9]\d{0,9}$/.test(row.uid) && Number(row.uid) <= 0xffffffff
}

function largestFirst(a, b) {
  return b.sizeBytes - a.sizeBytes || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

/**
 * Join a complete local snapshot on (account_id, mailbox, uid_validity, uid).
 * Message cached_bytes is the measured local payload INCLUDING its MIME parts.
 * Part size_bytes belongs within that total. Neither server RFC822.SIZE nor
 * estimated_bytes measures local cache usage. SQLite file savings depend on
 * compaction and are outside this calculation.
 *
 * can_refetch must be explicitly confirmed by the snapshot provider. The
 * local eviction handler must recheck identity and protections before writing.
 */
export function summarizeCache(accountId, messages = [], attachments = []) {
  const byMessage = new Map()
  for (const row of Array.isArray(messages) ? messages : []) {
    const key = messageKey(accountId, row)
    if (!key) continue
    const sizeBytes = bytes(row.cached_bytes)
    const previous = byMessage.get(key)
    if (previous) {
      // Conflicting snapshots cannot safely authorize an eviction.
      if (previous.sizeBytes !== sizeBytes || !canEvict(row)) previous.evictable = false
      continue
    }
    const { account_id, mailbox, uid_validity, uid } = row
    byMessage.set(key, {
      key, identity: { account_id, mailbox, uid_validity, uid },
      subject: typeof row.subject === 'string' ? row.subject : '',
      sizeBytes, attachmentBytes: 0, attachmentCount: 0, evictable: canEvict(row),
    })
  }

  const parts = new Map()
  for (const row of Array.isArray(attachments) ? attachments : []) {
    const message = byMessage.get(messageKey(accountId, row))
    if (!message?.sizeBytes || !validId(row.attachment_id) || !bytes(row.size_bytes)) continue
    const key = JSON.stringify([message.key, String(row.attachment_id)])
    if (parts.has(key)) continue
    parts.set(key, {
      key, message, sizeBytes: row.size_bytes,
      filename: typeof row.filename === 'string' ? row.filename : '',
    })
    message.attachmentBytes += row.size_bytes
    message.attachmentCount++
  }

  let totalBytes = 0
  let attachmentBytes = 0
  let reclaimableBytes = 0
  const rankedMessages = []
  for (const message of byMessage.values()) {
    if (!message.sizeBytes) continue
    totalBytes += message.sizeBytes
    if (!Number.isSafeInteger(totalBytes)) throw new RangeError('Unsafe cache byte total')
    // A stale part index must never inflate the measured payload.
    if (message.attachmentBytes > message.sizeBytes) message.evictable = false
    attachmentBytes += Math.min(message.sizeBytes, message.attachmentBytes)
    if (message.evictable) reclaimableBytes += message.sizeBytes
    rankedMessages.push(message)
  }

  return {
    totalBytes, messageBytes: totalBytes - attachmentBytes, attachmentBytes, reclaimableBytes,
    messages: rankedMessages.sort(largestFirst),
    attachments: [...parts.values()].sort(largestFirst),
  }
}

// Pass ranked messages and overBytes for the budget recommendation, or selected
// attachments without a target for a preview. One local eviction clears the
// entire message body and every sibling part, even those outside the top list.
export function planLocalEviction(items = [], targetBytes = Infinity) {
  if (targetBytes !== Infinity && !bytes(targetBytes)) targetBytes = 0
  const selected = new Map()
  let reclaimableBytes = 0
  let attachmentCount = 0
  for (const item of items) {
    if (reclaimableBytes >= targetBytes) break
    const message = item.message ?? item
    if (!message.evictable || selected.has(message.key)) continue
    selected.set(message.key, message.identity)
    reclaimableBytes += message.sizeBytes
    attachmentCount += message.attachmentCount
  }
  return { messages: [...selected.values()], attachmentCount, reclaimableBytes }
}
