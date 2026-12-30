import { mailKey } from './mailIdentity.js'
import { foldToken, parseNaturalDate, toIsoLocal } from './naturalDateParser.js'

// Operate only on bounded, plain-text cache fields. No body, attachment, API or
// task-client imports (the task client also bootstraps the native connection).
function text(value) {
  return typeof value === 'string' ? value.slice(0, 4096).replace(/\s+/g, ' ').trim() : ''
}

const RECEIPT = /\b(?:receipts?|invoices?|payment (?:received|confirmation)|billing statement|(?:fatura|e[ ‐‑–-]?(?:fatura|arsiv)|dekont|makbuz)\w*|odeme (?:alindi|onayi))\b/
const TRIAL = /\b(?:trial\b.{0,65}?\b(?:ends?|ending|expires?|expiring|expiry|expiration|over|days? left)|deneme\w*\b.{0,75}?\b(?:bit\w+|sona er\w*|dol\w+|gun kal\w+))\b/
const RENEWAL = /\b(?:(?:subscription|membership|plan)\b.{0,65}?\brenew\w*|auto[ -]?renew(?:al|s)?|renewal (?:date|notice|reminder)|renew(?:ing|ed)? (?:your )?subscription|aboneli\w*\b.{0,65}?\byenile\w*|yenileme tarihi)\b/

function classify(value) {
  if (TRIAL.test(value)) return 'trial'
  if (RENEWAL.test(value)) return 'renewal'
  if (RECEIPT.test(value.replace(/\b(?:read|delivery|return) receipt\b/g, ''))) return 'receipt'
  return null
}

function vendorOf(mail) {
  const sender = text(mail.name) || text(mail.sender?.name) || text(mail.sender)
    || text(mail.from) || text(mail.address) || text(mail.sender?.address)
  const name = sender.split('<')[0].trim().replace(/^"|"$/g, '')
  if (name && !name.includes('@')) return name
  return sender.match(/@([^\s>]+)/)?.[1].toLowerCase() || ''
}

const CURRENCIES = { TRY: 'TRY', TL: 'TRY', '₺': 'TRY', USD: 'USD', '$': 'USD', EUR: 'EUR', '€': 'EUR', GBP: 'GBP', '£': 'GBP' }
const UNIT = '(?:₺|\\$|€|£|TRY|TL|USD|EUR|GBP)'
const NUMBER = '(?:\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)'
const MONEY = new RegExp(
  `(?<![\\p{L}\\d])(${UNIT}) *(${NUMBER})(?!\\d|[.,]\\d)|(?<![\\d.,])(${NUMBER}) *(${UNIT})(?!\\p{L}| *\\d)`, 'giu',
)

function moneyOf(value) {
  let best = null
  // A date next to a currency must not donate its year or day to a price.
  const prices = value.replace(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4})\b/g, ' ')
  for (const match of prices.matchAll(MONEY)) {
    const unit = match[1] || match[4]
    if (unit.toLowerCase() === 'try' && unit !== 'TRY') continue // "Try 30 days"
    const raw = match[2] || match[3]
    const decimal = raw.match(/[.,](\d{1,2})$/)
    const whole = decimal ? raw.slice(0, decimal.index) : raw
    const cents = Number(whole.replace(/[.,]/g, '')) * 100 + Number((decimal?.[1] || '').padEnd(2, '0'))
    if (!Number.isSafeInteger(cents)) continue
    const money = { amount: cents / 100, currency: CURRENCIES[unit.toUpperCase()] }
    const label = foldToken(prices.slice(Math.max(0, match.index - 36), match.index))
    if (/\b(?:total(?: paid| due)?|amount (?:paid|due)|toplam(?: tutar)?|odenecek(?: tutar)?|tutar[i]?) *[:=]? *$/.test(label)) return money
    best ??= money
  }
  return best || { amount: null, currency: null }
}

function mailDate(value) {
  if (!value) return null
  // ISO calendar days must stay on the same day even west of UTC.
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const date = new Date(dayOnly ? `${value}T12:00:00` : value)
  if (!Number.isFinite(date.getTime()) || (dayOnly && toIsoLocal(date) !== value)) return null
  return date
}

// Isolate date phrases before passing them to the shared quick-add parser.
// It accepts bare clocks too, which would misinterpret prices like 19.30.
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|ocak|subat|mart|nisan|mayis|haziran|temmuz|agustos|eylul|ekim|kasim|aralik)'
const DATES = new RegExp(
  `\\b(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[./]\\d{1,2}[./]\\d{4}|(?:\\d{1,2} ${MONTH}|${MONTH} \\d{1,2}(?:st|nd|rd|th)?)(?:,? \\d{4})?|in \\d{1,3} days?|\\d{1,3} gun (?:sonra|icinde)|tomorrow|today|yarin|bugun)\\b`, 'g',
)
const EVENT = /\b(?:renew\w*|yenile\w*|ends?|ending|expir\w+|bit\w+|sona er\w*|doluyor|due|son odeme|next billing)\b(?: (?:date|tarihi|on|is|by|will be))* *[:–-]? *$/

function findEventDate(value, kind, received, locale) {
  let fallback = null
  for (const match of value.matchAll(DATES)) {
    const phrase = match[0].replace('gun icinde', 'gun sonra')
    if (!received && !/\d{4}/.test(phrase)) continue
    const before = value.slice(Math.max(0, match.index - 42), match.index)
    const after = value.slice(match.index + match[0].length, match.index + match[0].length + 32)
    if (/(?:issued|invoice date|order date|starts?|started|began|fatura tarihi|baslangic) *:? *(?:on )?$/.test(before)) continue
    const parsed = parseNaturalDate(phrase, { now: received || new Date(2000, 0, 1), locale })
    if (!parsed.startDate || parsed.title || parsed.hasTime) continue
    const day = toIsoLocal(parsed.startDate)
    if (EVENT.test(before) || /^(?:['’]\w+)? (?:tarihinde )?(?:yenile|bit|sona er|doluyor)/.test(after)) return day
    if (kind !== 'receipt') fallback ??= day
  }
  return fallback
}

/**
 * Scan one account's previews. Dates are local YYYY-MM-DD or null. Pass
 * readRadarDismissals(accountId) as dismissed to hide persisted decisions.
 */
export function scanReceiptRadar(mails, { dismissed = new Set(), locale = 'en' } = {}) {
  const results = new Map()
  for (const mail of Array.isArray(mails) ? mails : []) {
    if (!mail || typeof mail !== 'object') continue
    const subject = text(mail.subject)
    const snippet = text(mail.preview_snippet) || text(mail.snippet)
    const heading = foldToken(subject)
    const subjectKind = classify(heading)
    const folded = `${heading} ${foldToken(snippet)}`
    const kind = subjectKind || (snippet && classify(folded))
    if (!kind) continue

    const vendor = vendorOf(mail)
    const key = mailKey(mail) || mail.mailKey || mail.message_id || JSON.stringify([mail.date, subject, snippet])
    const id = dismissalToken(JSON.stringify([key, kind, foldToken(vendor)]))
    if (results.has(id) || dismissed.has(id)) continue

    const received = mailDate(mail.date)
    const { amount, currency } = moneyOf(`${subject}\n${snippet}`)
    const eventDate = findEventDate(folded, kind, received, locale)
    const supported = amount !== null || !!eventDate
    const confidence = subjectKind && supported ? 'high' : subjectKind || supported ? 'medium' : 'low'
    results.set(id, {
      id, mailKey: key, mail, subject, kind, vendor, amount, currency, confidence,
      date: received ? toIsoLocal(received) : null, eventDate,
    })
  }
  return [...results.values()]
}

// Store only compact comparison tokens, never the sender, subject or snippet
// (including for previews without a UID). This is not a security boundary.
function dismissalToken(id) {
  let a = 0
  let b = 1
  for (let i = 0; i < id.length; i++) {
    a = Math.imul(a, 31) + id.charCodeAt(i) | 0
    b = Math.imul(b, 33) ^ id.charCodeAt(i)
  }
  return `${a}.${b}`
}

function storageKey(accountId) {
  return accountId == null || accountId === '' ? null : `guvercin.receiptRadar.dismissed.v1.${accountId}`
}

export function readRadarDismissals(accountId) {
  const key = storageKey(accountId)
  try {
    const stored = key && JSON.parse(globalThis.localStorage.getItem(key))
    if (Array.isArray(stored)) return new Set(stored.filter(value => typeof value === 'string'))
  } catch { /* Unavailable or damaged storage should not block scanning. */ }
  return new Set()
}

export function dismissRadarItem(accountId, id, dismissed = readRadarDismissals(accountId)) {
  const next = new Set(dismissed)
  next.add(id)
  const key = storageKey(accountId)
  try {
    if (key) globalThis.localStorage.setItem(key, JSON.stringify([...next]))
  } catch { /* Keep the decision in memory for this session. */ }
  return next
}

// Only receipts represent spend. A quoted renewal price is not a payment.
// Sum integer minor units and keep undated receipts in the all-time column.
export function summarizeReceiptSpend(items, month) {
  const rows = new Map()
  for (const { kind, currency, amount, date } of items) {
    if (kind !== 'receipt' || !currency || !Number.isFinite(amount)) continue
    const row = rows.get(currency) || { currency, monthly: 0, total: 0 }
    const cents = Math.round(amount * 100)
    row.total += cents
    if (date && date.slice(0, 7) === month) row.monthly += cents
    rows.set(currency, row)
  }
  return [...rows.values()].map(({ currency, monthly, total }) => ({
    currency, monthly: monthly / 100, total: total / 100,
  }))
}

// Todo fires on the due day. Use today for undated receipts and late notices
// so a newly created reminder is never scheduled for a day already past.
export function buildRadarTask(item, now = new Date()) {
  const event = mailDate(item.eventDate)
  if (event) event.setDate(event.getDate() - 3)
  const today = toIsoLocal(now)
  const due = event && toIsoLocal(event) > today ? toIsoLocal(event) : today
  return {
    uid: '', listId: null, title: [item.vendor, item.subject].filter(Boolean).join(' — ') || item.kind,
    notes: [item.eventDate, item.currency && `${item.amount.toFixed(2)} ${item.currency}`].filter(Boolean).join('\n'),
    due, hasDueTime: false, priority: 'none', completed: false, starred: false, subtasks: [],
  }
}
