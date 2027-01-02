import { loadGoogleSyncAccess } from './accountProvider.js'
import { useNestedFocusTrap } from '../pages/settings/settingsShared.jsx'
import { useToasts } from '../utils/useToasts.js'
import { confirmDialog } from '../utils/dialog.js'
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import CalendarSharing from './CalendarSharing.jsx'
import MeetingNotesPanel from './MeetingNotesPanel.jsx'
import { createTask } from '../utils/todoApi.js'
import { copyTextToClipboard } from '../utils/externalLinks.js'
import { requestNewCompose } from '../utils/mailtoInbox.js'
import { requestNewTask, subscribeNewEvent } from '../utils/crossLinks.js'
import { useOfflineSync } from '../context/OfflineSyncContext.jsx'
import { notifyReminder } from '../utils/notifications.js'
import { getNotificationSettings, isWithinQuietHours } from '../utils/notificationSettings.js'
import {
  caldavGetConfig, caldavSetConfig, caldavStatus, caldavSyncCalendar,
  changeEventOccurrence, createCalendar, createEvent, deleteCalendar, deleteEvent, emptyEvent, exportIcs,
  fetchCalendars, fetchEvents, formatIsoLocalDate, formatIsoLocalDateTime, getEvent,
  getCalendarBackend, googleCalendarAccess, googleReconnect, googleSyncCalendar, setCalendarBackend,
  importIcs, naiveMsLocal, normalizeEvent, parseIsoLocal, updateCalendar, updateEvent,
} from '../utils/calendarApi.js'
import { instantForWallTime, projectCalendarInstance, supportedTimeZone, timeZoneObservances, wallTimeAt } from '../utils/calendarTimeZone.js'
import { formatNaturalDatePreview, parseNaturalDate, toIsoLocal } from '../utils/naturalDateParser.js'
import { compactWeekdayLabels } from '../utils/weekdayLabels.js'
import './CalendarSection.css'

const LOCAL_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const CALENDAR_ZONES = [...new Set([LOCAL_ZONE, 'UTC', ...(Intl.supportedValuesOf?.('timeZone') || [])])]


const HOUR_PX = 46
const CALENDAR_COLORS = [
  '#246bce', '#2e7d32', '#c2185b', '#6a1b9a', '#00838f',
  '#d84315', '#455a64', '#b8860b', '#7cb342', '#e53935',
]
const REMINDER_OPTIONS = [0, 5, 10, 15, 30, 60, 120, 1440]
const icon = (name) => <img src={`/img/icons/${name}.svg`} className="svg-icon-inline" alt="" />

// ── date helpers ──
const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }
function addMonths(date, amount) {
  const next = new Date(date.getFullYear(), date.getMonth() + amount, 1)
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()
  next.setDate(Math.min(date.getDate(), lastDay))
  return next
}
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
const isToday = (d) => sameDay(d, new Date())
function startOfWeek(d, weekStart) {
  const x = startOfDay(d)
  const diff = (x.getDay() - weekStart + 7) % 7
  return addDays(x, -diff)
}
function clampColor(c, fallback = '#246bce') {
  return typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c.trim()) ? c.trim() : fallback
}

function downloadText(filename, text, mime = 'text/calendar;charset=utf-8') {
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

function withTimeZoneObservances(card) {
  const zones = [...new Set([card.timeZone, card.endTimeZone].filter(Boolean))]
  const year = Number(card.start.slice(0, 4))
  const zoneObservances = card.allDay ? {} : Object.fromEntries(zones
    .map((zone) => [zone, timeZoneObservances(zone, year)])
    .filter(([, entries]) => entries.length))
  return { ...card, zoneObservances }
}

function readStorage(key) {
  try { return globalThis.localStorage?.getItem(key) ?? null } catch { return null }
}
function writeStorage(key, value) {
  try { globalThis.localStorage?.setItem(key, value) } catch { /* ignore storage errors */ }
}

export default function CalendarSection({ accountId, toolbarStyle = 'icon_text_small', searchQuery }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language || 'en'
  const { networkOnline } = useOfflineSync()

  const [calendars, setCalendars] = useState([])
  const [events, setEvents] = useState([])
  const [loading, setLoading] = useState(false)
  const [view, setView] = useState(() => readStorage('calendar_view') || 'month')
  const [nowRequest, setNowRequest] = useState(0)
  const dayTabRef = useRef(null)
  const [weekStart, setWeekStart] = useState(() => readStorage('calendar_week_start') === '0' ? 0 : 1)
  const [cursor, setCursor] = useState(() => startOfDay(new Date()))
  // Search is driven entirely by the app navbar (searchQuery prop).
  const search = searchQuery || ''
  const [selected, setSelected] = useState(null) // event instance being viewed
  const [calendarToShare, setCalendarToShare] = useState(null)
  const [draft, setDraft] = useState(null) // event card being edited
  const [draftMode, setDraftMode] = useState('create') // 'create' | 'edit'
  const [saving, setSaving] = useState(false)
  const { toasts, pushToast, dismissToast } = useToasts(3200)
  const [creatingCal, setCreatingCal] = useState(false)
  const [renamingCal, setRenamingCal] = useState(null)
  const [quick, setQuick] = useState({ text: '', parsed: null })
  const quickPreviewId = useId()
  // Calendar sync backend: '', 'google', 'caldav' or 'local' (single-choice).
  const [backend, setBackend] = useState('')
  const [googleGmail, setGoogleGmail] = useState(false) // account is a Google account
  const [googleGranted, setGoogleGranted] = useState(false) // token actually grants Calendar
  const [caldavAvailable, setCaldavAvailable] = useState(false)
  const [caldavOpen, setCaldavOpen] = useState(false)
  const [cloudOpen, setCloudOpen] = useState(false) // cloud-choice modal (onboarding + settings)
  const [reconnecting, setReconnecting] = useState(false)
  const onboardDecidedRef = useRef(false)
  const fileInputRef = useRef(null)
  const firedReminders = useRef(new Set())
  const reminderTimers = useRef([])
  const syncBusy = useRef(false)
  const syncTimerRef = useRef(null)
  const syncSoonRef = useRef(() => {})
  const accountIdRef = useRef(accountId)
  const calendarsReqIdRef = useRef(0)
  const eventsReqIdRef = useRef(0)

  useEffect(() => {
    accountIdRef.current = accountId
    calendarsReqIdRef.current += 1
    eventsReqIdRef.current += 1
    firedReminders.current.clear()
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    setCalendars([])
    setEvents([])
    setSelected(null)
    setDraft(null)
    setCalendarToShare(null)
    setCreatingCal(false)
    setRenamingCal(null)
    setQuick({ text: '', parsed: null })
    setCloudOpen(false)
    setCaldavOpen(false)
  }, [accountId])

  useEffect(() => { writeStorage('calendar_view', view) }, [view])

  const visibleCalIds = useMemo(
    () => calendars.filter((c) => c.isVisible).map((c) => c.calendarId),
    [calendars],
  )
  const calColorMap = useMemo(() => {
    const m = new Map()
    calendars.forEach((c) => m.set(c.calendarId, c.color))
    return m
  }, [calendars])

  // The date range the current view needs to cover.
  const range = useMemo(() => {
    if (view === 'month') {
      const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1)
      const gridStart = startOfWeek(first, weekStart)
      return { start: gridStart, end: addDays(gridStart, 42) }
    }
    if (view === 'week') {
      const s = startOfWeek(cursor, weekStart)
      return { start: s, end: addDays(s, 7) }
    }
    if (view === 'day') {
      const s = startOfDay(cursor)
      return { start: s, end: addDays(s, 1) }
    }
    // agenda: 45 days from cursor
    const s = startOfDay(cursor)
    return { start: s, end: addDays(s, 45) }
  }, [view, cursor, weekStart])

  const reloadCalendars = useCallback(async () => {
    if (!accountId) return
    const reqId = ++calendarsReqIdRef.current
    try {
      const data = await fetchCalendars(accountId)
      if (reqId !== calendarsReqIdRef.current || accountIdRef.current !== accountId) return
      setCalendars(data.calendars || [])
    } catch {
      // non-fatal
    }
  }, [accountId])

  // `silent` skips the loading spinner — used by the background auto-refresh.
  const reloadEvents = useCallback(async ({ silent = false } = {}) => {
    if (!accountId) return
    const reqId = ++eventsReqIdRef.current
    if (calendars.length > 0 && visibleCalIds.length === 0) {
      setEvents([])
      if (!silent) setLoading(false)
      return
    }
    if (!silent) setLoading(true)
    try {
      const from = naiveMsLocal(range.start)
      const to = naiveMsLocal(range.end)
      const zonePadding = 3 * 86_400_000
      const rows = await fetchEvents(accountId, {
        from: from - zonePadding,
        to: to + zonePadding,
        search,
        calendars: visibleCalIds,
      })
      if (reqId !== eventsReqIdRef.current || accountIdRef.current !== accountId) return
      setEvents((rows || []).map((r) => projectCalendarInstance({ ...r, card: normalizeEvent(r.card) }, LOCAL_ZONE))
        .filter((event) => event.startMs < to && event.endMs > from)
        .sort((left, right) => left.startMs - right.startMs))
    } catch (e) {
      if (reqId !== eventsReqIdRef.current || accountIdRef.current !== accountId) return
      if (!silent) pushToast(e.message || t('Could not load events.'), 'error')
    } finally {
      if (!silent && reqId === eventsReqIdRef.current) setLoading(false)
    }
  }, [accountId, calendars.length, range, search, visibleCalIds, pushToast, t])

  useEffect(() => { reloadCalendars() }, [reloadCalendars])
  useEffect(() => {
    const id = setTimeout(() => reloadEvents(), search ? 220 : 0)
    return () => clearTimeout(id)
  }, [reloadEvents, search])

  // Load the sync backend choice + backend availability for this account, then
  // decide on first open: adopt an already-working backend silently, or prompt
  // the user to choose (cloud via Google / cloud via CalDAV / local only). The
  // choice persists on the account and is changeable later from the toolbar.
  useEffect(() => {
    if (!accountId) {
      setBackend(''); setGoogleGmail(false); setGoogleGranted(false); setCaldavAvailable(false)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    onboardDecidedRef.current = false
    ;(async () => {
      const [pref, access, caldav] = await Promise.all([
        getCalendarBackend(accountId).catch(() => null),
        loadGoogleSyncAccess(accountId, googleCalendarAccess, { signal, cache: 'no-store' }).catch(() => null),
        caldavStatus(accountId).catch(() => ({ available: false })),
      ])
      if (signal.aborted) return
      const chosen = pref?.backend === 'google' && access?.gmail === false ? '' : (pref?.backend || '')
      setGoogleGmail(!!access?.gmail)
      setGoogleGranted(Boolean(access?.gmail && access.granted))
      setCaldavAvailable(!!caldav.available)
      setBackend(chosen)

      if (chosen || !pref || !access) return // already decided — respect it
      // Unset: adopt whatever already works, else ask the user.
      if (access.gmail && access.granted) {
        setCalendarBackend(accountId, 'google').catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err)); setBackend('google')
      } else if (caldav.available) {
        setCalendarBackend(accountId, 'caldav').catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err)); setBackend('caldav')
      } else if (!onboardDecidedRef.current) {
        onboardDecidedRef.current = true
        setCloudOpen(true)
      }
    })()
    return () => controller.abort()
  }, [accountId])

  const refreshAll = useCallback(async (opts) => {
    await Promise.all([reloadEvents(opts), reloadCalendars()])
  }, [reloadEvents, reloadCalendars])

  // Keep events fresh with no manual "refresh": re-fetch quietly every 5s.
  const refreshAllRef = useRef(refreshAll)
  useEffect(() => { refreshAllRef.current = refreshAll }, [refreshAll])
  useEffect(() => {
    if (!accountId) return undefined
    const id = setInterval(() => { if (!document.hidden) refreshAllRef.current({ silent: true }) }, 30000)
    return () => clearInterval(id)
  }, [accountId])

  // ── Reminder scheduling: fire a notification/toast as reminders come due. ──
  useEffect(() => {
    reminderTimers.current.forEach((tm) => clearTimeout(tm))
    reminderTimers.current = []
    const now = Date.now()
    const HORIZON = 12 * 60 * 60 * 1000
    for (const ev of events) {
      const startDate = parseIsoLocal(ev.card.start)
      if (!startDate) continue
      const startMs = ev.realStart ?? startDate.getTime()
      for (const mins of ev.card.reminders || []) {
        const fireAt = startMs - mins * 60000
        const key = `${ev.instanceKey}:${mins}`
        if (fireAt <= now || fireAt - now > HORIZON || firedReminders.current.has(key)) continue
        const tm = setTimeout(() => {
          firedReminders.current.add(key)
          const when = startDate.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
          const label = ev.card.title || t('(untitled event)')
          // In-app toast always shows (mirrors mail: the in-app surface updates
          // even during Do-Not-Disturb).
          pushToast(`⏰ ${label} — ${when}`, 'info')
          // OS notification respects the shared notification settings (master
          // switch, quiet hours, sound). Clicking it opens the Calendar.
          const prefs = getNotificationSettings(accountId)
          if (prefs.enabled && !isWithinQuietHours(prefs)) {
            notifyReminder({
              kind: 'calendar',
              id: ev.instanceKey,
              title: label,
              body: t('Starts at {{time}}', { time: when }),
              sound: prefs.soundMode === 'default',
            })
          }
        }, fireAt - now)
        reminderTimers.current.push(tm)
      }
    }
    return () => { reminderTimers.current.forEach((tm) => clearTimeout(tm)) }
  }, [events, locale, t, pushToast, accountId])

  // ── Navigation ──
  const goToday = useCallback(() => setCursor(startOfDay(new Date())), [])
  const movePeriod = useCallback((direction) => {
    const days = { week: 7, day: 1, agenda: 45 }
    setCursor((date) => view === 'month' ? addMonths(date, direction) : addDays(date, direction * (days[view] || 45)))
  }, [view])

  const rangeTitle = useMemo(() => {
    if (view === 'month') return cursor.toLocaleDateString(locale, { month: 'long', year: 'numeric' })
    if (view === 'day') return cursor.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    if (view === 'week') {
      const s = startOfWeek(cursor, weekStart); const e = addDays(s, 6)
      const sameMonth = s.getMonth() === e.getMonth()
      const left = s.toLocaleDateString(locale, { day: 'numeric', month: 'short' })
      const right = e.toLocaleDateString(locale, sameMonth ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short', year: 'numeric' })
      return `${left} – ${right}`
    }
    const s = startOfDay(cursor); const e = addDays(s, 44)
    return `${s.toLocaleDateString(locale, { day: 'numeric', month: 'short' })} – ${e.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}`
  }, [view, cursor, locale, weekStart])

  // ── Editor lifecycle ──
  const defaultCalendarId = useMemo(() => {
    const def = calendars.find((c) => c.isDefault) || calendars[0]
    return def ? def.calendarId : null
  }, [calendars])

  const startCreate = useCallback((prefill) => {
    const card = emptyEvent()
    card.calendarId = defaultCalendarId
    if (prefill) Object.assign(card, prefill)
    if (!card.allDay && !card.timeZone) card.timeZone = LOCAL_ZONE
    if (!card.start) {
      const base = new Date()
      base.setMinutes(0, 0, 0)
      base.setHours(base.getHours() + 1)
      card.start = formatIsoLocalDateTime(base)
      card.end = formatIsoLocalDateTime(new Date(base.getTime() + 3600000))
    }
    setSelected(null)
    setDraft(normalizeEvent(card))
    setDraftMode('create')
  }, [defaultCalendarId])

  const startCreateAt = useCallback((date, { allDay = false } = {}) => {
    const card = emptyEvent()
    card.calendarId = defaultCalendarId
    card.allDay = allDay
    card.timeZone = allDay ? '' : LOCAL_ZONE
    if (allDay) {
      card.start = formatIsoLocalDate(date)
      card.end = formatIsoLocalDate(date)
    } else {
      const s = new Date(date)
      if (s.getHours() === 0 && s.getMinutes() === 0) s.setHours(9)
      card.start = formatIsoLocalDateTime(s)
      card.end = formatIsoLocalDateTime(new Date(s.getTime() + 3600000))
    }
    setSelected(null)
    setDraft(normalizeEvent(card))
    setDraftMode('create')
  }, [defaultCalendarId])

  const openEvent = useCallback((inst) => {
    setSelected(inst)
    setDraft(null)
  }, [])

  // ── Quick add: "Meeting with Maya Fri 14:00 1h" / "Maya ile toplantı Cum 14:00 1 sa".
  // The result opens in the normal editor, so the user confirms the resolved
  // date, time and calendar before anything is saved or synced.
  const updateQuick = useCallback((text) => {
    setQuick({ text, parsed: text.trim() ? parseNaturalDate(text, { now: new Date(), locale, weekStart }) : null })
  }, [locale, weekStart])

  const submitQuickAdd = useCallback(() => {
    const text = quick.text.trim()
    if (!text) return
    const parsed = parseNaturalDate(text, { now: new Date(), locale, weekStart })
    setQuick({ text: '', parsed: null })
    if (!parsed.startDate) {
      startCreate({ title: text })
      return
    }
    setCursor(startOfDay(parsed.startDate))
    startCreate({
      title: parsed.title,
      allDay: !parsed.hasTime,
      start: toIsoLocal(parsed.startDate, parsed.hasTime),
      end: toIsoLocal(parsed.endDate, parsed.hasTime),
      timeZone: parsed.hasTime ? LOCAL_ZONE : '',
    })
  }, [quick.text, locale, weekStart, startCreate])

  // Other workspaces (Contacts, Mail, Todo) can ask us to open a pre-filled new
  // event via crossLinks.requestNewEvent.
  useEffect(() => subscribeNewEvent((prefill) => startCreate(prefill)), [startCreate])

  // Turn an event into a follow-up task in the Todo workspace.
  const makeTaskFromEvent = useCallback((inst) => {
    const startDate = parseIsoLocal(inst.card.start)
    requestNewTask({
      title: inst.card.title || t('Untitled event'),
      notes: inst.card.location ? `${t('Location')}: ${inst.card.location}` : '',
      due: startDate ? formatIsoLocalDate(startDate) : '',
    })
  }, [t])

  const startEdit = useCallback(async (inst, occurrenceOnly = false) => {
    // Recurring instances only carry the occurrence's times; load the master so
    // edits apply to the real series start.
    let card = normalizeEvent(inst.originalCard || inst.card)
    if (inst.isRecurring && !occurrenceOnly) {
      try {
        const master = await getEvent(accountId, inst.id)
        card = normalizeEvent(master.card)
      } catch (error) {
        pushToast(error.message || t('Could not load the event series.'), 'error')
        return
      }
    }
    setDraft(card)
    setDraftMode(occurrenceOnly ? 'occurrence' : 'edit')
    setSelected(inst)
  }, [accountId, pushToast, t])

  const cancelEdit = useCallback(() => setDraft(null), [])

  const handleSave = useCallback(async () => {
    if (!draft) return
    if (!draft.start) { pushToast(t('Please pick a start date.'), 'error'); return }
    if (!draft.allDay && draft.timeZone && !supportedTimeZone(draft.timeZone)) {
      pushToast(t('Choose a valid time zone.'), 'error')
      return
    }
    if (draft.end) {
      if (draft.allDay) {
        const startsAt = parseIsoLocal(draft.start)
        const endsAt = parseIsoLocal(draft.end)
        if (!startsAt || !endsAt || endsAt < startsAt) {
          pushToast(t('The event must end after it starts.'), 'error')
          return
        }
      } else if (draft.timeZone) {
        const startsAt = instantForWallTime(draft.start, draft.timeZone)
        const endsAt = instantForWallTime(draft.end, draft.endTimeZone || draft.timeZone)
        if (startsAt === null || endsAt === null || endsAt <= startsAt) {
          pushToast(t('The event must end after it starts.'), 'error')
          return
        }
      } else {
        const startsAt = parseIsoLocal(draft.start)
        const endsAt = parseIsoLocal(draft.end)
        if (!startsAt || !endsAt || endsAt <= startsAt) {
          pushToast(t('The event must end after it starts.'), 'error')
          return
        }
      }
    }
    setSaving(true)
    try {
      const card = withTimeZoneObservances(draft)
      let rec
      if (draftMode === 'create') {
        rec = await createEvent(accountId, card)
        pushToast(t('Event added'))
      } else if (draftMode === 'occurrence') {
        await changeEventOccurrence(accountId, selected.id, Number(selected.instanceKey.split('@').at(-1)), card)
        pushToast(t('Event saved'))
      } else {
        rec = await updateEvent(accountId, selected.id, card)
        pushToast(t('Event saved'))
      }
      await refreshAll()
      syncSoonRef.current()
      setDraft(null)
      setSelected(null)
      void rec
    } catch (e) {
      pushToast(e.message || t('Save failed'), 'error')
    } finally {
      setSaving(false)
    }
  }, [accountId, draft, draftMode, selected, refreshAll, pushToast, t])

  const moveEventToDate = useCallback(async (event, target, exactTime = false) => {
    const start = eventStart(event)
    if (exactTime ? +start === +target : sameDay(start, target)) return
    const dayNumber = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
    const shift = dayNumber(target) - dayNumber(start)
    const format = event.card.allDay ? formatIsoLocalDate : formatIsoLocalDateTime
    const end = eventEnd(event)
    const nextStart = exactTime ? target : addDays(start, shift)
    const duration = event.realEnd != null ? event.realEnd - event.realStart : +end - +start
    const nextEnd = exactTime ? new Date(+target + duration) : addDays(end, shift)
    const eventCard = event.originalCard || event.card
    const targetCard = withTimeZoneObservances({
      ...eventCard,
      start: event.originalCard ? wallTimeAt(nextStart, eventCard.timeZone) : format(nextStart),
      end: event.originalCard ? wallTimeAt(nextEnd, eventCard.endTimeZone || eventCard.timeZone) : format(nextEnd),
    })
    try {
      if (event.isRecurring) {
        const original = Number(event.instanceKey.split('@').at(-1))
        await changeEventOccurrence(accountId, event.id, original, targetCard)
      } else {
        await updateEvent(accountId, event.id, targetCard)
      }
      syncSoonRef.current()
      setSelected(null)
      await refreshAll()
      pushToast(t('Event saved'))
    } catch (error) {
      pushToast(error.message || t('Could not move event.'), 'error')
    }
  }, [accountId, refreshAll, pushToast, t])

  const handleDelete = useCallback(async (inst, occurrenceOnly = false) => {
    const target = inst || selected
    if (!target) return
    const msg = occurrenceOnly ? t('Delete only this occurrence?') : target.isRecurring
      ? t('Delete the whole repeating series “{{title}}”?', { title: target.card.title || t('(untitled event)') })
      : t('Delete this event?')
    if (!await confirmDialog(msg)) return
    try {
      if (occurrenceOnly) {
        await changeEventOccurrence(accountId, target.id, Number(target.instanceKey.split('@').at(-1)))
      } else {
        await deleteEvent(accountId, target.id)
      }
      syncSoonRef.current()
      setSelected(null)
      setDraft(null)
      await refreshAll()
      pushToast(t('Event deleted'))
    } catch (e) {
      pushToast(e.message || t('Could not delete the event.'), 'error')
    }
  }, [accountId, selected, refreshAll, pushToast, t])

  const emailAttendees = useCallback((inst) => {
    const emails = (inst.card.attendees || []).map((a) => a.email).filter(Boolean)
    if (!emails.length) { pushToast(t('This event has no attendees with an email.'), 'error'); return }
    requestNewCompose({ to: emails.join(', '), subject: inst.card.title || '' })
  }, [pushToast, t])

  // ── Import / export ──
  const handleImportFile = useCallback(async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      if (!/BEGIN:VCALENDAR|BEGIN:VEVENT/i.test(text)) {
        pushToast(t('This file is not a calendar. Choose an .ics file exported from another calendar app.'), 'error')
        return
      }
      const result = await importIcs(accountId, text, { calendarId: defaultCalendarId })
      await refreshAll()
      syncSoonRef.current()
      const parts = []
      if (result.imported) parts.push(t('{{n}} imported', { n: result.imported }))
      if (result.skipped) parts.push(t('{{n}} skipped', { n: result.skipped }))
      pushToast(parts.join(' · ') || t('Import complete'))
    } catch (e) {
      pushToast(e.message || t('Import failed'), 'error')
    }
  }, [accountId, defaultCalendarId, refreshAll, pushToast, t])

  const handleExport = useCallback(async () => {
    try {
      downloadText('guvercin-calendar.ics', await exportIcs(accountId, {}))
    } catch (e) {
      pushToast(e.message || t('Export failed'), 'error')
    }
  }, [accountId, pushToast, t])

  const shareCalendar = useCallback(async (calendar) => {
    try {
      const ics = await exportIcs(accountId, { calendars: [calendar.calendarId] })
      const bytes = new TextEncoder().encode(ics)
      if (bytes.length > 20 * 1024 * 1024) throw new Error(t('The calendar is too large to attach.'))
      const chunks = []
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)))
      }
      requestNewCompose({
        subject: t('Calendar: {{name}}', { name: calendar.name }),
        attachments: [{
          id: crypto.randomUUID(), name: 'calendar.ics', mimeType: 'text/calendar',
          size: bytes.length, base64: btoa(chunks.join('')), disposition: 'attachment',
        }],
      })
    } catch (error) {
      pushToast(error.message || t('Could not share the calendar.'), 'error')
    }
  }, [accountId, pushToast, t])

  // Two-way sync. Reassigned every render so the auto-sync timer always calls the
  // latest closure; a ref guard prevents overlapping runs. Only the single chosen
  // backend syncs; 'local' (or an unmade choice) syncs nothing. Runs quietly in
  // the background — no button, no toast.
  const syncEnabled = (backend === 'google' && googleGranted) || (backend === 'caldav' && caldavAvailable)
  const runSyncRef = useRef(async () => {})
  runSyncRef.current = async () => {
    // Cloud sync only runs while online — no point hammering Google/CalDAV with
    // failing requests offline. The local view keeps refreshing regardless (the
    // backend is a local process). Reconnecting triggers an immediate sync below.
    if (!syncEnabled || !networkOnline || syncBusy.current) return
    syncBusy.current = true
    try {
      if (backend === 'google' && googleGranted) await googleSyncCalendar(accountId)
      else if (backend === 'caldav' && caldavAvailable) await caldavSyncCalendar(accountId)
      await refreshAll({ silent: true })
    } catch { /* transient network / auth issues are non-fatal */ } finally {
      syncBusy.current = false
    }
  }

  // ── Cloud-choice handlers (shared by onboarding + settings) ──
  const chooseGoogle = useCallback(async () => {
    if (reconnecting) return
    setReconnecting(true)
    try {
      await googleReconnect(accountId, (p) => {
        if (p === 'pending') pushToast(t('Complete sign-in in your browser, then return here…'), 'info')
      })
      await setCalendarBackend(accountId, 'google').catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err))
      if (accountIdRef.current !== accountId) return
      setBackend('google'); setGoogleGranted(true); setGoogleGmail(true)
      setCloudOpen(false)
      pushToast(t('Connected to Google Calendar.'), 'info')
      setTimeout(() => runSyncRef.current(), 100)
    } catch (e) {
      if (accountIdRef.current === accountId) {
        pushToast(e.message || t('Google sign-in failed. Please try again.'), 'error')
      }
    } finally {
      setReconnecting(false)
    }
  }, [accountId, reconnecting, pushToast, t])

  const chooseCaldav = useCallback(() => { setCloudOpen(false); setCaldavOpen(true) }, [])

  const chooseLocal = useCallback(async () => {
    await setCalendarBackend(accountId, 'local').catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err))
    if (accountIdRef.current !== accountId) return
    setBackend('local'); setCloudOpen(false)
    pushToast(t('Calendar will stay on this device only.'), 'info')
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

  // ── Calendar management ──
  const submitCreateCal = useCallback(async (name) => {
    const trimmed = (name || '').trim()
    setCreatingCal(false)
    if (!trimmed) return
    const used = new Set(calendars.map((c) => c.color))
    const color = CALENDAR_COLORS.find((c) => !used.has(c)) || CALENDAR_COLORS[calendars.length % CALENDAR_COLORS.length]
    try {
      await createCalendar(accountId, { name: trimmed, color })
      await reloadCalendars()
      syncSoonRef.current()
    } catch (e) {
      pushToast(e.message || t('Could not create the calendar.'), 'error')
    }
  }, [accountId, calendars, reloadCalendars, pushToast, t])

  const submitRenameCal = useCallback(async (calendarId, name) => {
    const trimmed = (name || '').trim()
    setRenamingCal(null)
    if (!trimmed) return
    try {
      await updateCalendar(accountId, calendarId, { name: trimmed })
      await reloadCalendars()
      syncSoonRef.current()
    } catch (e) {
      pushToast(e.message || t('Could not rename the calendar.'), 'error')
    }
  }, [accountId, reloadCalendars, pushToast, t])

  const toggleCalVisible = useCallback(async (cal) => {
    setCalendars((prev) => prev.map((c) => (c.calendarId === cal.calendarId ? { ...c, isVisible: !c.isVisible } : c)))
    try {
      await updateCalendar(accountId, cal.calendarId, { isVisible: !cal.isVisible })
    } catch (e) {
      pushToast(e.message || t('Could not save the change.'), 'error')
      reloadCalendars()
    }
  }, [accountId, pushToast, reloadCalendars, t])

  const recolorCal = useCallback(async (cal, color) => {
    setCalendars((prev) => prev.map((c) => (c.calendarId === cal.calendarId ? { ...c, color } : c)))
    try {
      await updateCalendar(accountId, cal.calendarId, { color })
      await refreshAll()
    } catch (e) {
      pushToast(e.message || t('Could not save the change.'), 'error')
      reloadCalendars()
    }
  }, [accountId, refreshAll, reloadCalendars, pushToast, t])

  const handleDeleteCal = useCallback(async (cal) => {
    if (!await confirmDialog(t('Delete the calendar “{{name}}” and all its events?', { name: cal.name }))) return
    try {
      await deleteCalendar(accountId, cal.calendarId)
      await refreshAll()
      syncSoonRef.current()
      pushToast(t('Calendar deleted'))
    } catch (e) {
      pushToast(e.message || t('Could not delete the calendar.'), 'error')
    }
  }, [accountId, refreshAll, pushToast, t])

  useEffect(() => {
    if (!accountId) return
    const onKey = (event) => {
      if (event.defaultPrevented || event.repeat || event.isComposing ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]')) return
      if (event.target instanceof HTMLElement &&
          (event.target.isContentEditable || event.target.closest(
            'input, textarea, select, [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="tablist"], [role="slider"]',
          ))) return

      switch (event.key) {
        case 'ArrowLeft': movePeriod(-1); break
        case 'ArrowRight': movePeriod(1); break
        case 't': goToday(); break
        default: return
      }
      event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [accountId, goToday, movePeriod])

  if (!accountId) {
    return <div className="cal-root cal-empty-account"><p>{t('Select an account to use the calendar.')}</p></div>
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

  const quickPreview = quick.parsed?.startDate ? formatNaturalDatePreview(quick.parsed, locale) : ''

  const VIEW_TABS = [
    { key: 'month', label: t('Month') },
    { key: 'week', label: t('Week') },
    { key: 'day', label: t('Day') },
    { key: 'agenda', label: t('Agenda') },
  ]

  return (
    <div className="cal-root">
      <input ref={fileInputRef} type="file" accept=".ics,text/calendar" style={{ display: 'none' }} onChange={handleImportFile} />

      {/* ── Toolbar (matches the mail ribbon) ── */}
      <div className={`db-submenu db-submenu--${tb} cal-toolbar-bar`}>
        <ul>
          <li><button className="db-submenu-main-btn cal-toolbar-primary" aria-label={t('New event')} onClick={() => startCreate()}>{btn(icon('plus'), t('New event'))}</button></li>
          <li className="cal-quickadd">
            <input className="cal-quickadd-input" aria-label={`${t('New event')}: ${t('Add a title')}`} placeholder={t('Add a title')}
              aria-describedby={quickPreview ? quickPreviewId : undefined}
              value={quick.text} dir="auto" enterKeyHint="go"
              onChange={(event) => updateQuick(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault()
                  if (!event.repeat) submitQuickAdd()
                } else if (event.key === 'Escape' && quick.text) {
                  event.preventDefault()
                  event.stopPropagation()
                  updateQuick('')
                }
              }} />
            <span id={quickPreviewId} className={`cal-quickadd-preview${quickPreview ? ' is-visible' : ''}`} role="status" aria-live="polite">
              {quickPreview}
            </span>
          </li>
          <li className="cal-toolbar-sep" aria-hidden="true" />
          <li><button className="db-submenu-main-btn" aria-label={t('New calendar')} onClick={() => setCreatingCal(true)}>{btn(icon('label'), t('New calendar'))}</button></li>
          <li className="cal-toolbar-sep" aria-hidden="true" />
          <li><button className="db-submenu-main-btn" aria-label={t('Import')} onClick={() => fileInputRef.current?.click()}>{btn(icon('folder'), t('Import'))}</button></li>
          <li><button className="db-submenu-main-btn" aria-label={t('Export')} onClick={handleExport}>{btn(icon('save'), t('Export'))}</button></li>
          <li className="cal-toolbar-sep" aria-hidden="true" />
          <li>
            <button className="db-submenu-main-btn" onClick={() => setCloudOpen(true)} aria-label={t('Calendar sync')} title={t('Calendar sync')}>
              {btn(icon('settings'), syncLabel(t, backend))}
            </button>
          </li>
        </ul>
      </div>

      {/* ── Secondary navigation row ── */}
      <div className="cal-navbar">
        <div className="cal-nav-left">
          <button className="cal-today-btn" aria-label={t('Today')} aria-keyshortcuts="T" onClick={goToday}>{t('Today')}</button>
          {(view === 'day' || view === 'week') && (
            <button type="button" className="cal-today-btn" aria-label={t('Now') + ' — ' + t('Jump to current time')}
              onClick={() => { goToday(); setNowRequest((n) => n + 1) }}>{t('Now')}</button>
          )}
          <button className="cal-nav-arrow rtl-flip" onClick={() => movePeriod(-1)} aria-label={t('Previous')} aria-keyshortcuts="ArrowLeft" title={t('Previous')}>‹</button>
          <button className="cal-nav-arrow rtl-flip" onClick={() => movePeriod(1)} aria-label={t('Next')} aria-keyshortcuts="ArrowRight" title={t('Next')}>›</button>
          <span className="cal-range-title">{rangeTitle}</span>
          {loading && <span className="cal-loading">•••</span>}
        </div>
        <div className="cal-nav-right">
          <div className="cal-view-tabs">
            {VIEW_TABS.map((v) => (
              <button key={v.key} ref={v.key === 'day' ? dayTabRef : null} className={`cal-view-tab ${view === v.key ? 'active' : ''}`} aria-pressed={view === v.key} onClick={() => setView(v.key)}>{v.label}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="cal-body">
        {/* ── Sidebar: mini-month + calendars ── */}
        <aside className="cal-sidebar">
          <MiniMonth weekStart={weekStart} cursor={cursor} locale={locale} t={t} onPick={(d) => setCursor(startOfDay(d))} />

          <div className="cal-cals-head">
            <span>{t('Calendars')}</span>
            <button className="cal-icon-plus" title={t('New calendar')} onClick={() => setCreatingCal(true)}>＋</button>
          </div>

          {creatingCal && (
            <InlineNameInput placeholder={t('Calendar name')} onSubmit={submitCreateCal} onCancel={() => setCreatingCal(false)} />
          )}

          <div className="cal-cals-list">
            {calendars.map((c) => (
              renamingCal === c.calendarId ? (
                <InlineNameInput key={c.calendarId} initial={c.name} onSubmit={(name) => submitRenameCal(c.calendarId, name)} onCancel={() => setRenamingCal(null)} />
              ) : (
                <div key={c.calendarId} className="cal-cal-row">
                  <label className="cal-cal-main">
                    <input type="checkbox" checked={c.isVisible} onChange={() => toggleCalVisible(c)} style={{ accentColor: c.color }} />
                    <ColorDot color={c.color} onPick={(col) => recolorCal(c, col)} />
                    <span className="cal-cal-name" title={c.name}>{c.name}</span>
                    <span className="cal-cal-count">{c.count}</span>
                  </label>
                  <span className="cal-cal-actions">
                    <button type="button" aria-label={t('Share calendar')} title={t('Share calendar')}
                      onClick={() => setCalendarToShare(c)}>{icon('mail')}</button>
                    <button title={t('Rename')} onClick={() => setRenamingCal(c.calendarId)}>✎</button>
                    {!c.isDefault && <button title={t('Delete calendar')} onClick={() => handleDeleteCal(c)}>✕</button>}
                  </span>
                </div>
              )
            ))}
          </div>

          <label className="cal-week-start">
            <span>{t('Week starts on')}</span>
            <select className="cal-select" value={weekStart} onChange={(e) => {
              const value = Number(e.target.value)
              writeStorage('calendar_week_start', String(value))
              setWeekStart(value)
            }}>
              <option value={1}>{t('Monday')}</option>
              <option value={0}>{t('Sunday')}</option>
            </select>
          </label>
        </aside>

        {/* ── Main view ── */}
        <section className="cal-main">
          {view === 'month' && (
            <MonthView weekStart={weekStart} cursor={cursor} events={events} locale={locale} t={t}
              onDayClick={(d) => startCreateAt(d, { allDay: false })}
              onEventClick={openEvent} onEventMove={moveEventToDate} onMoreClick={(d) => {
                setCursor(startOfDay(d))
                setView('day')
                dayTabRef.current?.focus()
              }} />
          )}
          {(view === 'week' || view === 'day') && (
            <TimeGridView nowRequest={nowRequest} weekStart={weekStart} days={view === 'week' ? 7 : 1} cursor={cursor} events={events} locale={locale} t={t}
              onSlotClick={(d) => startCreateAt(d)} onAllDayClick={(d) => startCreateAt(d, { allDay: true })}
              onEventClick={openEvent} onEventMove={moveEventToDate} />
          )}
          {view === 'agenda' && (
            <AgendaView events={events} locale={locale} t={t}
              onEventClick={openEvent} onEmptyNew={() => startCreate()} />
          )}
        </section>
      </div>

      {/* ── Detail popover ── */}
      {selected && !draft && (
        <EventDetail key={JSON.stringify([accountId, selected.instanceKey])} inst={selected} locale={locale} t={t} calColorMap={calColorMap}
          onClose={() => setSelected(null)} onEdit={() => startEdit(selected)}
          onEditOccurrence={selected.isRecurring ? () => startEdit(selected, true) : null}
          onDeleteOccurrence={selected.isRecurring ? () => handleDelete(selected, true) : null}
          onDelete={() => handleDelete(selected)} onEmail={() => emailAttendees(selected)}
          onNewTask={() => { makeTaskFromEvent(selected); setSelected(null) }}
          accountId={accountId} onCreateTask={(card) => createTask(accountId, card)} />
      )}

      {/* ── Editor modal ── */}
      {calendarToShare && <CalendarSharing accountId={accountId} calendar={calendarToShare}
        onClose={() => setCalendarToShare(null)} onSendCopy={() => {
          void shareCalendar(calendarToShare)
          setCalendarToShare(null)
        }} />}

      {draft && (
        <EventEditor weekStart={weekStart} t={t} locale={locale} draft={draft} setDraft={setDraft} saving={saving}
          isNew={draftMode === 'create'} occurrenceOnly={draftMode === 'occurrence'} calendars={calendars} onCancel={cancelEdit} onSave={handleSave}
          onDelete={draftMode !== 'create' && selected ? () => handleDelete(selected, draftMode === 'occurrence') : null} />
      )}

      {/* ── Cloud-choice modal (first-run onboarding + settings) ── */}
      {cloudOpen && (
        <CloudChoiceModal t={t} backend={backend} googleGmail={googleGmail} reconnecting={reconnecting}
          onGoogle={chooseGoogle} onCaldav={chooseCaldav} onLocal={chooseLocal}
          onClose={() => setCloudOpen(false)} />
      )}

      {/* ── CalDAV account modal ── */}
      {caldavOpen && (
        <CalDavSettings t={t} accountId={accountId} onClose={() => setCaldavOpen(false)}
          onChanged={async (available) => {
            if (accountIdRef.current !== accountId) return
            setCaldavAvailable(available)
            if (available) {
              await setCalendarBackend(accountId, 'caldav').catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err))
              if (accountIdRef.current !== accountId) return
              setBackend('caldav')
              setTimeout(() => runSyncRef.current(), 100)
            } else if (backend === 'caldav') {
              await setCalendarBackend(accountId, '').catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err))
              if (accountIdRef.current !== accountId) return
              setBackend('')
            }
          }}
          pushToast={pushToast} />
      )}

      <div className="cal-toasts">
        {toasts.map((toast) => (
          <div key={toast.id} className={`cal-toast cal-toast--${toast.type}`}>
            <span className="cal-toast-text">{toast.text}</span>
            <button className="cal-toast-close" onClick={() => dismissToast(toast.id)} title={t('Dismiss')}>✕</button>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─────────────────────────── Cloud sync choice ───────────────────────────

// Short toolbar label for the current backend.
function syncLabel(t, backend) {
  if (backend === 'google') return t('Sync: Google')
  if (backend === 'caldav') return t('Sync: CalDAV')
  if (backend === 'local') return t('Local only')
  return t('Set up sync')
}

// First-run onboarding + settings for the calendar sync backend. Single choice:
// Google, another CalDAV server, or local-only. The current choice is marked so
// the same modal doubles as the settings screen.
function CloudChoiceModal({ t, backend, googleGmail, reconnecting, onGoogle, onCaldav, onLocal, onClose }) {
  const dialogRef = useRef(null)
  const opt = (key, iconEl, title, desc, onClick, disabled = false) => (
    <button className={`cal-cloud-opt${backend === key ? ' is-current' : ''}`}
      onClick={onClick} disabled={disabled}>
      <span className="cal-cloud-opt-icon">{iconEl}</span>
      <span className="cal-cloud-opt-text">
        <span className="cal-cloud-opt-title">{title}{backend === key ? ` ✓` : ''}</span>
        <span className="cal-cloud-opt-desc">{desc}</span>
      </span>
    </button>
  )

  useNestedFocusTrap(dialogRef, true, onClose)

  return (
    <div className="cal-modal-overlay" onClick={onClose}>
      <div ref={dialogRef} className="cal-editor cal-cloud" role="dialog" aria-modal="true" aria-label={t('Calendar sync')} onClick={(e) => e.stopPropagation()}>
        <div className="cal-editor-topbar">
          <div className="cal-editor-title">{t('Calendar sync')}</div>
          <div className="cal-editor-actions">
            <button className="cal-btn" onClick={onClose}>{t('Close')}</button>
          </div>
        </div>
        <div className="cal-editor-body">
          <p className="cal-caldav-hint">
            {t('Choose where your calendar lives. You can change this anytime.')}
          </p>
          <div className="cal-cloud-opts">
            {googleGmail && opt(
              'google',
              <img src="/img/icon-google.png" alt="" width="22" height="22" />,
              reconnecting ? t('Waiting for Google…') : t('Google Calendar'),
              t('Two-way sync with your Google account.'),
              onGoogle,
              reconnecting,
            )}
            {opt(
              'caldav',
              icon('settings'),
              t('Another server (CalDAV)'),
              t('iCloud, Nextcloud, Fastmail, mailbox.org, Radicale…'),
              onCaldav,
            )}
            {opt(
              'local',
              icon('offline'),
              t('This device only'),
              t('No cloud. Events stay local to this app.'),
              onLocal,
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────── CalDAV settings ───────────────────────────

function CalDavSettings({ t, accountId, onClose, onChanged, pushToast }) {
  const dialogRef = useRef(null)
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [hasPassword, setHasPassword] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    caldavGetConfig(accountId)
      .then((c) => {
        if (!alive) return
        setUrl(c.url || '')
        setUsername(c.username || '')
        setHasPassword(!!c.hasPassword)
      })
      .catch((err) => console.warn('[CalendarSection] Backend preference update failed:', err))
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [accountId])

  const configured = !!(url.trim() && username.trim() && (hasPassword || password))

  const save = useCallback(async () => {
    if (!url.trim() || !username.trim()) {
      pushToast(t('Enter the server URL and username.'), 'error')
      return
    }
    if (!hasPassword && !password) {
      pushToast(t('Enter the CalDAV password.'), 'error')
      return
    }
    setBusy(true)
    try {
      // Omit the password when keeping the saved one (leave it blank to preserve).
      const res = await caldavSetConfig(accountId, { url: url.trim(), username: username.trim(), password })
      const n = res && typeof res.calendars === 'number' ? res.calendars : null
      pushToast(n != null ? t('Connected — {{count}} calendar(s) found.', { count: n }) : t('CalDAV connected.'), 'info')
      onChanged(true)
      onClose()
    } catch (e) {
      pushToast(e.message || t('Could not connect to CalDAV.'), 'error')
    } finally {
      setBusy(false)
    }
  }, [accountId, url, username, password, hasPassword, onChanged, onClose, pushToast, t])

  const disconnect = useCallback(async () => {
    setBusy(true)
    try {
      await caldavSetConfig(accountId, { url: '', username: '', password: '' })
      pushToast(t('CalDAV disconnected.'), 'info')
      onChanged(false)
      onClose()
    } catch (e) {
      pushToast(e.message || t('Could not update CalDAV.'), 'error')
    } finally {
      setBusy(false)
    }
  }, [accountId, onChanged, onClose, pushToast, t])

  useNestedFocusTrap(dialogRef, true, () => !busy && onClose())

  return (
    <div className="cal-modal-overlay" onClick={() => !busy && onClose()}>
      <div ref={dialogRef} className="cal-editor cal-caldav" role="dialog" aria-modal="true" aria-label={t('CalDAV account')} onClick={(e) => e.stopPropagation()}>
        <div className="cal-editor-topbar">
          <div className="cal-editor-title">{t('CalDAV account')}</div>
          <div className="cal-editor-actions">
            <button className="cal-btn" onClick={onClose} disabled={busy}>{t('Cancel')}</button>
            <button className="cal-btn cal-btn--primary" onClick={save} disabled={busy || loading}>
              {busy ? t('Connecting…') : t('Connect')}
            </button>
          </div>
        </div>

        <div className="cal-editor-body">
          <p className="cal-caldav-hint">
            {t('Sync events two-way with any CalDAV server (Nextcloud, iCloud, Fastmail, mailbox.org, Radicale…). Most providers need an app-specific password.')}
          </p>
          <label className="cal-caldav-field">
            <span>{t('Server URL')}</span>
            <input className="cal-input" type="url" inputMode="url" data-dialog-autofocus placeholder={t('https://caldav.example.com/')}
              value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label className="cal-caldav-field">
            <span>{t('Username')}</span>
            <input className="cal-input" type="text" autoComplete="username" placeholder={t('you@example.com')}
              value={username} onChange={(e) => setUsername(e.target.value)} />
          </label>
          <label className="cal-caldav-field">
            <span>{t('Password')}</span>
            <input className="cal-input" type="password" autoComplete="new-password"
              placeholder={hasPassword ? t('•••••••• (saved — leave blank to keep)') : t('App-specific password')}
              value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        </div>

        <div className="cal-editor-footer">
          {configured
            ? <button className="cal-btn cal-btn--danger" onClick={disconnect} disabled={busy}>{t('Disconnect')}</button>
            : <span />}
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────── Mini month ───────────────────────────

function MiniMonth({ weekStart, cursor, locale, t, onPick }) {
  const [month, setMonth] = useState(() => new Date(cursor.getFullYear(), cursor.getMonth(), 1))
  useEffect(() => { setMonth(new Date(cursor.getFullYear(), cursor.getMonth(), 1)) }, [cursor])

  const gridStart = startOfWeek(new Date(month.getFullYear(), month.getMonth(), 1), weekStart)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i))
  const dow = compactWeekdayLabels(Array.from({ length: 7 }, (_, i) => addDays(gridStart, i)), locale)

  return (
    <div className="cal-mini">
      <div className="cal-mini-head">
        <button type="button" aria-label={t('Previous')} title={t('Previous')} onClick={() => setMonth(addMonths(month, -1))}>‹</button>
        <span>{month.toLocaleDateString(locale, { month: 'long', year: 'numeric' })}</span>
        <button type="button" aria-label={t('Next')} title={t('Next')} onClick={() => setMonth(addMonths(month, 1))}>›</button>
      </div>
      <div className="cal-mini-grid">
        {dow.map((d, i) => <div key={`h${i}`} className="cal-mini-dow">{d}</div>)}
        {cells.map((d, i) => {
          const dim = d.getMonth() !== month.getMonth()
          return (
            <button key={i} className={`cal-mini-cell ${dim ? 'dim' : ''} ${isToday(d) ? 'today' : ''} ${sameDay(d, cursor) ? 'sel' : ''}`} onClick={() => onPick(d)}>
              {d.getDate()}
            </button>
          )
        })}
      </div>
    </div>
  )
}

// ─────────────────────────── Month view ───────────────────────────

function colorInputValue(color) {
  const hex = clampColor(color)
  return hex.length === 4 ? '#' + [...hex.slice(1)].map((digit) => digit.repeat(2)).join('') : hex
}

function eventColor(ev) { return clampColor(ev.card.color, clampColor(ev.calendarColor)) }
function eventStart(ev) { return parseIsoLocal(ev.card.start) || new Date(ev.startMs) }
function eventEnd(ev) { return parseIsoLocal(ev.card.end) || new Date(ev.endMs) }

function MonthView({ weekStart, cursor, events, locale, t, onDayClick, onEventClick, onEventMove, onMoreClick }) {
  const draggedEvent = useRef(null)
  const firstEventList = useRef(null)
  const [slots, setSlots] = useState(1)
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1)
  const gridStart = startOfWeek(first, weekStart)
  const cells = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i))
  const weekdayNames = Array.from({ length: 7 }, (_, i) => addDays(gridStart, i).toLocaleDateString(locale, { weekday: 'short' }))

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    // All cells have the same height. Observe one event list, whose size is
    // controlled by the grid and stays independent of the chips inside it.
    const list = firstEventList.current
    const observer = new ResizeObserver(([{ contentRect }]) => {
      const style = getComputedStyle(list)
      const rowHeight = parseFloat(style.gridAutoRows)
      const gap = parseFloat(style.rowGap)
      setSlots(Math.max(1, Math.floor((contentRect.height + gap) / (rowHeight + gap))))
    })
    observer.observe(list)
    return () => observer.disconnect()
  }, [])

  const byDay = useMemo(() => {
    const map = new Map()
    for (const ev of events) {
      const startDt = eventStart(ev)
      const endDt = eventEnd(ev)
      const s = startOfDay(startDt)
      let e = startOfDay(endDt)
      if (!ev.card.allDay && endDt > startDt && endDt.getHours() === 0 && endDt.getMinutes() === 0 && endDt.getSeconds() === 0 && endDt.getMilliseconds() === 0) {
        e = addDays(e, -1)
      }
      let d = new Date(s)
      let guard = 0
      while (d <= e && guard < 60) {
        const key = formatIsoLocalDate(d)
        if (!map.has(key)) map.set(key, [])
        map.get(key).push(ev)
        d = addDays(d, 1)
        guard++
      }
    }
    return map
  }, [events])

  return (
    <div className="cal-month">
      <div className="cal-month-dow">
        {weekdayNames.map((w, i) => <div key={i} className="cal-month-dow-cell">{w}</div>)}
      </div>
      <div className="cal-month-grid">
        {cells.map((d, i) => {
          const key = formatIsoLocalDate(d)
          const dayEvents = (byDay.get(key) || []).slice().sort((a, b) => a.startMs - b.startMs)
          const dim = d.getMonth() !== cursor.getMonth()
          const shown = dayEvents.length > slots ? dayEvents.slice(0, slots - 1) : dayEvents
          const extra = dayEvents.length - shown.length
          return (
            <div key={i} className={`cal-month-cell ${dim ? 'dim' : ''} ${isToday(d) ? 'today' : ''} ${[0, 6].includes(d.getDay()) ? 'weekend' : ''}`}
              onDragOver={(e) => {
                if (draggedEvent.current) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                }
              }}
              onDrop={(e) => {
                const event = draggedEvent.current
                if (!event) return
                e.preventDefault()
                draggedEvent.current = null
                onEventMove(event, d)
              }}
              onClick={() => onDayClick(d)}>
              <div className="cal-month-cell-head">
                <span className={`cal-month-daynum ${isToday(d) ? 'today' : ''}`}>{d.getDate()}</span>
              </div>
              <div className="cal-month-events" ref={i === 0 ? firstEventList : null}>
                {shown.map((ev) => (
                  <button key={ev.instanceKey} className={ev.card.allDay ? 'cal-chip cal-chip--all-day' : 'cal-chip'}
                    draggable
                    onDragStart={(e) => {
                      draggedEvent.current = ev
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('application/x-guvercin-calendar-event', String(ev.id))
                    }}
                    onDragEnd={() => { draggedEvent.current = null }}
                    style={{ '--cal-event-color': eventColor(ev) }}
                    onClick={(e) => { e.stopPropagation(); onEventClick(ev) }} title={ev.card.title}>
                    {!ev.card.allDay && <span className="cal-chip-time">{eventStart(ev).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</span>}
                    <span className="cal-chip-title" dir="auto">{ev.card.title || t('(untitled event)')}</span>
                    {ev.isRecurring && <RecurringBadge label={t('Repeating event')} />}
                  </button>
                ))}
                {extra > 0 && (
                  <button type="button" className="cal-chip-more" title={d.toLocaleDateString(locale, { dateStyle: 'full' })}
                    onClick={(e) => { e.stopPropagation(); onMoreClick(d) }}>
                    {t('+{{n}} more', { n: extra.toLocaleString(locale) })}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ─────────────────────────── Week / Day (time grid) ───────────────────────────

function currentTimeTop() {
  const now = new Date()
  return (now.getHours() + now.getMinutes() / 60) * HOUR_PX
}

export function TimeGridView({ nowRequest, weekStart, days, cursor, events, locale, t, onSlotClick, onAllDayClick, onEventClick, onEventMove }) {
  const dragged = useRef(null)
  const scrollRef = useRef(null)
  const startDay = days === 7 ? startOfWeek(cursor, weekStart) : startOfDay(cursor)
  const cols = Array.from({ length: days }, (_, i) => addDays(startDay, i))
  const hours = Array.from({ length: 24 }, (_, i) => i)

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 7 * HOUR_PX
  }, [days])

  const [nowTop, setNowTop] = useState(currentTimeTop)
  const lastRequest = useRef(nowRequest)
  const showsToday = cols.some(isToday)
  useEffect(() => {
    const grid = scrollRef.current
    if (!grid || lastRequest.current === nowRequest || !showsToday) return
    lastRequest.current = nowRequest
    const top = currentTimeTop()
    setNowTop(top)
    grid.scrollTop = Math.max(0, Math.min(grid.scrollHeight - grid.clientHeight, top - grid.clientHeight / 3))
  }, [nowRequest, showsToday])

  useEffect(() => {
    const id = setInterval(() => setNowTop(currentTimeTop()), 60000)
    return () => clearInterval(id)
  }, [])

  const allDayByCol = cols.map((d) => events.filter((ev) => ev.card.allDay && startOfDay(eventStart(ev)) <= startOfDay(d) && startOfDay(eventEnd(ev)) >= startOfDay(d)))
  const timedByCol = cols.map((d) => events.filter((ev) => !ev.card.allDay && sameDay(eventStart(ev), d)))
  const hasAllDay = allDayByCol.some((list) => list.length)
  const dragProps = (event) => ({
    draggable: true,
    onDragStart: (drag) => {
      dragged.current = event
      drag.dataTransfer.effectAllowed = 'move'
      drag.dataTransfer.setData('application/x-guvercin-calendar-event', String(event.id))
    },
    onDragEnd: () => { dragged.current = null },
  })
  const dropProps = (isAllDay, dateForDrop) => ({
    onDragOver: (drag) => {
      if (dragged.current?.card.allDay === isAllDay) {
        drag.preventDefault()
        drag.dataTransfer.dropEffect = 'move'
      }
    },
    onDrop: (drag) => {
      const event = dragged.current
      if (!event || event.card.allDay !== isAllDay) return
      drag.preventDefault()
      drag.stopPropagation()
      dragged.current = null
      onEventMove(event, dateForDrop(drag), !isAllDay)
    },
  })

  return (
    <div className="cal-timegrid">
      <div className="cal-tg-header">
        <div className="cal-tg-gutter" />
        {cols.map((d, i) => (
          <div key={i} className={`cal-tg-colhead ${isToday(d) ? 'today' : ''}`}>
            <span className="cal-tg-dow">{d.toLocaleDateString(locale, { weekday: 'short' })}</span>
            <span className={`cal-tg-daynum ${isToday(d) ? 'today' : ''}`}>{d.getDate()}</span>
          </div>
        ))}
      </div>

      {hasAllDay && (
        <div className="cal-tg-allday">
          <div className="cal-tg-gutter cal-tg-allday-label">{t('All day')}</div>
          {cols.map((d, i) => (
            <div key={i} className="cal-tg-allday-col" {...dropProps(true, () => d)} onClick={() => onAllDayClick(d)}>
              {allDayByCol[i].map((ev) => (
                <button key={ev.instanceKey} className="cal-chip cal-chip--all-day" {...dragProps(ev)} style={{ '--cal-event-color': eventColor(ev) }}
                  onClick={(e) => { e.stopPropagation(); onEventClick(ev) }} title={ev.card.title}>
                  <span className="cal-chip-title" dir="auto">{ev.card.title || t('(untitled event)')}</span>
                  {ev.isRecurring && <RecurringBadge label={t('Repeating event')} />}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}

      <div className="cal-tg-scroll" ref={scrollRef}>
        <div className="cal-tg-body" style={{ height: 24 * HOUR_PX }}>
          <div className="cal-tg-hours">
            {hours.map((h) => (
              <div key={h} className="cal-tg-hour" style={{ height: HOUR_PX }}>
                <span className="cal-tg-hour-label">{formatHour(h, locale)}</span>
              </div>
            ))}
          </div>
          {cols.map((d, ci) => (
            <div key={ci} className={`cal-tg-col ${isToday(d) ? 'today' : ''}`}
              {...dropProps(false, (drag) => {
                const y = drag.clientY - drag.currentTarget.getBoundingClientRect().top
                const minute = Math.max(0, Math.min(1425, Math.floor(y / HOUR_PX * 4) * 15))
                const target = new Date(d)
                target.setMinutes(minute)
                return target
              })}>
              {hours.map((h) => (
                <div key={h} className="cal-tg-slot" style={{ height: HOUR_PX }}
                  onClick={() => { const dt = new Date(d); dt.setHours(h, 0, 0, 0); onSlotClick(dt) }} />
              ))}
              {layoutColumns(timedByCol[ci]).map(({ ev, left, width }) => {
                const s = eventStart(ev); const e = eventEnd(ev)
                const top = (s.getHours() + s.getMinutes() / 60) * HOUR_PX
                const endH = e.getHours() + e.getMinutes() / 60
                const height = Math.max(0.5, (sameDay(s, e) ? endH : 24) - (s.getHours() + s.getMinutes() / 60)) * HOUR_PX
                return (
                  <button key={ev.instanceKey} className={height < 36 ? 'cal-event compact' : 'cal-event'} {...dragProps(ev)}
                    style={{ top, height: Math.max(height, 18), insetInlineStart: `${left}%`, width: `calc(${width}% - 3px)`, '--cal-event-color': eventColor(ev) }}
                    onClick={(e2) => { e2.stopPropagation(); onEventClick(ev) }} title={ev.card.title}>
                    <span className="cal-event-time">
                      {s.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                      {ev.isRecurring && <RecurringBadge label={t('Repeating event')} />}
                    </span>
                    <span className="cal-event-title" dir="auto">{ev.card.title || t('(untitled event)')}</span>
                    {ev.card.location && <span className="cal-event-loc">{ev.card.location}</span>}
                  </button>
                )
              })}
              {isToday(d) && <div className="cal-now-line" style={{ top: nowTop }}><span className="cal-now-dot" /></div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function RecurringBadge({ label }) {
  return <span className="cal-chip-recur" role="img" aria-label={label} title={label}>⟳</span>
}

// Simple side-by-side layout for overlapping events within a single day column.
function layoutColumns(list) {
  const sorted = list.slice().sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs)
  const result = []
  let cluster = []
  let clusterEnd = -Infinity
  const flush = () => {
    const n = cluster.length
    cluster.forEach((ev, idx) => result.push({ ev, left: (idx / n) * 100, width: 100 / n }))
    cluster = []
  }
  for (const ev of sorted) {
    if (ev.startMs >= clusterEnd && cluster.length) flush()
    cluster.push(ev)
    clusterEnd = Math.max(clusterEnd, ev.endMs)
  }
  if (cluster.length) flush()
  return result
}

function formatHour(h, locale) {
  const d = new Date(2020, 0, 1, h, 0, 0)
  return d.toLocaleTimeString(locale, { hour: 'numeric' })
}

// ─────────────────────────── Agenda view ───────────────────────────

function AgendaView({ events, locale, t, onEventClick, onEmptyNew }) {
  const groups = useMemo(() => {
    const map = new Map()
    for (const ev of events.slice().sort((a, b) => a.startMs - b.startMs)) {
      const key = formatIsoLocalDate(eventStart(ev))
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(ev)
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b))
  }, [events])

  if (!groups.length) {
    return (
      <div className="cal-agenda-empty">
        <div className="cal-agenda-empty-icon">📅</div>
        <p>{t('No events in this period.')}</p>
        <button className="cal-btn cal-btn--primary" onClick={onEmptyNew}>{t('New event')}</button>
      </div>
    )
  }

  return (
    <div className="cal-agenda">
      {groups.map(([key, list]) => {
        const d = parseIsoLocal(key)
        return (
          <div key={key} className="cal-agenda-group">
            <div className={`cal-agenda-date ${isToday(d) ? 'today' : ''}`}>
              <span className="cal-agenda-daynum">{d.getDate()}</span>
              <span className="cal-agenda-dow">{d.toLocaleDateString(locale, { weekday: 'long' })}</span>
              <span className="cal-agenda-mon">{d.toLocaleDateString(locale, { month: 'long', year: 'numeric' })}</span>
            </div>
            <div className="cal-agenda-list">
              {list.map((ev) => (
                <button key={ev.instanceKey} className="cal-agenda-item" onClick={() => onEventClick(ev)}>
                  <span className="cal-agenda-bar" style={{ background: eventColor(ev) }} />
                  <span className="cal-agenda-time">
                    {ev.card.allDay ? t('All day') : eventStart(ev).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                  </span>
                  <span className="cal-agenda-title" dir="auto">
                    {ev.isRecurring && <RecurringBadge label={t('Repeating event')} />}
                    {ev.card.title || t('(untitled event)')}
                  </span>
                  {ev.card.location && <span className="cal-agenda-loc">{ev.card.location}</span>}
                </button>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}

// ─────────────────────────── Event detail popover ───────────────────────────

function EventSummary({ card, when, t }) {
  const [includeLocation, setIncludeLocation] = useState(false)
  const [status, setStatus] = useState('')
  const title = card.title?.replace(/\s+/gu, ' ').trim() || t('(untitled event)')
  const location = card.location?.replace(/\s+/gu, ' ').trim() || ''
  // Even when opted in, keep meeting links and email addresses out of the summary.
  const canInclude = location && !/(?:@|\/\/|www\.|\b[a-z][\w+.-]{0,31}:\S|[\p{L}\d-]\.[\p{L}\d-])/iu.test(location)
  const summary = [title, when, canInclude && includeLocation && location].filter(Boolean).join(' · ')

  const copy = async () => {
    setStatus('')
    try {
      await copyTextToClipboard(summary, { throwOnError: true })
      setStatus(t('Copied'))
    } catch {
      setStatus(t('Could not copy to clipboard'))
    }
  }
  return (
    <div className="cal-summary">
      <bdi>{summary}</bdi>
      {canInclude && (
        <label>
          <input type="checkbox" checked={includeLocation} onChange={(event) => {
            setIncludeLocation(event.target.checked)
            setStatus('')
          }} />
          {t('Include location')}
        </label>
      )}
      <button type="button" className="cal-btn" onClick={copy}>{t('Copy event summary')}</button>
      <span role="status">{status}</span>
    </div>
  )
}

export function EventDetail({ inst, locale, t, onClose, onEdit, onDelete, onEmail, onNewTask, onEditOccurrence, onDeleteOccurrence, accountId, onCreateTask }) {
  const dialogRef = useRef(null)
  const card = inst.card
  const s = eventStart(inst); const e = eventEnd(inst)
  const dateText = card.allDay
    ? (sameDay(s, e) ? s.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      : `${s.toLocaleDateString(locale, { day: 'numeric', month: 'short' })} – ${e.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}`)
    : `${s.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' })} · ${s.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })} – ${e.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}`
  const dateTime = { dateStyle: 'medium', timeStyle: 'short' }
  // Date normalizes impossible local days (e.g. February 30) on construction.
  const validEndpoint = (raw, date) => Number.isFinite(date.getTime())
    && (!raw || (card.allDay ? formatIsoLocalDate(date) : formatIsoLocalDateTime(date)) === raw)
  const when = card.allDay ? dateText + ' · ' + t('All day')
    : sameDay(s, e) ? dateText
      : s.toLocaleString(locale, dateTime) + ' – ' + e.toLocaleString(locale, dateTime)
  const attendees = (card.attendees || []).filter((a) => a.email || a.name)

  useNestedFocusTrap(dialogRef, true, onClose)

  return (
    <div className="cal-modal-overlay" onClick={onClose}>
      <div ref={dialogRef} className="cal-detail" role="dialog" aria-modal="true" aria-label={card.title || t('(untitled event)')} onClick={(ev) => ev.stopPropagation()}>
        <div className="cal-detail-head" style={{ borderColor: eventColor(inst) }}>
          <span className="cal-detail-dot" style={{ background: eventColor(inst) }} />
          <h3>{card.title || t('(untitled event)')}</h3>
          <button className="cal-detail-close" onClick={onClose} title={t('Close')}><img alt="" src="/img/icons/close.svg" className="svg-icon-inline" /></button>
        </div>
        <div className="cal-detail-body">
          <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/clock.svg" className="svg-icon-inline" /></span><span>{when}</span></div>
          {validEndpoint(card.start, s) && validEndpoint(card.end, e) && e >= s && (
            <EventSummary card={card} when={when} t={t} />
          )}
          {inst.isRecurring && <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/reload.svg" className="svg-icon-inline" /></span><span>{t('Repeating event')}</span></div>}
          {inst.calendarName && <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/folder.svg" className="svg-icon-inline" /></span><span>{inst.calendarName}</span></div>}
          {card.location && <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/location.svg" className="svg-icon-inline" /></span><span>{card.location}</span></div>}
          {card.description && <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/note.svg" className="svg-icon-inline" /></span><span className="cal-detail-desc">{card.description}</span></div>}
          {attendees.length > 0 && (
            <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/contacts.svg" className="svg-icon-inline" /></span>
              <span className="cal-detail-attendees">
                {attendees.map((a, i) => <span key={i} className="cal-detail-att">{a.name || a.email}</span>)}
              </span>
            </div>
          )}
          {(card.reminders || []).length > 0 && (
            <div className="cal-detail-row"><span className="cal-detail-ic"><img alt="" src="/img/icons/notification.svg" className="svg-icon-inline" /></span>
              <span>{card.reminders.map((m) => reminderLabel(m, t)).join(', ')}</span>
            </div>
          )}
          {accountId && <MeetingNotesPanel accountId={accountId} event={inst} onCreateTask={onCreateTask} />}
        </div>
        <div className="cal-detail-actions">
          {onEditOccurrence && <button className="cal-btn" onClick={onEditOccurrence}>{t('Edit this occurrence')}</button>}
          {onDeleteOccurrence && <button className="cal-btn" onClick={onDeleteOccurrence}>{t('Delete this occurrence')}</button>}
          <button className="cal-btn cal-btn--primary" onClick={onEdit}>{t('Edit')}</button>
          {attendees.some((a) => a.email) && <button className="cal-btn" onClick={onEmail}>{t('Email attendees')}</button>}
          <button className="cal-btn" onClick={onNewTask}>{t('New task')}</button>
          <button className="cal-btn cal-btn--danger" onClick={onDelete}>{t('Delete')}</button>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────── Event editor ───────────────────────────

function splitDateTime(iso, allDay) {
  const match = String(iso || '').match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/)
  return { date: match?.[1] || '', time: allDay ? '00:00' : (match?.[2] || '09:00') }
}

function EventEditor({ weekStart, t, locale, draft, setDraft, saving, isNew, occurrenceOnly, calendars, onCancel, onSave, onDelete }) {
  const dialogRef = useRef(null)
  const set = (patch) => setDraft((d) => ({ ...d, ...patch }))
  const setRec = (patch) => setDraft((d) => ({ ...d, recurrence: { ...d.recurrence, ...patch } }))

  const start = splitDateTime(draft.start, draft.allDay)
  const end = splitDateTime(draft.end, draft.allDay)

  const applyStart = (date, time) => {
    if (draft.allDay) {
      set({ start: date, end: draft.end && parseIsoLocal(draft.end) >= parseIsoLocal(date) ? draft.end : date })
    } else {
      const startIso = `${date}T${time}`
      const endsAt = Date.parse(`${startIso}:00Z`)
      let endIso = draft.end
      if (Number.isFinite(endsAt) && (!endIso || endIso <= startIso)) {
        endIso = new Date(endsAt + 3600000).toISOString().slice(0, 16)
      }
      set({ start: startIso, end: endIso })
    }
  }
  const applyEnd = (date, time) => {
    if (draft.allDay) set({ end: date })
    else set({ end: `${date}T${time}` })
  }
  const toggleAllDay = (checked) => {
    if (checked) {
      const sd = parseIsoLocal(draft.start) || new Date()
      const ed = parseIsoLocal(draft.end) || sd
      set({ allDay: true, start: formatIsoLocalDate(sd), end: formatIsoLocalDate(ed) })
    } else {
      const sd = parseIsoLocal(draft.start) || new Date()
      sd.setHours(9, 0, 0, 0)
      set({ allDay: false, start: formatIsoLocalDateTime(sd), end: formatIsoLocalDateTime(new Date(sd.getTime() + 3600000)) })
    }
  }

  const weekdays = Array.from({ length: 7 }, (_, i) => {
    const wd = (weekStart + i) % 7
    const d = new Date(2021, 7, 1 + ((wd - new Date(2021, 7, 1).getDay() + 7) % 7))
    return { wd, label: d.toLocaleDateString(locale, { weekday: 'narrow' }) }
  })

  const toggleWeekday = (wd) => {
    const cur = new Set(draft.recurrence.byWeekday || [])
    if (cur.has(wd)) cur.delete(wd); else cur.add(wd)
    setRec({ byWeekday: Array.from(cur).sort((a, b) => a - b) })
  }

  const endMode = draft.recurrence.count > 0 ? 'count' : (draft.recurrence.until ? 'until' : 'never')

  useNestedFocusTrap(dialogRef, true, () => !saving && onCancel())

  return (
    <div className="cal-modal-overlay" onClick={() => !saving && onCancel()}>
      <div ref={dialogRef} className="cal-editor" role="dialog" aria-modal="true" aria-label={isNew ? t('New event') : t('Edit event')} onClick={(e) => e.stopPropagation()}>
        <div className="cal-editor-topbar">
          <div className="cal-editor-title">{isNew ? t('New event') : t('Edit event')}</div>
          <div className="cal-editor-actions">
            <button className="cal-btn" onClick={onCancel} disabled={saving}>{t('Cancel')}</button>
            <button className="cal-btn cal-btn--primary" onClick={onSave} disabled={saving}>{saving ? t('Saving…') : t('Save')}</button>
          </div>
        </div>

        <div className="cal-editor-body">
          <input className="cal-input cal-title-input" aria-label={t('Title')} placeholder={t('Add a title')} value={draft.title} data-dialog-autofocus
            onChange={(e) => set({ title: e.target.value })} />

          <div className="cal-form-row2">
            <label className="cal-labeled">
              <span>{t('Calendar')}</span>
              <select className="cal-select" disabled={occurrenceOnly} value={draft.calendarId ?? ''} onChange={(e) => set({ calendarId: e.target.value ? Number(e.target.value) : null })}>
                {calendars.map((c) => <option key={c.calendarId} value={c.calendarId}>{c.name}</option>)}
              </select>
            </label>
            <label className="cal-labeled">
              <span>{t('Status')}</span>
              <select className="cal-select" value={draft.status || 'confirmed'} onChange={(e) => set({ status: e.target.value })}>
                <option value="confirmed">{t('Busy')}</option>
                <option value="tentative">{t('Tentative')}</option>
                <option value="cancelled">{t('Cancelled')}</option>
              </select>
            </label>
          </div>

          <div className="cal-form-row2">
            <label className="cal-labeled">
              <span>{t('Event color')}</span>
              <input className="cal-color-input" type="color"
                value={colorInputValue(draft.color || calendars.find((c) => c.calendarId === draft.calendarId)?.color)}
                onChange={(e) => set({ color: e.target.value })} />
            </label>
            {draft.color && (
              <button type="button" className="cal-btn" onClick={() => set({ color: '' })}>
                {t('Use calendar color')}
              </button>
            )}
          </div>

          <label className="cal-check">
            <input type="checkbox" checked={draft.allDay} onChange={(e) => toggleAllDay(e.target.checked)} />
            <span>{t('All day')}</span>
          </label>

          <div className="cal-form-row2">
            <div className="cal-labeled" role="group" aria-label={t('Starts')}>
              <span>{t('Starts')}</span>
              <div className="cal-datetime">
                <input className="cal-input" type="date" aria-label={t('Date')} value={start.date} onChange={(e) => applyStart(e.target.value, start.time)} />
                {!draft.allDay && <input className="cal-input" type="time" aria-label={t('Time')} value={start.time} onChange={(e) => applyStart(start.date, e.target.value)} />}
              </div>
            </div>
            <div className="cal-labeled" role="group" aria-label={t('Ends')}>
              <span>{t('Ends')}</span>
              <div className="cal-datetime">
                <input className="cal-input" type="date" aria-label={t('Date')} value={end.date} onChange={(e) => applyEnd(e.target.value, end.time)} />
                {!draft.allDay && <input className="cal-input" type="time" aria-label={t('Time')} value={end.time} onChange={(e) => applyEnd(end.date, e.target.value)} />}
              </div>
            </div>
          </div>

          {!draft.allDay && (
            <label className="cal-labeled">
              <span>{t('Time zone')}</span>
              <select className="cal-select" value={draft.timeZone}
                onChange={(event) => set({ timeZone: event.target.value, endTimeZone: '' })}>
                <option value="">{t('Floating local time')}</option>
                {draft.timeZone && !CALENDAR_ZONES.includes(draft.timeZone) && <option value={draft.timeZone}>{draft.timeZone}</option>}
                {CALENDAR_ZONES.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
              </select>
            </label>
          )}

          <label className="cal-labeled">
            <span>{t('Location')}</span>
            <input className="cal-input" placeholder={t('Add a location')} value={draft.location} onChange={(e) => set({ location: e.target.value })} />
          </label>

          {/* Recurrence */}
          {!occurrenceOnly && (
            <div className="cal-form-section">
              <div className="cal-form-section-title">{t('Repeat')}</div>
              <div className="cal-form-row2">
                <label className="cal-labeled">
                  <span>{t('Frequency')}</span>
                  <select className="cal-select" value={draft.recurrence.freq} onChange={(e) => setRec({ freq: e.target.value })}>
                    <option value="none">{t('Does not repeat')}</option>
                    <option value="daily">{t('Daily')}</option>
                    <option value="weekly">{t('Weekly')}</option>
                    <option value="monthly">{t('Monthly')}</option>
                    <option value="yearly">{t('Yearly')}</option>
                  </select>
                </label>
                {draft.recurrence.freq !== 'none' && (
                  <label className="cal-labeled">
                    <span>{t('Every')}</span>
                    <input className="cal-input" type="number" min="1" value={draft.recurrence.interval}
                      onChange={(e) => setRec({ interval: Math.max(1, Number(e.target.value) || 1) })} />
                  </label>
                )}
              </div>

              {draft.recurrence.freq === 'weekly' && (
                <div className="cal-weekday-row">
                  {weekdays.map(({ wd, label }) => (
                    <button key={wd} type="button" className={`cal-weekday ${draft.recurrence.byWeekday?.includes(wd) ? 'on' : ''}`} onClick={() => toggleWeekday(wd)}>{label}</button>
                  ))}
                </div>
              )}

              {draft.recurrence.freq !== 'none' && (
                <div className="cal-form-row2">
                  <label className="cal-labeled">
                    <span>{t('Ends')}</span>
                    <select className="cal-select" value={endMode}
                      onChange={(e) => {
                        const m = e.target.value
                        if (m === 'never') setRec({ until: '', count: 0 })
                        else if (m === 'until') setRec({ count: 0, until: formatIsoLocalDate(addMonths(parseIsoLocal(draft.start) || new Date(), 3)) })
                        else setRec({ until: '', count: 10 })
                      }}>
                      <option value="never">{t('Never')}</option>
                      <option value="until">{t('On date')}</option>
                      <option value="count">{t('After N times')}</option>
                    </select>
                  </label>
                  {endMode === 'until' && (
                    <label className="cal-labeled">
                      <span>{t('Until')}</span>
                      <input className="cal-input" type="date" value={draft.recurrence.until} onChange={(e) => setRec({ until: e.target.value })} />
                    </label>
                  )}
                  {endMode === 'count' && (
                    <label className="cal-labeled">
                      <span>{t('Occurrences')}</span>
                      <input className="cal-input" type="number" min="1" value={draft.recurrence.count} onChange={(e) => setRec({ count: Math.max(1, Number(e.target.value) || 1) })} />
                    </label>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Reminders */}
          <label className="cal-labeled">
            <span>{t('Reminder')}</span>
            <ReminderPicker reminders={draft.reminders} onChange={(r) => set({ reminders: r })} t={t} />
          </label>

          {/* Attendees */}
          <div className="cal-form-section">
            <div className="cal-form-section-title">{t('Attendees')}</div>
            <AttendeeEditor attendees={draft.attendees} onChange={(a) => set({ attendees: a })} t={t} />
          </div>

          <label className="cal-labeled">
            <span>{t('Description')}</span>
            <textarea className="cal-textarea" rows={4} placeholder={t('Add notes')} value={draft.description} onChange={(e) => set({ description: e.target.value })} />
          </label>
        </div>

        {onDelete && (
          <div className="cal-editor-footer">
            <button className="cal-btn cal-btn--danger" onClick={onDelete}>{t('Delete event')}</button>
          </div>
        )}
      </div>
    </div>
  )
}

function reminderLabel(m, t) {
  if (m === 0) return t('At time of event')
  if (m < 60) return t('{{n}} min before', { n: m })
  if (m < 1440) return t('{{n}} h before', { n: m / 60 })
  return t('{{n}} day before', { n: m / 1440 })
}

function ReminderPicker({ reminders, onChange, t }) {
  const active = new Set(reminders || [])
  return (
    <div className="cal-reminder-row">
      {REMINDER_OPTIONS.map((m) => (
        <button key={m} type="button" className={`cal-reminder-chip ${active.has(m) ? 'on' : ''}`}
          onClick={() => {
            const next = new Set(active)
            if (next.has(m)) next.delete(m); else next.add(m)
            onChange(Array.from(next).sort((a, b) => a - b))
          }}>
          {reminderLabel(m, t)}
        </button>
      ))}
    </div>
  )
}

function AttendeeEditor({ attendees, onChange, t }) {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const add = () => {
    const e = email.trim()
    if (!e) return
    onChange([...(attendees || []), { name: name.trim(), email: e, status: '' }])
    setName(''); setEmail('')
  }
  return (
    <div className="cal-attendees">
      {(attendees || []).map((a, i) => (
        <div key={i} className="cal-attendee">
          <span className="cal-attendee-info">{a.name ? `${a.name} · ` : ''}{a.email}</span>
          <button type="button" className="cal-icon-btn" aria-label={t('Remove')} onClick={() => onChange(attendees.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      <div className="cal-attendee-add">
        <input className="cal-input" placeholder={t('Name')} value={name} onChange={(e) => setName(e.target.value)} />
        <input className="cal-input" placeholder={t('Email')} type="email" value={email} onChange={(e) => setEmail(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add() } }} />
        <button type="button" className="cal-add-btn" aria-label={t('Add attendee')} onClick={add} disabled={!email.trim()}>＋</button>
      </div>
    </div>
  )
}

// ─────────────────────────── shared bits ───────────────────────────

function InlineNameInput({ initial = '', placeholder, onSubmit, onCancel }) {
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
    <input ref={ref} className="cal-name-input" value={value} placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(() => onSubmit(value))
        else if (e.key === 'Escape') finish(onCancel)
      }}
      onBlur={() => finish(() => onSubmit(value))} />
  )
}

function ColorDot({ color, onPick }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <span className="cal-colordot-wrap" onClick={(e) => e.preventDefault()}>
      <button type="button" className="cal-colordot" style={{ background: color }} aria-label={t('Change color')} title={t('Change color')} aria-expanded={open} onClick={(e) => { e.preventDefault(); setOpen((o) => !o) }} />
      {open && (
        <span className="cal-colorpop" onMouseLeave={() => setOpen(false)}>
          {CALENDAR_COLORS.map((c) => (
            <button key={c} type="button" className="cal-colorpop-swatch" aria-label={c} style={{ background: c }}
              onClick={(e) => { e.preventDefault(); onPick(clampColor(c)); setOpen(false) }} />
          ))}
        </span>
      )}
    </span>
  )
}
