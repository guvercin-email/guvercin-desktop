import { parseServerTimestamp } from './serverTime.js'
import { foldSearchText } from './searchText.js'

export const STARTER_VIEWS = Object.freeze([
  ['unread-week', 'Unread this week', 'is:unread newer:7d'],
  ['large-attachments', 'Large attachments', 'has:attachment larger:5m'],
  ['starred', 'Starred', 'is:starred'],
  ['action-needed', 'Action needed', 'is:unread is:starred'],
].map(([id, name, query], sortOrder) => Object.freeze({ id, name, query, pinned: false, sortOrder })))

export const isStarterView = (id) => STARTER_VIEWS.some((view) => view.id === id)

const MAX_QUERY_BYTES = 16 * 1024
const MAX_TERMS = 64
const encoder = new TextEncoder()
const fromFields = ['name', 'address', 'from', 'from_name', 'from_address', 'sender_name', 'sender_address']
const toFields = ['recipient_to', 'to']
const textFields = [...fromFields, ...toFields, 'cc', 'cc_value', 'subject', 'preview_snippet', 'snippet', 'plain_body', 'body']

function contains(fields, value) {
  const needle = foldSearchText(value).trim()
  if (!needle) return null
  return (mail) => fields.some((key) => mail[key] != null && foldSearchText(mail[key]).includes(needle))
}

function isUnread(mail) {
  const seen = mail.seen ?? mail.read
  return seen == null ? Boolean(mail.unread ?? true) : !seen
}

const isStarred = (mail) => Boolean(mail.flagged ?? mail.starred)
const hasAttachment = (mail) => Boolean(mail.has_attachments || mail.hasAttachments || mail.hasAttachment || mail.attachments?.length
  || /^\s*multipart\/(?:mixed|related|report)\b/i.test(mail.content_type))

function largerThan(value) {
  const match = /^([1-9]\d{0,18})([kmg]?)$/i.exec(value)
  if (!match) return null
  const unit = { '': 1n, k: 1024n, m: 1024n ** 2n, g: 1024n ** 3n }
  const bytes = BigInt(match[1]) * unit[match[2].toLowerCase()]
  if (bytes > 9223372036854775807n) return null
  return (mail) => {
    const size = mail.size_bytes ?? mail.sizeBytes ?? mail.size
    // Unknown size must not match even under NOT.
    return size > 0 && Number.isFinite(Number(size)) ? size > bytes : null
  }
}

function ageFilter(field, value, now) {
  const match = /^([1-9]\d*)([hdw])$/i.exec(value)
  if (!match) return null
  const duration = Number(match[1]) * { h: 1, d: 24, w: 168 }[match[2].toLowerCase()] * 3600000
  if (!Number.isSafeInteger(duration)) return null
  const cutoff = now - duration
  return (mail) => {
    const date = mail.date_ms ?? mail.dateMs ?? mail.date
    const time = parseServerTimestamp(date)
    if (!Number.isFinite(time) || time === 0) return null
    return field === 'newer' ? time >= cutoff : time < cutoff
  }
}

function predicate(field, value, now) {
  switch (field) {
    case 'from': return contains(fromFields, value)
    case 'to': return contains(toFields, value)
    case 'subject': return contains(['subject'], value)
    case 'text': return contains(textFields, value)
    case 'has': return value.toLowerCase() === 'attachment' ? hasAttachment : null
    case 'is':
      if (value.toLowerCase() === 'unread') return isUnread
      if (value.toLowerCase() === 'starred') return isStarred
      return null
    case 'larger': return largerThan(value)
    case 'newer':
    case 'older': return ageFilter(field, value, now)
    default: return null
  }
}

// Consume every character. In particular, an unfinished quote or operator
// must never turn into a broader preview while the user is typing.
function compileQuery(query, now) {
  if (typeof query !== 'string' || query.length > MAX_QUERY_BYTES
    || encoder.encode(query).length > MAX_QUERY_BYTES || query.includes('\0')) return null
  const input = query.trim()
  if (!input) return null
  const token = /(?:([a-z]+):)?(?:"((?:\\["\\]|[^"\\]|\\(?!["\\]))*)"|([^\s"]+))(?=\s|$)\s*/iy
  const groups = [[]]
  let terms = 0
  let negate = false
  let needsTerm = true
  let plain = !input.includes('"')
  while (token.lastIndex < input.length) {
    const match = token.exec(input)
    if (!match || ++terms > MAX_TERMS) return null
    const [, field, quoted, word] = match
    // The optional field prefix can backtrack on an empty value ("from:").
    if (!field && /^[a-z]+:/i.test(word)) return null
    if (field || word === 'AND' || word === 'OR' || word === 'NOT') plain = false
    if (!field && word === 'NOT') {
      negate = !negate
      needsTerm = true
      continue
    }
    if (!field && (word === 'AND' || word === 'OR')) {
      if (needsTerm) return null
      if (word === 'OR') groups.push([])
      needsTerm = true
      continue
    }
    const value = quoted === undefined ? word : quoted.replace(/\\(["\\])/g, '$1')
    const test = predicate(field?.toLowerCase() ?? 'text', value, now)
    if (!test) return null
    groups.at(-1).push(negate ? (mail) => test(mail) === false : test)
    negate = false
    needsTerm = false
  }
  if (needsTerm) return null
  // Preserve the existing single-phrase search for bare multi-word text.
  if (plain) return contains(textFields, input)
  return (mail) => groups.some((group) => group.every((test) => test(mail)))
}

// Pass a single account's cached messages. Keep identity and input ordering
// for opening results, and skip allocating result arrays for badge counts.
function scan(query, mails, now, items) {
  const matches = compileQuery(query, now)
  let total = 0
  let unread = 0
  if (matches && Array.isArray(mails)) {
    for (const mail of mails) {
      if (!mail || typeof mail !== 'object' || !matches(mail)) continue
      items?.push(mail)
      total++
      if (isUnread(mail)) unread++
    }
  }
  return { total, unread, valid: Boolean(matches) }
}

export function evaluateSmartView(view, mails, now = Date.now()) {
  const items = []
  return { ...scan(view?.query, mails, now, items), items }
}

export function countSmartView(query, mails, now = Date.now()) {
  return scan(query, mails, now)
}

export function validateSmartView({ id, name, query }, views = STARTER_VIEWS) {
  if (typeof name !== 'string' || !name.trim() || [...name.trim()].length > 100
    || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(name)) return 'name'
  const key = name.trim().normalize().toLowerCase()
  if (views.some((view) => view.id !== id && view.name.normalize().toLowerCase() === key)) return 'duplicate'
  if (!compileQuery(query, 0)) return 'query'
  return null
}

function storageKey(accountId) {
  if ((typeof accountId !== 'string' && !Number.isSafeInteger(accountId)) || !String(accountId).trim()) {
    throw new TypeError('Missing account ID')
  }
  return 'smart_views_' + accountId
}

function ordered(views) {
  return views.sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.sortOrder - b.sortOrder)
}

function readViews(key) {
  const views = STARTER_VIEWS.map((view) => ({ ...view }))
  const rows = JSON.parse(localStorage.getItem(key) ?? '[]')
  if (!Array.isArray(rows)) throw new TypeError('Invalid smart views')
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id || typeof row.pinned !== 'boolean'
      || !Number.isSafeInteger(row.sortOrder) || row.sortOrder < 0) continue
    const { id, name, query, pinned, sortOrder } = row
    if (isStarterView(id)) {
      Object.assign(views.find((view) => view.id === id), { pinned, sortOrder })
    } else if (!views.some((view) => view.id === id) && !validateSmartView(row, views)) {
      views.push({ id, name: name.trim(), query: query.trim(), pinned, sortOrder })
    }
  }
  return ordered(views)
}

export function loadSmartViews(accountId) {
  try {
    return readViews(storageKey(accountId))
  } catch {
    return STARTER_VIEWS.map((view) => ({ ...view }))
  }
}

// Re-read on every mutation to preserve changes from another window. Let
// storage failures reach the caller instead of reporting a successful save.
function changeViews(accountId, change) {
  const key = storageKey(accountId)
  const views = readViews(key)
  change(views)
  localStorage.setItem(key, JSON.stringify(views.map((view) => {
    const { id, pinned, sortOrder } = view
    return isStarterView(id) ? { id, pinned, sortOrder } : view
  })))
  return ordered(views)
}

export function saveSmartView(accountId, draft) {
  return changeViews(accountId, (views) => {
    const error = validateSmartView(draft, views)
    if (error) throw new TypeError(error)
    const fields = { name: draft.name.trim(), query: draft.query.trim() }
    if (draft.id == null) {
      const sortOrder = Math.max(...views.map((view) => view.sortOrder)) + 1
      views.push({ id: crypto.randomUUID(), ...fields, pinned: false, sortOrder })
    } else {
      const view = views.find((item) => item.id === draft.id)
      if (!view || isStarterView(view.id)) throw new TypeError('Invalid custom view')
      Object.assign(view, fields)
    }
  })
}

export function setSmartViewPinned(accountId, id, pinned) {
  return changeViews(accountId, (views) => {
    const view = views.find((item) => item.id === id)
    if (!view || typeof pinned !== 'boolean') throw new TypeError('Invalid pin')
    view.pinned = pinned
  })
}

export function deleteSmartView(accountId, id) {
  return changeViews(accountId, (views) => {
    const index = views.findIndex((view) => view.id === id)
    if (index < 0 || isStarterView(id)) throw new TypeError('Invalid custom view')
    views.splice(index, 1)
  })
}
