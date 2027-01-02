import ContactMergeModal from './ContactMergeModal.jsx'
import { detectDuplicateGroups } from '../utils/contactDedupe.js'
import { loadGoogleSyncAccess } from './accountProvider.js'
import { copyTextToClipboard } from '../utils/externalLinks.js'
import { useToasts } from '../utils/useToasts.js'
import { confirmDialog } from '../utils/dialog.js'
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { requestNewCompose } from '../utils/mailtoInbox.js'
import { requestNewEvent, requestNewTask } from '../utils/crossLinks.js'
import { useOfflineSync } from '../context/OfflineSyncContext.jsx'
import {
  carddavGetConfig, carddavSetConfig, carddavStatus, carddavSyncContacts,
  createContact, createList, deleteContact, deleteList, displayNameOf, emptyCard,
  exportVcf, fetchCarddavBooks, fetchContacts, fetchLists, fetchSuggestions, getContactsBackend,
  googleContactsAccess, googleSyncContacts, importVcf, normalizeCard, primaryEmailOf,
  primaryPhoneOf, renameList, setContactsBackend, updateContact,
} from '../utils/contactsApi.js'
import { googleReconnect } from '../utils/calendarApi.js'
import { DavAccountModal, SyncChoiceModal, syncLabel } from './SyncSetup.jsx'
import { useAvatar } from '../utils/avatar.js'
import EmptyState from './common/EmptyState.jsx'
import { notify } from '../utils/notify.js'
import { apiFetch } from '../utils/api.js'
import { parseIsoLocal } from '../utils/calendarApi.js'
import './ContactsSection.css'

const EMAIL_LABELS = ['work', 'home', 'other']
const PHONE_LABELS = ['mobile', 'work', 'home', 'main', 'workFax', 'homeFax', 'pager', 'other']
const ADDRESS_LABELS = ['work', 'home', 'other']
const WEBSITE_LABELS = ['work', 'home', 'other']

function ContactAvatar({ card, size = 40 }) {
  const { tone, initials } = useAvatar(primaryEmailOf(card), displayNameOf(card))
  const style = { width: size, height: size }
  if (card?.photo) {
    return <div className="cs-avatar" style={style}><img src={card.photo} alt="" /></div>
  }

  return (
    <div className="cs-avatar" aria-hidden="true" style={{
      ...style,
      fontSize: Math.max(10, Math.round(size * 0.36)),
      backgroundColor: `var(--avatar-${tone}-bg, var(--c-surface-3))`,
      color: `var(--avatar-${tone}-text, var(--c-text-1))`,
    }}>
      {initials}
    </div>
  )
}

function downloadText(filename, text, mime = 'text/vcard;charset=utf-8') {
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function slugifyFilename(name) {
  const base = (name || 'contact').trim().replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '')
  return `${base || 'contact'}.vcf`
}

const icon = (name) => <img src={`/img/icons/${name}.svg`} className="svg-icon-inline" alt="" />

// Shape check for contact email addresses, a little stricter than the
// composer's send-time check (utils/compose.js): exactly one @, no spaces,
// quotes or list separators, and a domain made of non-empty dot-separated
// labels. It catches typos such as "a@@example.com" or "name@example"
// without trying to be a full RFC 5322 parser.
const CONTACT_EMAIL_RE = /^[^\s@<>(),;:"]+@(?:[^\s@<>(),;:".]+\.)+[^\s@<>(),;:".]+$/

export function isPlausibleContactEmail(value) {
  return CONTACT_EMAIL_RE.test(`${value ?? ''}`.trim())
}

/** Indexes of filled-in email rows on a contact card that are not addresses. */
export function invalidContactEmailIndexes(card) {
  const out = []
  ;(card?.emails || []).forEach((entry, idx) => {
    const value = `${entry?.value ?? ''}`.trim()
    if (value && !isPlausibleContactEmail(value)) out.push(idx)
  })
  return out
}

// ── Person timeline: recent mail and meetings with a contact ──
// Served from the account's local SQLite cache by
// GET /api/contacts/:account/timeline?email=…, so opening it never touches the
// network. Hide the card when an older backend has no timeline route.
const TIMELINE_LIMIT = 20
const TIMELINE_ROWS = 5
const timelineUnsupported = new Set()

async function fetchContactTimeline(accountId, email, signal) {
  const query = new URLSearchParams({ email, limit: String(TIMELINE_LIMIT) })
  const res = await apiFetch(`/api/contacts/${encodeURIComponent(accountId)}/timeline?${query}`, { signal })
  if ([404, 405, 501].includes(res.status)) {
    timelineUnsupported.add(String(accountId))
    return { status: 'unsupported' }
  }
  if (res.status === 400) return { status: 'unsupported' }
  if (!res.ok) throw new Error(`Request failed (${res.status})`)
  return { status: 'ready', ...normalizeTimeline(await res.json()) }
}

function normalizeTimeline(data) {
  const text = (value) => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value))
  const mails = (Array.isArray(data?.mails) ? data.mails : []).map((mail, index) => ({
    key: `${text(mail?.mailbox)}:${text(mail?.uid) || index}`,
    subject: text(mail?.subject),
    date: text(mail?.date),
    snippet: text(mail?.preview_snippet ?? mail?.snippet),
    seen: mail?.seen !== false,
    hasAttachments: Boolean(mail?.has_attachments ?? mail?.hasAttachments),
  }))
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const events = (Array.isArray(data?.events) ? data.events : []).map((event, index) => {
    const start = text(event?.start)
    return {
      key: `${text(event?.id) || index}:${start}`,
      title: text(event?.title),
      start,
      startDate: parseIsoLocal(start),
      hasTime: /T\d{2}:\d{2}/.test(start),
    }
  })
  // Upcoming meetings first (soonest first), then past ones (latest first).
  const upcoming = events.filter((e) => e.startDate && e.startDate >= today).sort((a, b) => a.startDate - b.startDate)
  const past = events.filter((e) => !e.startDate || e.startDate < today).sort((a, b) => (b.startDate || 0) - (a.startDate || 0))
  return {
    mails,
    events: [...upcoming, ...past],
    mailCount: Number.isFinite(Number(data?.mail_count)) ? Number(data.mail_count) : mails.length,
    eventCount: Number.isFinite(Number(data?.event_count)) ? Number(data.event_count) : events.length,
  }
}

// Mail: today's messages show their time, older ones their date. Meetings
// show date and time (or the date alone when all-day).
function formatTimelineDate(date, locale, { kind = 'mail', withTime = true } = {}) {
  if (!date || Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  try {
    if (kind === 'mail' && sameDay) return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    if (kind === 'mail') withTime = false
    return date.toLocaleDateString(locale, {
      day: 'numeric', month: 'short',
      ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
      ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
    })
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

function TimelineGlyph({ name }) {
  return (
    <svg className="cs-tl-glyph" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {name === 'mail' && <><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" /><path d="m3 4.5 5 4 5-4" /></>}
      {name === 'event' && <><rect x="2.5" y="3.5" width="11" height="10" rx="1.5" /><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3" /></>}
      {name === 'clip' && <path d="m10.5 5-4.2 4.2a1.2 1.2 0 0 0 1.7 1.7l4.4-4.4a2.4 2.4 0 0 0-3.4-3.4L4.6 7.5a3.6 3.6 0 0 0 5.1 5.1L13 9.3" />}
    </svg>
  )
}

// Keyed by account + address by the caller, so a new contact starts fresh.
function ContactTimeline({ accountId, email, t, locale }) {
  const unsupported = timelineUnsupported.has(String(accountId))
  const [state, setState] = useState(() => ({ status: unsupported ? 'unsupported' : 'loading' }))
  const headingId = useId()

  useEffect(() => {
    if (!accountId || !email || timelineUnsupported.has(String(accountId))) return undefined
    const controller = new AbortController()
    fetchContactTimeline(accountId, email, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setState(result) })
      .catch((error) => {
        if (controller.signal.aborted || error?.name === 'AbortError') return
        setState({ status: 'error' })
      })
    return () => controller.abort()
  }, [accountId, email])

  if (!email || state.status === 'unsupported') return null

  const busy = state.status === 'loading'
  return (
    <section className="cs-timeline" aria-labelledby={headingId} aria-busy={busy}>
      <h3 id={headingId} className="cs-visually-hidden">{`${t('Mails')} · ${t('Agenda')}`}</h3>
      {busy && (
        <div className="cs-tl-skeleton" aria-label={t('Loading…')} role="status">
          {[0, 1, 2].map((row) => <span key={row} className="cs-tl-skeleton-row" />)}
        </div>
      )}
      {state.status === 'error' && <p className="cs-tl-empty" role="status">{t('Could not load messages.')}</p>}
      {state.status === 'ready' && (
        <>
          <div className="cs-tl-group">
            <h4 className="cs-tl-head">
              <TimelineGlyph name="mail" />
              <span>{t('Mails')}</span>
              {state.mailCount > 0 && <span className="cs-tl-count">{state.mailCount}</span>}
            </h4>
            {state.mails.length === 0 ? (
              <p className="cs-tl-empty">{t('No messages')}</p>
            ) : (
              <ul className="cs-tl-list">
                {state.mails.slice(0, TIMELINE_ROWS).map((mail) => {
                  const date = mail.date ? new Date(mail.date) : null
                  return (
                    <li key={mail.key} className={`cs-tl-row cs-tl-row--mail${mail.seen ? '' : ' is-unread'}`}>
                      <span className="cs-tl-main">
                        <span className="cs-tl-title">
                          {!mail.seen && <span className="cs-visually-hidden">{t('Unread')}: </span>}
                          <bdi>{mail.subject || t('(No Subject)')}</bdi>
                        </span>
                        {mail.snippet && <span className="cs-tl-snippet"><bdi>{mail.snippet}</bdi></span>}
                      </span>
                      <span className="cs-tl-meta">
                        {mail.hasAttachments && (
                          <span className="cs-tl-clip" role="img" aria-label={t('Has attachments')} title={t('Has attachments')}><TimelineGlyph name="clip" /></span>
                        )}
                        <bdi className="cs-tl-date">{formatTimelineDate(date, locale) || mail.date}</bdi>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
          <div className="cs-tl-group">
            <h4 className="cs-tl-head">
              <TimelineGlyph name="event" />
              <span>{t('Agenda')}</span>
              {state.eventCount > 0 && <span className="cs-tl-count">{state.eventCount}</span>}
            </h4>
            {state.events.length === 0 ? (
              <p className="cs-tl-empty">{t('No events in this period.')}</p>
            ) : (
              <ul className="cs-tl-list">
                {state.events.slice(0, TIMELINE_ROWS).map((event) => (
                  <li key={event.key} className="cs-tl-row cs-tl-row--event">
                    <span className="cs-tl-main">
                      <span className="cs-tl-title"><bdi>{event.title || t('Untitled event')}</bdi></span>
                    </span>
                    <bdi className="cs-tl-date">{formatTimelineDate(event.startDate, locale, { kind: 'event', withTime: event.hasTime }) || event.start}</bdi>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  )
}

function readStorage(key) {
  try { return globalThis.localStorage?.getItem(key) ?? null } catch { return null }
}
function writeStorage(key, value) {
  try { globalThis.localStorage?.setItem(key, value) } catch { /* ignore storage errors */ }
}

export default function ContactsSection({ accountId, toolbarStyle = 'icon_text_small', searchQuery }) {
  const { t, i18n } = useTranslation()
  const { networkOnline } = useOfflineSync()
  const [sortOrder, setSortOrder] = useState(() =>
    readStorage('contacts_sort_order') === 'desc' ? 'desc' : 'asc',
  )
  const [contacts, setContacts] = useState([])
  const [mergeOpen, setMergeOpen] = useState(false)
  const duplicateCount = useMemo(() => detectDuplicateGroups(contacts).length, [contacts])
  const [lists, setLists] = useState([])
  const [counts, setCounts] = useState({ total: 0, favorites: 0 })
  const [loading, setLoading] = useState(false)
  // Search is driven entirely by the app navbar (searchQuery prop).
  const search = searchQuery || ''
  const [showFavorites, setShowFavorites] = useState(false)
  const [addressBooks, setAddressBooks] = useState(null)
  const [bookSelection, setBookSelection] = useState(null)
  const books = addressBooks?.accountId === accountId ? addressBooks.items : []
  const activeBook = bookSelection?.accountId === accountId ? bookSelection.href : null
  const [activeList, setActiveList] = useState(null) // list_id or null
  const [selectedId, setSelectedId] = useState(null)
  const [mode, setMode] = useState('view') // 'view' | 'edit' | 'create'
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const { toasts, pushToast, dismissToast } = useToasts(3200)

  const [creatingList, setCreatingList] = useState(false)
  const [renamingId, setRenamingId] = useState(null)
  // Contacts sync backend: '', 'google', 'carddav' or 'local' (single-choice).
  const [backend, setBackend] = useState('')
  const [googleGmail, setGoogleGmail] = useState(false) // account is a Google account
  const [googleGranted, setGoogleGranted] = useState(false) // token actually grants Contacts
  const [carddavAvailable, setCarddavAvailable] = useState(false)
  const [carddavOpen, setCarddavOpen] = useState(false)
  const [cloudOpen, setCloudOpen] = useState(false) // choice modal (onboarding + settings)
  const [reconnecting, setReconnecting] = useState(false)
  const fileInputRef = useRef(null)
  const newContactRef = useRef(null)
  const deleteContactRef = useRef(null)
  const syncBusy = useRef(false)
  const syncTimerRef = useRef(null)
  const syncSoonRef = useRef(() => {})
  const accountIdRef = useRef(accountId)
  const listsReqIdRef = useRef(0)
  const booksReqIdRef = useRef(0)
  const contactsReqIdRef = useRef(0)

  useEffect(() => {
    accountIdRef.current = accountId
    listsReqIdRef.current += 1
    booksReqIdRef.current += 1
    contactsReqIdRef.current += 1
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    setMergeOpen(false)
    setContacts([])
    setLists([])
    setCounts({ total: 0, favorites: 0 })
    setActiveList(null)
    setShowFavorites(false)
    setSelectedId(null)
    setMode('view')
    setDraft(null)
    setCreatingList(false)
    setRenamingId(null)
    setCloudOpen(false)
    setCarddavOpen(false)
  }, [accountId])

  const reloadLists = useCallback(async () => {
    if (!accountId) return
    const reqId = ++listsReqIdRef.current
    try {
      const data = await fetchLists(accountId)
      if (reqId !== listsReqIdRef.current || accountIdRef.current !== accountId) return
      setLists(data.lists || [])
      setCounts({ total: data.total || 0, favorites: data.favorites || 0 })
    } catch {
      // non-fatal
    }
  }, [accountId])

  const reloadBooks = useCallback(async () => {
    if (!accountId) return
    const reqId = ++booksReqIdRef.current
    try {
      const items = await fetchCarddavBooks(accountId)
      if (reqId !== booksReqIdRef.current || accountIdRef.current !== accountId) return
      setAddressBooks({ accountId, items })
      setBookSelection((current) => current?.accountId === accountId && !items.some((book) => book.href === current.href)
        ? null : current)
    } catch { /* Cached contacts remain available. */ }
  }, [accountId])

  useEffect(() => { void reloadBooks() }, [reloadBooks])

  // `silent` skips the loading spinner — used by the background auto-refresh.
  const reload = useCallback(async ({ silent = false } = {}) => {
    if (!accountId) return
    const reqId = ++contactsReqIdRef.current
    if (!silent) setLoading(true)
    try {
      const rows = await fetchContacts(accountId, { search, favorites: showFavorites, list: activeList, addressBook: activeBook })
      if (reqId !== contactsReqIdRef.current || accountIdRef.current !== accountId) return
      setContacts((rows || []).map((r) => ({ ...r, card: normalizeCard(r.card) })))
    } catch (e) {
      if (reqId !== contactsReqIdRef.current || accountIdRef.current !== accountId) return
      if (!silent) pushToast(e.message || t('Could not load contacts.'), 'error')
    } finally {
      if (!silent && reqId === contactsReqIdRef.current) setLoading(false)
    }
  }, [accountId, search, showFavorites, activeList, activeBook, pushToast, t])

  useEffect(() => {
    const id = setTimeout(() => reload(), search ? 220 : 0)
    return () => clearTimeout(id)
  }, [reload, search])

  useEffect(() => { reloadLists() }, [reloadLists])

  // Load the sync backend choice + backend availability for this account, then
  // silently adopt an already-working backend when nothing has been chosen yet.
  // Anything else leaves the choice unmade, so the toolbar offers "Set up sync"
  // instead of nagging. Mirrors the Calendar tab.
  useEffect(() => {
    if (!accountId) {
      setBackend(''); setGoogleGmail(false); setGoogleGranted(false); setCarddavAvailable(false)
      return undefined
    }
    const controller = new AbortController()
    const { signal } = controller
    ;(async () => {
      const [pref, access, carddav] = await Promise.all([
        getContactsBackend(accountId).catch(() => null),
        loadGoogleSyncAccess(accountId, googleContactsAccess, { signal, cache: 'no-store' }).catch(() => null),
        carddavStatus(accountId).catch(() => ({ available: false })),
      ])
      if (signal.aborted) return
      const chosen = pref?.backend === 'google' && access?.gmail === false ? '' : (pref?.backend || '')
      setBackend(chosen)
      setGoogleGmail(!!access?.gmail)
      setGoogleGranted(Boolean(access?.gmail && access.granted))
      setCarddavAvailable(!!carddav.available)
      if (chosen || !pref || !access) return
      if (access.gmail && access.granted) {
        setContactsBackend(accountId, 'google').catch((err) => console.warn('[ContactsSection] Backend preference update failed:', err)); setBackend('google')
      } else if (carddav.available) {
        setContactsBackend(accountId, 'carddav').catch((err) => console.warn('[ContactsSection] Backend preference update failed:', err)); setBackend('carddav')
      }
    })()
    return () => controller.abort()
  }, [accountId])

  const refreshAll = useCallback(async (opts) => {
    await Promise.all([reload(opts), reloadLists(), reloadBooks()])
  }, [reload, reloadLists, reloadBooks])

  async function mergeContacts(primary, duplicates) {
    // Save the complete card first. Refresh even after a partial delete so
    // a retry only includes records that still exist.
    await updateContact(accountId, primary.id, primary.card)
    try {
      for (const duplicate of duplicates) {
        await deleteContact(accountId, duplicate.id)
        if (accountIdRef.current === accountId) {
          setSelectedId((id) => id === duplicate.id ? primary.id : id)
        }
      }
    } finally {
      if (accountIdRef.current === accountId) await refreshAll({ silent: true })
    }
  }

  // Keep the list fresh with no manual "refresh": re-fetch quietly every 5s.
  const refreshAllRef = useRef(refreshAll)
  useEffect(() => { refreshAllRef.current = refreshAll }, [refreshAll])
  useEffect(() => {
    if (!accountId) return undefined
    const id = setInterval(() => { if (!document.hidden) refreshAllRef.current({ silent: true }) }, 30000)
    return () => clearInterval(id)
  }, [accountId])

  const selected = useMemo(
    () => contacts.find((c) => c.id === selectedId) || null,
    [contacts, selectedId],
  )

  const grouped = useMemo(() => {
    const groups = new Map()
    const collator = new Intl.Collator(i18n.language, { sensitivity: 'base' })
    const compareNames = (a, b) => sortOrder === 'desc' ? collator.compare(b, a) : collator.compare(a, b)
    const sorted = [...contacts].sort((a, b) =>
      Number(Boolean(b.card.isFavorite)) - Number(Boolean(a.card.isFavorite)) ||
      compareNames(displayNameOf(a.card), displayNameOf(b.card)),
    )
    for (const c of sorted) {
      const name = displayNameOf(c.card)
      const firstChar = Array.from(name)[0] || ''
      const letter = firstChar ? firstChar.toLocaleUpperCase(i18n.language || 'en') : '#'
      const key = /\p{L}/u.test(letter) ? letter : '#'
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(c)
    }
    return Array.from(groups.entries()).sort(([a], [b]) => {
      if (a === '#') return 1
      if (b === '#') return -1
      return compareNames(a, b)
    })
  }, [contacts, i18n.language, sortOrder])

  const startCreate = useCallback((prefill) => {
    const card = prefill ? normalizeCard(prefill) : emptyCard()
    if (activeBook) card.addressBook = activeBook
    // New contacts inherit the currently-viewed list.
    if (activeList != null) {
      const l = lists.find((x) => x.list_id === activeList)
      if (l && !card.categories.includes(l.name)) card.categories = [...card.categories, l.name]
    }
    setDraft(card)
    setMode('create')
  }, [activeBook, activeList, lists])

  const startEdit = useCallback(() => {
    if (!selected) return
    setDraft(normalizeCard(selected.card))
    setMode('edit')
  }, [selected])

  const cancelEdit = useCallback(() => { setDraft(null); setMode('view') }, [])

  const handleSave = useCallback(async () => {
    if (!draft) return
    if (invalidContactEmailIndexes(draft).length) {
      pushToast(t('Enter a valid email address, like name@example.com.'), 'error')
      return
    }
    if (mode !== 'create' && !selected) {
      pushToast(t('Save failed'), 'error')
      return
    }
    setSaving(true)
    try {
      let rec
      if (mode === 'create') {
        rec = await createContact(accountId, draft)
        pushToast(t('Contact added'))
      } else {
        rec = await updateContact(accountId, selected.id, draft)
        pushToast(t('Contact saved'))
      }
      await refreshAll()
      syncSoonRef.current()
      setSelectedId(rec.id)
      setMode('view')
      setDraft(null)
    } catch (e) {
      pushToast(e.message || t('Save failed'), 'error')
    } finally {
      setSaving(false)
    }
  }, [accountId, draft, mode, selected, refreshAll, pushToast, t])

  const handleDelete = useCallback(async (rec) => {
    const target = rec || selected
    if (!target) return
    if (!await confirmDialog(t('Delete this contact?'))) return
    try {
      await deleteContact(accountId, target.id)
      if (selectedId === target.id) {
        if (document.activeElement === deleteContactRef.current) newContactRef.current?.focus()
        setSelectedId(null)
        setMode('view')
        setDraft(null)
      }
      await refreshAll()
      syncSoonRef.current()
      pushToast(t('Contact deleted'))
    } catch (e) {
      pushToast(e.message || t('Could not delete the contact.'), 'error')
    }
  }, [accountId, selected, selectedId, refreshAll, pushToast, t])

  const handleToggleFavorite = useCallback(async (rec) => {
    try {
      await updateContact(accountId, rec.id, { ...normalizeCard(rec.card), isFavorite: !rec.card.isFavorite })
      await refreshAll()
      syncSoonRef.current()
    } catch (e) {
      pushToast(e.message || t('Could not save the change.'), 'error')
    }
  }, [accountId, refreshAll, pushToast, t])

  const handleImportFile = useCallback(async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      if (!/BEGIN:VCARD/i.test(text)) {
        notify.error(t('This file is not a vCard. Choose a .vcf file exported from your phone or another contacts app.'))
        return
      }
      const result = await importVcf(accountId, text, { merge: true, addressBook: activeBook })
      await refreshAll()
      syncSoonRef.current()
      const parts = []
      if (result.imported) parts.push(t('{{n}} added', { n: result.imported }))
      if (result.updated) parts.push(t('{{n}} updated', { n: result.updated }))
      if (result.skipped) parts.push(t('{{n}} skipped', { n: result.skipped }))
      notify.success(parts.join(' · ') || t('Import complete'))
    } catch (e) {
      notify.error(e.message || t('Import failed'))
    }
  }, [accountId, activeBook, refreshAll, t])

  const handleExportAll = useCallback(async () => {
    try {
      downloadText('contacts.vcf', await exportVcf(accountId, [], activeBook))
      notify.success(t('vCard download started.'))
    } catch (e) {
      notify.error(e.message || t('Export failed'))
    }
  }, [accountId, activeBook, t])

  // Two-way sync. Reassigned every render so the auto-sync timer always calls the
  // latest closure; a ref guard prevents overlapping runs. Only the single chosen
  // backend syncs; 'local' (or an unmade choice) syncs nothing. Runs quietly in the
  // background — no button, no toast.
  const syncEnabled = (backend === 'google' && googleGranted) || (backend === 'carddav' && carddavAvailable)
  const runSyncRef = useRef(async () => {})
  runSyncRef.current = async () => {
    // Cloud sync only runs while online — no point hammering Google/CardDAV with
    // failing requests offline. The local view keeps refreshing regardless.
    if (!syncEnabled || !networkOnline || syncBusy.current) return
    syncBusy.current = true
    try {
      if (backend === 'google') await googleSyncContacts(accountId)
      else await carddavSyncContacts(accountId)
      await refreshAll({ silent: true })
    } catch { /* transient network / auth issues are non-fatal */ } finally {
      syncBusy.current = false
    }
  }

  // ── Sync-choice handlers (shared by onboarding + settings) ──
  const chooseGoogle = useCallback(async () => {
    if (reconnecting) return
    setReconnecting(true)
    try {
      await googleReconnect(accountId, (p) => {
        if (p === 'pending') pushToast(t('Complete sign-in in your browser, then return here…'), 'info')
      })
      await setContactsBackend(accountId, 'google').catch((err) => console.warn('[ContactsSection] Backend preference update failed:', err))
      if (accountIdRef.current !== accountId) return
      setBackend('google'); setGoogleGranted(true); setGoogleGmail(true)
      setCloudOpen(false)
      pushToast(t('Connected to Google Contacts.'), 'info')
      setTimeout(() => runSyncRef.current(), 100)
    } catch (e) {
      if (accountIdRef.current === accountId) {
        pushToast(e.message || t('Google sign-in failed. Please try again.'), 'error')
      }
    } finally {
      setReconnecting(false)
    }
  }, [accountId, reconnecting, pushToast, t])

  const chooseCarddav = useCallback(() => { setCloudOpen(false); setCarddavOpen(true) }, [])

  const chooseLocal = useCallback(async () => {
    await setContactsBackend(accountId, 'local').catch((err) => console.warn('[ContactsSection] Backend preference update failed:', err))
    if (accountIdRef.current !== accountId) return
    setBackend('local'); setCloudOpen(false)
    pushToast(t('Contacts will stay on this device only.'), 'info')
  }, [accountId, pushToast, t])

  // Sync on every change (debounced so a burst of edits coalesces into one push).
  syncSoonRef.current = () => {
    if (!syncEnabled) return
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current)
    syncTimerRef.current = setTimeout(() => runSyncRef.current(), 1200)
  }
  useEffect(() => () => { if (syncTimerRef.current) clearTimeout(syncTimerRef.current) }, [])

  // Auto ("paso") sync: sync once a backend is available AND we're online (so
  // regaining connectivity kicks an immediate catch-up sync), then periodically.
  useEffect(() => {
    if (!syncEnabled || !networkOnline) return undefined
    runSyncRef.current()
    const id = setInterval(() => { if (!document.hidden) runSyncRef.current() }, 30000)
    return () => clearInterval(id)
  }, [syncEnabled, networkOnline])

  // The CardDAV form and the API talk in the same shapes; bind the account id here
  // so the shared modal stays store-agnostic.
  const carddavGet = useCallback(() => carddavGetConfig(accountId), [accountId])
  const carddavSet = useCallback((payload) => carddavSetConfig(accountId, payload), [accountId])
  const describeCarddav = useCallback((res) => {
    const n = res && typeof res.addressBooks === 'number' ? res.addressBooks : null
    return n != null
      ? t('Connected — {{count}} address book(s) found.', { count: n })
      : t('CardDAV connected.')
  }, [t])

  const handleExportOne = useCallback(async (rec) => {
    try {
      downloadText(slugifyFilename(displayNameOf(rec.card)), await exportVcf(accountId, [rec.id]))
      notify.success(t('vCard download started.'))
    } catch (e) {
      notify.error(e.message || t('Export failed'))
    }
  }, [accountId, t])

  const emailContact = useCallback((rec) => {
    const email = primaryEmailOf(rec.card)
    if (email) requestNewCompose({ to: email })
  }, [])

  // Cross-feature: hand a contact off to Calendar or Todo.
  const newEventForContact = useCallback((rec) => {
    const email = primaryEmailOf(rec.card)
    const name = displayNameOf(rec.card)
    requestNewEvent({
      title: name ? t('Meeting with {{name}}', { name }) : '',
      attendees: email ? [{ name, email, status: '' }] : [],
    })
  }, [t])
  const newTaskForContact = useCallback((rec) => {
    const name = displayNameOf(rec.card)
    const email = primaryEmailOf(rec.card)
    requestNewTask({
      title: name ? t('Follow up with {{name}}', { name }) : '',
      notes: email,
    })
  }, [t])

  // ── List management ──
  const submitCreateList = useCallback(async (name) => {
    const trimmed = (name || '').trim()
    setCreatingList(false)
    if (!trimmed) return
    try {
      const l = await createList(accountId, trimmed)
      await reloadLists()
      syncSoonRef.current()
      setShowFavorites(false)
      setActiveList(l.list_id)
    } catch (e) {
      pushToast(e.message || t('Could not create the list.'), 'error')
    }
  }, [accountId, reloadLists, pushToast, t])

  const submitRenameList = useCallback(async (listId, name) => {
    const trimmed = (name || '').trim()
    setRenamingId(null)
    if (!trimmed) return
    try {
      await renameList(accountId, listId, trimmed)
      await refreshAll()
      syncSoonRef.current()
    } catch (e) {
      pushToast(e.message || t('Could not rename the list.'), 'error')
    }
  }, [accountId, refreshAll, pushToast, t])

  const handleDeleteList = useCallback(async (list) => {
    if (!await confirmDialog(t('Delete the list “{{name}}”? Contacts stay, only the list is removed.', { name: list.name }))) return
    try {
      await deleteList(accountId, list.list_id)
      if (activeList === list.list_id) setActiveList(null)
      await refreshAll()
      syncSoonRef.current()
      pushToast(t('List deleted'))
    } catch (e) {
      pushToast(e.message || t('Could not delete the list.'), 'error')
    }
  }, [accountId, activeList, refreshAll, pushToast, t])

  const selectAll = () => { setShowFavorites(false); setActiveList(null); setBookSelection(null) }
  const selectFavorites = () => { setShowFavorites(true); setActiveList(null); setBookSelection(null) }
  const selectList = (id) => { setShowFavorites(false); setActiveList(id); setBookSelection(null) }
  // Lists and counts belong to the account, not the address book, and are not
  // reloaded on a book switch, so only the contact view is reset here.
  const selectBook = (href) => {
    setBookSelection({ accountId, href })
    setShowFavorites(false)
    setContacts([])
    setActiveList(null)
    setSelectedId(null)
  }

  if (!accountId) {
    return <div className="cs-root cs-empty-account"><p>{t('Select an account to manage contacts.')}</p></div>
  }

  const tb = toolbarStyle || 'icon_text_small'
  const btn = (ic, label) => {
    const showIcon = tb !== 'text_small'
    const showLabel = tb !== 'icon_small' && tb !== 'icon_large'
    return (
      <>
        {showIcon && <span className="db-submenu-main-btn__icon">{ic}</span>}
        {showLabel && <span className="db-submenu-main-btn__text">{label}</span>}
      </>
    )
  }
  const hasEmail = selected && !!primaryEmailOf(selected.card)

  return (
    <div className="cs-root">
      <input ref={fileInputRef} type="file" accept=".vcf,text/vcard,text/x-vcard" style={{ display: 'none' }} onChange={handleImportFile} />

      <ContactMergeModal open={mergeOpen} contacts={contacts} onMerge={mergeContacts} onClose={() => setMergeOpen(false)} />

      {/* ── Toolbar (matches the mail ribbon) ── */}
      <div className={`db-submenu db-submenu--${tb} cs-toolbar-bar`}>
        <ul>
          <li><button ref={newContactRef} className="db-submenu-main-btn cs-toolbar-primary" aria-label={t('New contact')} onClick={() => startCreate()}>{btn(icon('plus'), t('New contact'))}</button></li>
          <li><button className="db-submenu-main-btn" aria-label={t('New list')} onClick={() => { setActiveList(null); setShowFavorites(false); setCreatingList(true) }}>{btn(icon('label'), t('New list'))}</button></li>
          <li>
            <button type="button" className="db-submenu-main-btn" aria-label={t('Find duplicates')}
              disabled={loading || mode !== 'view'} onClick={() => setMergeOpen(true)}>
              {btn(icon('all-mails'), t('Find duplicates'))}
              {duplicateCount > 0 && <span className="cs-tl-count">{duplicateCount}</span>}
            </button>
          </li>
          {selected && (
            <>
              <li className="cs-toolbar-sep" aria-hidden="true" />
              <li><button className="db-submenu-main-btn" aria-label={t('Edit')} onClick={startEdit}>{btn(icon('new-mail'), t('Edit'))}</button></li>
              <li><button className="db-submenu-main-btn" aria-label={t('Send email')} disabled={!hasEmail} onClick={() => emailContact(selected)}>{btn(icon('mail'), t('Send email'))}</button></li>
              <li><button ref={deleteContactRef} className="db-submenu-main-btn" aria-label={t('Delete')} onClick={() => handleDelete(selected)}>{btn(icon('trash-bin'), t('Delete'))}</button></li>
            </>
          )}
          <li className="cs-toolbar-sep" aria-hidden="true" />
          <li><button className="db-submenu-main-btn" aria-label={t('Import')} onClick={() => fileInputRef.current?.click()}>{btn(icon('folder'), t('Import'))}</button></li>
          <li><button className="db-submenu-main-btn" aria-label={t('Export')} onClick={handleExportAll}>{btn(icon('save'), t('Export'))}</button></li>
          <li className="cs-toolbar-sep" aria-hidden="true" />
          <li>
            <button className="db-submenu-main-btn" onClick={() => setCloudOpen(true)} aria-label={t('Contacts sync')} title={t('Contacts sync')}>
              {btn(icon('settings'), syncLabel(t, backend, 'CardDAV'))}
            </button>
          </li>
        </ul>
      </div>

      <div className="cs-body">
        {/* ── Lists navigation ── */}
        <nav className="cs-lists-pane">
          <div key="lists-heading" className="cs-lists-head">
            <span>{t('Lists')}</span>
            <button className="cs-icon-plus" title={t('New list')} onClick={() => setCreatingList(true)}>＋</button>
          </div>

          <button key="all" className={`cs-nav-item ${!showFavorites && activeList == null && !activeBook ? 'active' : ''}`} onClick={selectAll}>
            <span className="cs-nav-ic">{icon('all-mails')}</span>
            <span className="cs-nav-label">{t('All contacts')}</span>
            <span className="cs-nav-count">{counts.total}</span>
          </button>
          <button key="favorites" className={`cs-nav-item ${showFavorites ? 'active' : ''}`} onClick={selectFavorites}>
            <span className="cs-nav-ic cs-nav-star">★</span>
            <span className="cs-nav-label">{t('Favorites')}</span>
            <span className="cs-nav-count">{counts.favorites}</span>
          </button>

          <div key="lists-divider" className="cs-nav-divider" />

          {books.length > 0 && <React.Fragment key="address-books">
            <div key="books-heading" className="cs-lists-head"><span>{t('CardDAV address books')}</span></div>
            {books.map(({ href, name }) => (
              <button key={href} className={`cs-nav-item ${activeBook === href ? 'active' : ''}`}
                onClick={() => selectBook(href)}>
                <span className="cs-nav-ic">{icon('folder')}</span>
                <span className="cs-nav-label">{name}</span>
              </button>
            ))}
            <div key="books-divider" className="cs-nav-divider" />
          </React.Fragment>}

          {creatingList && (
            <ListNameInput
              key="new-list"
              placeholder={t('List name')}
              onSubmit={submitCreateList}
              onCancel={() => setCreatingList(false)}
            />
          )}

          {lists.length === 0 && !creatingList && (
            <div key="empty-lists" className="cs-lists-empty">{t('No lists yet.')}</div>
          )}

          {lists.map((l) => (
            renamingId === l.list_id ? (
              <ListNameInput
                key={l.list_id}
                initial={l.name}
                onSubmit={(name) => submitRenameList(l.list_id, name)}
                onCancel={() => setRenamingId(null)}
              />
            ) : (
              <div key={l.list_id} className={`cs-nav-item cs-list-row ${activeList === l.list_id ? 'active' : ''}`}>
                <button className="cs-list-row-main" onClick={() => selectList(l.list_id)}>
                  <span className="cs-nav-ic">{icon('label')}</span>
                  <span className="cs-nav-label">{l.name}</span>
                  <span className="cs-nav-count">{l.count}</span>
                </button>
                <span className="cs-list-row-actions">
                  <button title={t('Rename')} onClick={() => setRenamingId(l.list_id)}>✎</button>
                  <button title={t('Delete list')} onClick={() => handleDeleteList(l)}>✕</button>
                </span>
              </div>
            )
          ))}
        </nav>

        {/* ── Contact list ── */}
        <aside className="cs-list-pane">
          <div className="cs-list-head">
            <div className="cs-count">{loading ? t('Loading…') : t('{{n}} contacts', { n: contacts.length })}</div>
            <label className="cs-sort">
              <span>{t('Sort')}</span>
              <select className="cs-select cs-sort-select" aria-label={t('Sort contacts')} value={sortOrder} onChange={(e) => {
                writeStorage('contacts_sort_order', e.target.value)
                setSortOrder(e.target.value)
              }}>
                <option value="asc">{t('Name (A–Z)')}</option>
                <option value="desc">{t('Name (Z–A)')}</option>
              </select>
            </label>
          </div>

          <div className="cs-list">
            {!loading && contacts.length === 0 && (
              <EmptyState compact title={search || showFavorites || activeList != null || activeBook != null
                ? t('No matching contacts.')
                : t('No contacts yet. Add one or import a .vcf file.')} />
            )}
            {grouped.map(([letter, items]) => (
              <div key={letter} className="cs-group">
                <div className="cs-group-head">{letter}</div>
                {items.map((rec) => (
                  <div key={rec.id} className={`cs-list-item ${selectedId === rec.id ? 'active' : ''}`}>
                    <button type="button" className="cs-list-item-open" onClick={() => { setSelectedId(rec.id); setMode('view') }}>
                      <ContactAvatar card={rec.card} size={38} />
                      <span className="cs-list-item-text">
                        <span className="cs-list-item-name">{displayNameOf(rec.card) || t('(no name)')}</span>
                        <span className="cs-list-item-sub">{primaryEmailOf(rec.card) || rec.card.organization?.company || primaryPhoneOf(rec.card) || ''}</span>
                      </span>
                    </button>
                    <button type="button" className={`cs-star ${rec.card.isFavorite ? 'on' : ''}`}
                      aria-label={t('Toggle favorite')} aria-pressed={Boolean(rec.card.isFavorite)}
                      title={t('Toggle favorite')} onClick={() => handleToggleFavorite(rec)}>
                      {rec.card.isFavorite ? '★' : '☆'}
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </aside>

        {/* ── Detail / editor ── */}
        <section className="cs-detail-pane">
          {mode === 'view' && !selected && (
            <ContactsWelcome onNew={() => startCreate()} t={t} accountId={accountId} onPickSuggestion={startCreate} />
          )}
          {mode === 'view' && selected && (
            <ContactView
              key={JSON.stringify([accountId, selected.id])}
              rec={selected} t={t} pushToast={pushToast} accountId={accountId} locale={i18n.language || 'en'}
              onEdit={startEdit} onDelete={() => handleDelete(selected)}
              onEmail={() => emailContact(selected)} onExport={() => handleExportOne(selected)}
              onToggleFavorite={() => handleToggleFavorite(selected)}
              onNewEvent={() => newEventForContact(selected)} onNewTask={() => newTaskForContact(selected)}
              onOpenList={(name) => { const l = lists.find((x) => x.name === name); if (l) selectList(l.list_id) }}
            />
          )}
          {(mode === 'edit' || mode === 'create') && draft && (
            <ContactEditor t={t} draft={draft} setDraft={setDraft} saving={saving} isNew={mode === 'create'} lists={lists} onCancel={cancelEdit} onSave={handleSave} />
          )}
        </section>
      </div>

      {/* ── Sync-choice modal (first-run onboarding + settings) ── */}
      {cloudOpen && (
        <SyncChoiceModal
          t={t}
          title={t('Contacts sync')}
          intro={t('Choose where your contacts live. You can change this anytime.')}
          backend={backend}
          davKey="carddav"
          googleAvailable={googleGmail}
          reconnecting={reconnecting}
          googleTitle={t('Google Contacts')}
          googleDesc={t('Two-way sync with your Google account.')}
          davTitle={t('Another server (CardDAV)')}
          davDesc={t('iCloud, Nextcloud, Fastmail, mailbox.org, Radicale…')}
          localTitle={t('This device only')}
          localDesc={t('No cloud. Contacts stay local to this app.')}
          onGoogle={chooseGoogle}
          onDav={chooseCarddav}
          onLocal={chooseLocal}
          onClose={() => setCloudOpen(false)}
        />
      )}

      {/* ── CardDAV account modal ── */}
      {carddavOpen && (
        <DavAccountModal
          t={t}
          title={t('CardDAV account')}
          hint={t('Sync contacts two-way with any CardDAV server (Nextcloud, iCloud, Fastmail, mailbox.org, Radicale…). Most providers need an app-specific password.')}
          urlPlaceholder="https://carddav.example.com/"
          getConfig={carddavGet}
          setConfig={carddavSet}
          describeResult={describeCarddav}
          pushToast={pushToast}
          onClose={() => setCarddavOpen(false)}
          onChanged={async (available) => {
            if (accountIdRef.current !== accountId) return
            setCarddavAvailable(available)
            if (available) {
              await setContactsBackend(accountId, 'carddav').catch((err) => console.warn('[ContactsSection] Backend preference update failed:', err))
              if (accountIdRef.current !== accountId) return
              setBackend('carddav')
              setTimeout(() => runSyncRef.current(), 100)
            } else if (backend === 'carddav') {
              await setContactsBackend(accountId, '').catch((err) => console.warn('[ContactsSection] Backend preference update failed:', err))
              if (accountIdRef.current !== accountId) return
              setBackend('')
            }
          }}
        />
      )}

      <div className="cs-toasts" role="status">
        {toasts.map((toast) => (
          <div key={toast.id} className={`cs-toast cs-toast--${toast.type}`}>
            <span className="cs-toast-text">{toast.text}</span>
            <button className="cs-toast-close" onClick={() => dismissToast(toast.id)} title={t('Dismiss')}>✕</button>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─────────────────────────── List name inline input ───────────────────────────

function ListNameInput({ initial = '', placeholder, onSubmit, onCancel }) {
  const [value, setValue] = useState(initial)
  const ref = useRef(null)
  const doneRef = useRef(false)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  const finish = (cb) => {
    if (doneRef.current) return
    doneRef.current = true
    cb()
  }
  return (
    <input
      ref={ref}
      className="cs-list-name-input"
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(() => onSubmit(value))
        else if (e.key === 'Escape') finish(onCancel)
      }}
      onBlur={() => finish(() => onSubmit(value))}
    />
  )
}

// ─────────────────────────── Welcome / suggestions ───────────────────────────

function ContactsWelcome({ onNew, onPickSuggestion, accountId, t }) {
  const [suggestions, setSuggestions] = useState([])
  useEffect(() => {
    let alive = true
    fetchSuggestions(accountId)
      .then((s) => { if (alive) setSuggestions(Array.isArray(s) ? s : []) })
      .catch(() => { if (alive) setSuggestions([]) })
    return () => { alive = false }
  }, [accountId])

  return (
    <div className="cs-welcome">
      <h2>{t('Contacts')}</h2>
      <p>{t('Select a contact to view details, or add a new one.')}</p>
      <button className="cs-btn cs-btn--primary" onClick={onNew}>{t('New contact')}</button>

      {suggestions.length > 0 && (
        <div className="cs-suggest">
          <div className="cs-suggest-head">{t('People you email often')}</div>
          <p className="cs-suggest-hint">{t('Not in your contacts yet — click to add.')}</p>
          <div className="cs-suggest-list">
            {suggestions.slice(0, 8).map((s) => (
              <button key={s.email} className="cs-suggest-item" onClick={() => {
                const card = emptyCard()
                card.displayName = s.name || ''
                if (s.name) {
                  const parts = s.name.trim().split(/\s+/)
                  card.name.first = parts[0] || ''
                  card.name.last = parts.slice(1).join(' ')
                }
                card.emails = [{ label: 'work', value: s.email }]
                onPickSuggestion(card)
              }}>
                <ContactAvatar card={{ displayName: s.name, emails: [{ value: s.email }] }} size={32} />
                <div className="cs-suggest-item-text">
                  <div className="cs-suggest-item-name">{s.name || s.email}</div>
                  <div className="cs-suggest-item-sub">{s.email} · {t('{{n}} emails', { n: s.count })}</div>
                </div>
                <span className="cs-suggest-add">＋</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ─────────────────────────── Read-only view ───────────────────────────

function labelText(t, label) {
  const map = {
    work: t('Work'), home: t('Home'), other: t('Other'), mobile: t('Mobile'),
    main: t('Main'), workFax: t('Work fax'), homeFax: t('Home fax'), pager: t('Pager'), im: t('IM'),
  }
  return map[label] || label
}

function Field({ label, children }) {
  return (
    <div className="cs-field">
      <div className="cs-field-label">{label}</div>
      <div className="cs-field-value">{children}</div>
    </div>
  )
}

export function ContactView({ rec, t, accountId, locale, onEdit, onDelete, onEmail, onExport, onToggleFavorite, onNewEvent, onNewTask, onOpenList, pushToast }) {
  const card = rec.card
  const viewRef = useRef(null)
  const emails = (card.emails ?? []).map((entry) => String(entry?.value ?? ''))
  const addresses = [...new Set(emails.map((value) => value.trim()).filter(Boolean))]
  const safeToCopyAll = addresses.length > 1 && addresses.every(isPlausibleContactEmail)
    && !emails.some((value) => /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(value))

  async function copyContactValue(value) {
    try {
      await copyTextToClipboard(value, { throwOnError: true })
      if (viewRef.current) pushToast(t('Copied'))
    } catch {
      if (viewRef.current) pushToast(t('Could not copy to clipboard'), 'error')
    }
  }

  const timelineEmail = (primaryEmailOf(card) || '').trim()
  const org = card.organization || {}
  const person = card.personal || {}
  const subtitle = [org.jobTitle, org.company].filter(Boolean).join(' · ')
  const hasEmail = !!primaryEmailOf(card)

  const addressText = (a) => [
    a.street, [a.postalCode, a.city].filter(Boolean).join(' '),
    [a.state, a.country].filter(Boolean).join(', '),
  ].filter((s) => (s || '').trim()).join('\n')

  return (
    <div ref={viewRef} className="cs-view">
      <div className="cs-view-header">
        <ContactAvatar card={card} size={72} />
        <div className="cs-view-heading">
          <div className="cs-view-name">
            {displayNameOf(card) || t('(no name)')}
            <button type="button" aria-pressed={Boolean(card.isFavorite)} aria-label={t('Toggle favorite')} className={`cs-star ${card.isFavorite ? 'on' : ''}`} onClick={onToggleFavorite} title={t('Toggle favorite')}>
              {card.isFavorite ? '★' : '☆'}
            </button>
          </div>
          {subtitle && <div className="cs-view-sub">{subtitle}</div>}
          {card.name?.nickname && <div className="cs-view-nick">“{card.name.nickname}”</div>}
        </div>
      </div>

      <div className="cs-view-actions">
        <button className="cs-btn cs-btn--primary" disabled={!hasEmail} onClick={onEmail}>{t('Send email')}</button>
        <button className="cs-btn" onClick={onNewEvent}>{t('New event')}</button>
        <button className="cs-btn" onClick={onNewTask}>{t('New task')}</button>
        <button className="cs-btn" onClick={onEdit}>{t('Edit')}</button>
        <button className="cs-btn" onClick={onExport}>{t('Export')}</button>
        <button className="cs-btn cs-btn--danger" onClick={onDelete}>{t('Delete')}</button>
      </div>

      <div className="cs-view-body">
        {card.emails?.some((e) => e?.value) && (
          <div className="cs-view-section">
            <div className="cs-email-heading">
              <div className="cs-view-section-title">{t('Email')}</div>
              {safeToCopyAll && (
                <button type="button" className="cs-btn" onClick={() => void copyContactValue(addresses.join(', '))}>
                  {t('Copy all email addresses')}
                </button>
              )}
            </div>
            {card.emails.filter((e) => e?.value).map((e, i) => (
              <Field key={i} label={labelText(t, e.label)}>
                <a href={`mailto:${e.value}`} onClick={(ev) => { ev.preventDefault(); requestNewCompose({ to: e.value }) }}>{e.value}</a>
                <button type="button" className="cs-btn cs-field-copy" aria-label={t('Copy {{value}}', { value: e.value })}
                  onClick={() => void copyContactValue(e.value)}>{t('Copy')}</button>
              </Field>
            ))}
          </div>
        )}

        {card.phones?.some((p) => p.value) && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Phone')}</div>
            {card.phones.filter((p) => p.value).map((p, i) => (
              <Field key={i} label={labelText(t, p.label)}>
                <a href={`tel:${p.value}`}><bdi dir="ltr">{p.value}</bdi></a>
                <button type="button" className="cs-btn cs-field-copy" aria-label={t('Copy {{value}}', { value: p.value })}
                  onClick={() => void copyContactValue(p.value)}>{t('Copy')}</button>
              </Field>
            ))}
          </div>
        )}

        {card.addresses?.some((a) => addressText(a)) && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Address')}</div>
            {card.addresses.filter((a) => addressText(a)).map((a, i) => (
              <Field key={i} label={labelText(t, a.label)}><span className="cs-multiline">{addressText(a)}</span></Field>
            ))}
          </div>
        )}

        {card.websites?.some((w) => w.value) && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Website')}</div>
            {card.websites.filter((w) => w.value).map((w, i) => (
              <Field key={i} label={labelText(t, w.label)}><span className="cs-link-like">{w.value}</span></Field>
            ))}
          </div>
        )}

        {card.im?.some((m) => m.value) && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Instant messaging')}</div>
            {card.im.filter((m) => m.value).map((m, i) => (<Field key={i} label={labelText(t, m.label)}>{m.value}</Field>))}
          </div>
        )}

        {(org.department || org.office || org.profession || org.managerName || org.assistantName) && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Work')}</div>
            {org.department && <Field label={t('Department')}>{org.department}</Field>}
            {org.office && <Field label={t('Office')}>{org.office}</Field>}
            {org.profession && <Field label={t('Profession')}>{org.profession}</Field>}
            {org.managerName && <Field label={t('Manager')}>{org.managerName}</Field>}
            {org.assistantName && <Field label={t('Assistant')}>{org.assistantName}</Field>}
          </div>
        )}

        {(person.birthday || person.spouse) && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Personal')}</div>
            {person.birthday && <Field label={t('Birthday')}>{person.birthday}</Field>}
            {person.spouse && <Field label={t('Spouse / Partner')}>{person.spouse}</Field>}
          </div>
        )}

        {card.categories?.length > 0 && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Lists')}</div>
            <div className="cs-chips">
              {card.categories.map((c, i) => (
                <button key={i} className="cs-chip cs-chip--link" onClick={() => onOpenList(c)}>{c}</button>
              ))}
            </div>
          </div>
        )}

        {person.notes && (
          <div className="cs-view-section">
            <div className="cs-view-section-title">{t('Notes')}</div>
            <div className="cs-notes cs-multiline">{person.notes}</div>
          </div>
        )}
      </div>

      {timelineEmail && (
        <ContactTimeline key={`${accountId}:${timelineEmail.toLowerCase()}`} accountId={accountId}
          email={timelineEmail} t={t} locale={locale} />
      )}
    </div>
  )
}

// ─────────────────────────── Editor ───────────────────────────

function ContactEditor({ t, draft, setDraft, onCancel, onSave, saving, isNew, lists }) {
  const [tab, setTab] = useState('general')
  const [showEmailErrors, setShowEmailErrors] = useState(false)
  const photoInputRef = useRef(null)
  const editorRef = useRef(null)
  const invalidEmails = showEmailErrors ? new Set(invalidContactEmailIndexes(draft)) : null

  // The parent refuses to save and explains why; here we show which rows are
  // wrong (emails live on the General tab) and put the cursor on the first one.
  const save = () => {
    if (invalidContactEmailIndexes(draft).length) {
      setShowEmailErrors(true)
      setTab('general')
      requestAnimationFrame(() => editorRef.current?.querySelector('input[aria-invalid="true"]')?.focus())
    }
    onSave()
  }

  const set = (path, value) => {
    setDraft((prev) => {
      const next = structuredClone(prev)
      let obj = next
      const keys = path.split('.')
      for (let i = 0; i < keys.length - 1; i++) obj = obj[keys[i]]
      obj[keys[keys.length - 1]] = value
      if (path.startsWith('name.') && path !== 'name.nickname') next.displayName = ''
      return next
    })
  }
  const setList = (key, idx, field, value) => {
    setDraft((prev) => { const next = structuredClone(prev); next[key][idx][field] = value; return next })
  }
  const addItem = (key, item) => setDraft((prev) => ({ ...structuredClone(prev), [key]: [...prev[key], item] }))
  const removeItem = (key, idx) => setDraft((prev) => { const next = structuredClone(prev); next[key].splice(idx, 1); return next })

  const toggleListMembership = (name) => setDraft((prev) => {
    const next = structuredClone(prev)
    const has = next.categories.some((c) => c.toLowerCase() === name.toLowerCase())
    next.categories = has ? next.categories.filter((c) => c.toLowerCase() !== name.toLowerCase()) : [...next.categories, name]
    return next
  })
  const addNewListName = (name) => setDraft((prev) => {
    const trimmed = (name || '').trim()
    if (!trimmed) return prev
    const next = structuredClone(prev)
    if (!next.categories.some((c) => c.toLowerCase() === trimmed.toLowerCase())) next.categories = [...next.categories, trimmed]
    return next
  })

  const onPhoto = (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => set('photo', reader.result)
    reader.readAsDataURL(file)
  }

  // Lists the contact belongs to but which aren't in the account's list set yet
  // (e.g. freshly typed) so they still show as checked.
  const knownNames = new Set(lists.map((l) => l.name.toLowerCase()))
  const extraNames = draft.categories.filter((c) => !knownNames.has(c.toLowerCase()))

  return (
    <div className="cs-editor" ref={editorRef}>
      <div className="cs-editor-topbar">
        <div className="cs-editor-title">{isNew ? t('New contact') : t('Edit contact')}</div>
        <div className="cs-editor-actions">
          <button className="cs-btn" onClick={onCancel} disabled={saving}>{t('Cancel')}</button>
          <button className="cs-btn cs-btn--primary" onClick={save} disabled={saving}>{saving ? t('Saving…') : t('Save')}</button>
        </div>
      </div>

      <div className="cs-editor-photo-row">
        <ContactAvatar card={draft} size={64} />
        <div className="cs-editor-photo-actions">
          <input ref={photoInputRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={onPhoto} />
          <button className="cs-btn cs-btn--sm" onClick={() => photoInputRef.current?.click()}>{t('Change photo')}</button>
          {draft.photo && <button className="cs-btn cs-btn--sm" onClick={() => set('photo', '')}>{t('Remove')}</button>}
          <label className="cs-fav-check">
            <input type="checkbox" checked={draft.isFavorite} onChange={(e) => set('isFavorite', e.target.checked)} />
            {t('Favorite')}
          </label>
        </div>
      </div>

      <div className="cs-tabs">
        <button className={`cs-tab ${tab === 'general' ? 'active' : ''}`} onClick={() => setTab('general')}>{t('General')}</button>
        <button className={`cs-tab ${tab === 'details' ? 'active' : ''}`} onClick={() => setTab('details')}>{t('Details')}</button>
      </div>

      <div className="cs-editor-body">
        {tab === 'general' && (
          <>
            <div className="cs-form-section">
              <div className="cs-form-section-title">{t('Name')}</div>
              <div className="cs-name-grid">
                <input className="cs-input" placeholder={t('First')} value={draft.name.first} onChange={(e) => set('name.first', e.target.value)} />
                <input className="cs-input" placeholder={t('Middle')} value={draft.name.middle} onChange={(e) => set('name.middle', e.target.value)} />
                <input className="cs-input" placeholder={t('Last')} value={draft.name.last} onChange={(e) => set('name.last', e.target.value)} />
              </div>
              <div className="cs-form-row2">
                <label className="cs-labeled">
                  <span>{t('Nickname')}</span>
                  <input className="cs-input" value={draft.name.nickname} onChange={(e) => set('name.nickname', e.target.value)} />
                </label>
              </div>
            </div>

            <div className="cs-form-section">
              <div className="cs-form-section-title">{t('Organization')}</div>
              <div className="cs-form-row2">
                <label className="cs-labeled"><span>{t('Company')}</span>
                  <input className="cs-input" value={draft.organization.company} onChange={(e) => set('organization.company', e.target.value)} /></label>
                <label className="cs-labeled"><span>{t('Job title')}</span>
                  <input className="cs-input" value={draft.organization.jobTitle} onChange={(e) => set('organization.jobTitle', e.target.value)} /></label>
              </div>
            </div>

            <MultiField title={t('Email')} keyName="emails" list={draft.emails} labels={EMAIL_LABELS}
              labelText={(l) => labelText(t, l)} placeholder={t('name@example.com')} type="email"
              invalid={invalidEmails} errorText={t('Enter a valid email address, like name@example.com.')}
              addLabel={t('Add email')} onAdd={() => addItem('emails', { label: 'work', value: '' })} onChange={setList} onRemove={removeItem} />

            <MultiField title={t('Phone')} keyName="phones" list={draft.phones} labels={PHONE_LABELS}
              labelText={(l) => labelText(t, l)} placeholder={t('Phone number')} type="tel"
              addLabel={t('Add phone')} onAdd={() => addItem('phones', { label: 'mobile', value: '' })} onChange={setList} onRemove={removeItem} />

            <div className="cs-form-section">
              <div className="cs-form-section-title">{t('Lists')}</div>
              <div className="cs-list-picker">
                {lists.map((l) => {
                  const checked = draft.categories.some((c) => c.toLowerCase() === l.name.toLowerCase())
                  return (
                    <label key={l.list_id} className={`cs-list-chip ${checked ? 'on' : ''}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleListMembership(l.name)} />
                      {l.name}
                    </label>
                  )
                })}
                {extraNames.map((name) => (
                  <label key={name} className="cs-list-chip on">
                    <input type="checkbox" checked onChange={() => toggleListMembership(name)} />
                    {name}
                  </label>
                ))}
              </div>
              <NewListInline placeholder={t('Add to a new list…')} onAdd={addNewListName} addLabel={t('Add')} />
            </div>
          </>
        )}

        {tab === 'details' && (
          <>
            <AddressList t={t} list={draft.addresses} labels={ADDRESS_LABELS} labelText={(l) => labelText(t, l)}
              onAdd={() => addItem('addresses', { label: 'work', poBox: '', street: '', city: '', state: '', postalCode: '', country: '' })}
              onRemove={(idx) => removeItem('addresses', idx)} onChange={(idx, field, value) => setList('addresses', idx, field, value)} />

            <MultiField title={t('Website')} keyName="websites" list={draft.websites} labels={WEBSITE_LABELS}
              labelText={(l) => labelText(t, l)} placeholder={t('https://example.com')} type="url"
              addLabel={t('Add website')} onAdd={() => addItem('websites', { label: 'work', value: '' })} onChange={setList} onRemove={removeItem} />

            <MultiField title={t('Instant messaging')} keyName="im" list={draft.im} labels={['im', 'work', 'home', 'other']}
              labelText={(l) => labelText(t, l)} placeholder={t('IM address')} type="text"
              addLabel={t('Add IM')} onAdd={() => addItem('im', { label: 'im', value: '' })} onChange={setList} onRemove={removeItem} />

            <div className="cs-form-section">
              <div className="cs-form-section-title">{t('Work details')}</div>
              <div className="cs-form-row2">
                <label className="cs-labeled"><span>{t('Department')}</span>
                  <input className="cs-input" value={draft.organization.department} onChange={(e) => set('organization.department', e.target.value)} /></label>
                <label className="cs-labeled"><span>{t('Office')}</span>
                  <input className="cs-input" value={draft.organization.office} onChange={(e) => set('organization.office', e.target.value)} /></label>
                <label className="cs-labeled"><span>{t('Profession')}</span>
                  <input className="cs-input" value={draft.organization.profession} onChange={(e) => set('organization.profession', e.target.value)} /></label>
                <label className="cs-labeled"><span>{t('Manager')}</span>
                  <input className="cs-input" value={draft.organization.managerName} onChange={(e) => set('organization.managerName', e.target.value)} /></label>
                <label className="cs-labeled"><span>{t('Assistant')}</span>
                  <input className="cs-input" value={draft.organization.assistantName} onChange={(e) => set('organization.assistantName', e.target.value)} /></label>
              </div>
            </div>

            <div className="cs-form-section">
              <div className="cs-form-section-title">{t('Personal')}</div>
              <div className="cs-form-row2">
                <label className="cs-labeled"><span>{t('Birthday')}</span>
                  <input className="cs-input" type="date" value={draft.personal.birthday} onChange={(e) => set('personal.birthday', e.target.value)} /></label>
                <label className="cs-labeled"><span>{t('Spouse / Partner')}</span>
                  <input className="cs-input" value={draft.personal.spouse} onChange={(e) => set('personal.spouse', e.target.value)} /></label>
              </div>
            </div>

            <div className="cs-form-section">
              <div className="cs-form-section-title">{t('Notes')}</div>
              <textarea className="cs-textarea" rows={5} value={draft.personal.notes} onChange={(e) => set('personal.notes', e.target.value)} />
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function NewListInline({ placeholder, onAdd, addLabel }) {
  const [value, setValue] = useState('')
  const submit = () => { onAdd(value); setValue('') }
  return (
    <div className="cs-newlist-row">
      <input className="cs-input" placeholder={placeholder} value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit() } }} />
      <button className="cs-add-btn" onClick={submit} disabled={!value.trim()}>{addLabel}</button>
    </div>
  )
}

function MultiField({ title, keyName, list, labels, labelText, placeholder, type, addLabel, onAdd, onChange, onRemove, invalid = null, errorText = '' }) {
  const { t } = useTranslation()
  const errorIdBase = useId()
  return (
    <div className="cs-form-section">
      <div className="cs-form-section-title">{title}</div>
      {list.map((item, idx) => {
        const isInvalid = Boolean(invalid?.has(idx))
        const errorId = `${errorIdBase}-${idx}`
        return (
          <React.Fragment key={idx}>
            <div className="cs-multi-row">
              <select className="cs-select" value={item.label} onChange={(e) => onChange(keyName, idx, 'label', e.target.value)}>
                {labels.map((l) => <option key={l} value={l}>{labelText(l)}</option>)}
              </select>
              <input className="cs-input" type={type} placeholder={placeholder} value={item.value}
                aria-label={title}
                aria-invalid={isInvalid || undefined} aria-describedby={isInvalid ? errorId : undefined}
                onChange={(e) => onChange(keyName, idx, 'value', e.target.value)} />
              <button className="cs-icon-btn" title={t('Remove')} onClick={() => onRemove(keyName, idx)}>✕</button>
            </div>
            {isInvalid && <div id={errorId} className="cs-field-error">{errorText}</div>}
          </React.Fragment>
        )
      })}
      <button className="cs-add-btn" onClick={onAdd}>＋ {addLabel}</button>
    </div>
  )
}

function AddressList({ t, list, labels, labelText, onAdd, onRemove, onChange }) {
  return (
    <div className="cs-form-section">
      <div className="cs-form-section-title">{t('Address')}</div>
      {list.map((a, idx) => (
        <div key={idx} className="cs-address-block">
          <div className="cs-address-head">
            <select className="cs-select" value={a.label} onChange={(e) => onChange(idx, 'label', e.target.value)}>
              {labels.map((l) => <option key={l} value={l}>{labelText(l)}</option>)}
            </select>
            <button className="cs-icon-btn" title={t('Remove')} onClick={() => onRemove(idx)}>✕</button>
          </div>
          <input className="cs-input" placeholder={t('Street address')} value={a.street} onChange={(e) => onChange(idx, 'street', e.target.value)} />
          <div className="cs-address-grid">
            <input className="cs-input" placeholder={t('City')} value={a.city} onChange={(e) => onChange(idx, 'city', e.target.value)} />
            <input className="cs-input" placeholder={t('State / Province')} value={a.state} onChange={(e) => onChange(idx, 'state', e.target.value)} />
            <input className="cs-input" placeholder={t('ZIP / Postal code')} value={a.postalCode} onChange={(e) => onChange(idx, 'postalCode', e.target.value)} />
            <input className="cs-input" placeholder={t('Country / Region')} value={a.country} onChange={(e) => onChange(idx, 'country', e.target.value)} />
          </div>
        </div>
      ))}
      <button className="cs-add-btn" onClick={onAdd}>＋ {t('Add address')}</button>
    </div>
  )
}
