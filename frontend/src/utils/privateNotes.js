import { mailboxIdentity } from './mailIdentity.js'
import { foldSearchText } from './searchText.js'

// Window lifetime only. Durable notes require the encrypted account database.
// Never put a note on a mail object, in browser storage or in a draft.
const notes = new Map()
const listeners = new Set()
export const PRIVATE_NOTE_LIMIT = 4000

function accountKey(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value !== 'string' || !value || value !== value.trim() || value.includes('\0') || value === '0') return null
  return value
}

function imapNumber(value) {
  if (typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value)) value = Number(value)
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff ? value : null
}

// Supply the single verified message's UID explicitly. Never infer a mailbox,
// generation or account from the active view, subject or thread membership.
export function privateNoteSource(source) {
  if (!source) return null
  const account = accountKey(source.accountId === undefined ? source.account_id : source.accountId)
  const { mailbox } = source
  const uid = imapNumber(source.uid)
  const validity = imapNumber(source.uidValidity === undefined ? source.uid_validity : source.uidValidity)
  if (!account || !uid || !validity || typeof mailbox !== 'string' || !mailbox.trim() || mailbox.includes('\0')) return null
  if (source.account_id !== undefined && accountKey(source.account_id) !== account) return null
  if (source.uid_validity !== undefined && imapNumber(source.uid_validity) !== validity) return null
  if (source.currentUidValidity !== undefined && imapNumber(source.currentUidValidity) !== validity) return null
  return { accountId: account, mailbox: mailboxIdentity(mailbox), uid: String(uid), uidValidity: validity }
}

function keyOf({ accountId, mailbox, uid, uidValidity }) {
  return JSON.stringify([accountId, mailbox, uid, uidValidity])
}

export function privateNoteKey(source) {
  const identity = privateNoteSource(source)
  return identity && keyOf(identity)
}

export function isValidPrivateNote(text) {
  return typeof text === 'string' && text.trim() !== '' && !text.includes('\0')
    && text.length <= PRIVATE_NOTE_LIMIT * 2 && Array.from(text).length <= PRIVATE_NOTE_LIMIT
}

export function subscribePrivateNotes(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(clearedAccount = null) {
  for (const listener of listeners) listener(clearedAccount)
}

export function getPrivateNote(source) {
  return notes.get(privateNoteKey(source)) ?? null
}

// An immutable snapshot doubles as a revision token. Pass the snapshot seen
// when editing began (null for creation) to reject stale writes and deletes.
export function savePrivateNote(source, text, expected) {
  const note = privateNoteSource(source)
  if (!note) throw new TypeError('Invalid private note source')
  const key = keyOf(note)
  if (!isValidPrivateNote(text)) throw new RangeError('Invalid private note text')
  if (expected !== undefined && (notes.get(key) ?? null) !== expected) return null

  // Accidental object spreads and JSON serialization must omit private text.
  Object.defineProperty(note, 'text', { value: text })
  notes.set(key, Object.freeze(note))
  notify()
  return note
}

export function deletePrivateNote(source, expected) {
  const key = privateNoteKey(source)
  if (expected !== undefined && notes.get(key) !== expected) return false
  if (!notes.delete(key)) return false
  notify()
  return true
}

export function listPrivateNotes(accountId) {
  const account = accountKey(accountId)
  return Array.from(notes.values()).filter(note => note.accountId === account)
}

export function searchPrivateNotes(accountId, query) {
  const needle = foldSearchText(query).trim()
  return listPrivateNotes(accountId).filter(note => foldSearchText(note.text).includes(needle))
}

// A synchronous local lookup receives identity only. Return the current
// generation, null for confirmed deletion, or undefined for an incomplete
// index. An unknown generation is never evidence that deletion is safe.
export function listOrphanedPrivateNotes(accountId, lookupUidValidity) {
  return listPrivateNotes(accountId).filter(({ accountId, mailbox, uid, uidValidity }) => {
    const current = lookupUidValidity({ accountId, mailbox, uid })
    if (current === null) return true
    const generation = imapNumber(current)
    return generation !== null && generation !== uidValidity
  })
}

function removeNotes(entries) {
  let removed = 0
  for (const note of entries) {
    const key = keyOf(note)
    if (notes.get(key) === note && notes.delete(key)) removed++
  }
  return removed
}

export function purgeOrphanedPrivateNotes(accountId, lookupUidValidity) {
  // Resolve the entire set before deleting anything in case lookup fails.
  const removed = removeNotes(listOrphanedPrivateNotes(accountId, lookupUidValidity))
  if (removed) notify()
  return removed
}

export function clearAccountPrivateNotes(accountId) {
  const account = accountKey(accountId)
  if (!account) return 0
  const removed = removeNotes(listPrivateNotes(account))
  notify(account) // Also discard unsaved edits in any mounted readers.
  return removed
}
