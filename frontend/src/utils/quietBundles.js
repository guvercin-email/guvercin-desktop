import { mailboxIdentity, mailKey } from './mailIdentity.js'
import { copyableSenderAddress } from './senderCopy.js'
import { normalizeSenderAddress, normalizeSenderDomain } from './senderScreener.js'
import { parseServerTimestamp } from './serverTime.js'
import { classifyMail } from './smartInbox.js'

const bundleCategories = ['newsletters', 'receipts', 'notifications']

function preferences(value) {
  return Object.fromEntries(bundleCategories.map((key) => [key, value?.[key] !== false]))
}

function preferenceKey(accountId) {
  return `quiet_bundles_v1_${accountId}`
}

export function readBundlePreferences(accountId, storage) {
  if (!accountId) return preferences()
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(preferenceKey(accountId))
    return preferences(JSON.parse(raw))
  } catch {
    return preferences()
  }
}

// Only three booleans are persisted. Pass null to clear an account's preferences.
export function writeBundlePreferences(accountId, value, storage) {
  if (!accountId) return false
  try {
    const store = storage ?? globalThis.localStorage
    if (value === null) store.removeItem(preferenceKey(accountId))
    else store.setItem(preferenceKey(accountId), JSON.stringify(preferences(value)))
    return true
  } catch {
    return false
  }
}

function senderAddress(mail) {
  const raw = mail.address || mail.from_address || mail.from
  // normalizeSenderAddress accepts the first angle address in a list. A
  // screening action must unambiguously target one visible mailbox.
  if (typeof raw !== 'string' || !/^[^@<>]*(?:<[^@<>]+@[^@<>]+>|@[^@<>]+)$/u.test(raw.trim())) return ''
  return copyableSenderAddress(normalizeSenderAddress(raw)) || ''
}

function addressSet(contacts) {
  const addresses = new Set()
  for (const contact of contacts) {
    const entry = contact?.card ?? contact
    const candidates = typeof entry === 'string'
      ? [entry]
      : [entry?.address, entry?.email, ...(Array.isArray(entry?.emails) ? entry.emails : [])]
    for (const candidate of candidates) {
      const address = normalizeSenderAddress(typeof candidate === 'string' ? candidate : candidate?.value)
      if (address) addresses.add(address)
    }
  }
  return addresses
}

// Inputs are visible cached previews for one account. Reject unrelated rows
// from a unified inbox and overlapping pages without conflating UID generations.
function* inbox(mails, accountId, screenerState) {
  const seen = new Set()
  if (!accountId || !Array.isArray(mails)) return
  for (const [index, mail] of mails.entries()) {
    if (!mail || typeof mail !== 'object') continue
    const owner = mail.accountId ?? mail.account_id ?? accountId
    if (String(owner) !== String(accountId) || mailboxIdentity(mail.mailbox || mail.folder || 'INBOX') !== 'INBOX') continue
    if (mail.blocked || mail.snoozed || mail.spam || mail.deleted) continue
    const key = mailKey(mail) || `preview-${index}`
    if (seen.has(key)) continue
    seen.add(key)
    const address = senderAddress(mail)
    const domain = normalizeSenderDomain(address)
    const profile = screenerState?.addresses?.[address] ?? screenerState?.domains?.[domain]
    if (profile?.decision === 'blocked') continue
    const date = parseServerTimestamp(mail.date)
    yield { mail, key, address, domain, profile, date: Math.abs(date) <= 8.64e15 ? date : null }
  }
}

function newestFirst(a, b) {
  return (b.date ?? -Infinity) - (a.date ?? -Infinity) || a.key.localeCompare(b.key)
}

/**
 * Pass the account's readScreenerState snapshot and loaded contacts (an empty
 * array is valid). null means still loading, distinct from a cleared queue.
 * Never write a pending decision, even for senders absent from this cache.
 */
export function buildScreenerQueue(mails, { accountId, knownContacts, ownAddresses = [], screenerState } = {}) {
  if (!accountId || !Array.isArray(mails) || !knownContacts || !screenerState) return null
  const known = addressSet(knownContacts)
  const own = addressSet(ownAddresses)
  const senders = new Map()
  for (const { mail, address, date, profile } of inbox(mails, accountId, screenerState)) {
    // A stale explicit pending record must never demote a saved contact.
    if (!address || known.has(address) || own.has(address)) continue
    if (profile?.decision && profile.decision !== 'pending') continue
    const sender = senders.get(address)
    if (sender) {
      sender.count++
      if ((date ?? -Infinity) <= (sender.date ?? -Infinity)) continue
    }
    senders.set(address, {
      accountId, address, count: sender?.count ?? 1, date,
      sampleSubject: typeof mail.subject === 'string' ? mail.subject.trim() : '',
    })
  }
  return [...senders.values()].sort((a, b) =>
    (b.date ?? -Infinity) - (a.date ?? -Infinity) || a.address.localeCompare(b.address))
}

const SECURITY_SUBJECT = /\b(?:otp|2fa|mfa|one[- ]time|security alert|new sign[- ]?in|password reset|(?:verification|login|security) code)\b|doğrulama kodu|güvenlik uyarısı|şifre sıfırlama|yeni oturum/iu

function bundleKey(item, category, accountId) {
  const { mail, address, domain, date } = item
  if (!address || mail.flagged || mail.starred || mail.urgent || mail.vip ||
      /^security@/.test(address) || SECURITY_SUBJECT.test(mail.subject)) return null
  const listId = mail.list_id || Object.entries(mail.headers ?? {})
    .find(([key]) => key.toLowerCase() === 'list-id')?.[1]
  const list = String(listId ?? '').trim()
  if (list) return JSON.stringify([accountId, category, domain, list])
  if (date === null) return null
  const local = new Date(date)
  return JSON.stringify([accountId, category, address, local.getFullYear(), local.getMonth(), local.getDate()])
}

/**
 * Return primary mail first, then newest-first mail and bundle rows. Render a
 * bundle's mails only when expanded. Keys include the account, so expansion
 * cannot leak across inboxes. The input and its previews are never modified.
 */
export function groupQuietBundles(mails, {
  accountId, preferences: settings, expandedKeys = new Set(), screenerState, vipSenders = [],
} = {}) {
  const enabled = preferences(settings)
  const vips = addressSet(vipSenders)
  const groups = new Map()
  const rows = []
  for (const item of inbox(mails, accountId, screenerState)) {
    const { mail, address, profile, date } = item
    const vip = vips.has(address) || mail.vip || profile?.vip
    const split = profile?.decision === 'approved' && profile.splitKey
    const category = split === 'primary' || bundleCategories.includes(split) ? split
      : vip ? 'primary' : classifyMail({ ...mail, address, snippet: mail.snippet ?? mail.preview_snippet })
    const key = enabled[category] && !vip && bundleKey(item, category, accountId)
    const row = { type: 'mail', key: item.key, category, mail, date }
    if (!key) rows.push(row)
    else {
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(row)
    }
  }

  for (const [key, members] of groups) {
    if (members.length === 1) {
      rows.push(members[0])
      continue
    }
    members.sort(newestFirst)
    const { category, date } = members[0]
    rows.push({
      type: 'bundle', key, category, date, expanded: expandedKeys.has(key),
      count: members.length, unreadCount: members.filter(({ mail }) => !mail.seen).length,
      mails: members.map(({ mail }) => mail),
    })
  }
  return rows.sort((a, b) =>
    Number(b.category === 'primary') - Number(a.category === 'primary') || newestFirst(a, b))
}
