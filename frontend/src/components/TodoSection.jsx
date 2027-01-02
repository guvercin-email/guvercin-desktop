import { loadGoogleSyncAccess } from './accountProvider.js'
import { useNestedFocusTrap } from '../pages/settings/settingsShared.jsx'
import { useToasts } from '../utils/useToasts.js'
import { confirmDialog } from '../utils/dialog.js'
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isRtlLanguage } from '../i18n.js'
import { formatIsoLocalDate, formatIsoLocalDateTime, parseIsoLocal } from '../utils/calendarApi.js'
import { requestNewEvent, subscribeNewTask } from '../utils/crossLinks.js'
import { useOfflineSync } from '../context/OfflineSyncContext.jsx'
import { notifyReminder } from '../utils/notifications.js'
import { getNotificationSettings, isWithinQuietHours } from '../utils/notificationSettings.js'
import {
  caldavGetConfig, caldavSetConfig, caldavStatus, caldavSyncTasks, clearCompleted, completedTaskIds,
  createTask, createTaskList, deleteTask, deleteTaskList, emptyTask, fetchTaskLists,
  fetchTasks, getTasksBackend, googleSyncTasks, googleTasksAccess, normalizeTask,
  reorderTask, setTasksBackend, updateTask, updateTaskList,
} from '../utils/todoApi.js'
import { googleReconnect } from '../utils/calendarApi.js'
import { formatNaturalDatePreview, parseNaturalDate, toIsoLocal } from '../utils/naturalDateParser.js'
import { DavAccountModal, SyncChoiceModal, syncLabel } from './SyncSetup.jsx'
import EmptyState from './common/EmptyState.jsx'
import TaskKanbanBoard from './TaskKanbanBoard.jsx'
import './TodoSection.css'

const LIST_COLORS = [
  '#246bce', '#2e7d32', '#c2185b', '#6a1b9a', '#00838f',
  '#d84315', '#455a64', '#b8860b', '#7cb342', '#e53935',
]
const PRIORITIES = ['none', 'low', 'medium', 'high']
const PRIORITY_COLOR = { none: 'transparent', low: 'var(--c-success-text)', medium: 'var(--c-warning-text)', high: 'var(--c-danger-text)' }
// Static keys so the i18n scanner (and translators) see every priority label.
const priorityLabel = (t, priority) => ({
  none: t('None'),
  low: t('Low'),
  medium: t('Medium'),
  high: t('High'),
}[priority] ?? priority)
const icon = (name) => <img src={`/img/icons/${name}.svg`} className="svg-icon-inline" alt="" />

// Minimal 16px line glyphs drawn with currentColor, so they follow the theme
// (and the gold accent) instead of rendering as platform emoji.
const GLYPHS = {
  inbox: (
    <>
      <path d="M2.5 9h3l1 2h3l1-2h3" />
      <path d="M4.4 3.5h7.2l1.9 5.5v3.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V9l1.9-5.5Z" />
    </>
  ),
  today: (
    <>
      <rect x="2.5" y="3.5" width="11" height="10" rx="2" />
      <path d="M2.5 6.5h11M5.5 2v2.5M10.5 2v2.5" />
      <circle cx="8" cy="10" r="1.25" fill="currentColor" stroke="none" />
    </>
  ),
  star: <path d="m8 2 1.8 3.7 4 .6-2.9 2.8.7 4L8 11.2l-3.6 1.9.7-4-2.9-2.8 4-.6L8 2Z" />,
  check: <path d="m4 8.4 2.6 2.6L12 5.3" />,
  checkCircle: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="m5.4 8.2 1.8 1.8 3.5-3.7" />
    </>
  ),
  note: (
    <>
      <path d="M4.5 2.5h5l2.5 2.5v8a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5Z" />
      <path d="M6 8h4M6 10.5h3" />
    </>
  ),
  subtasks: (
    <>
      <path d="m2.5 4.5 1.2 1.2 2-2.2M8 4.5h5.5M8 11.5h5.5" />
      <rect x="2.5" y="9.5" width="3.5" height="3.5" rx="1" />
    </>
  ),
  chevron: <path d="m6 3.5 4.5 4.5L6 12.5" />,
  pencil: <path d="m10.5 3 2.5 2.5-7.5 7.5H3v-2.5L10.5 3Z" />,
  close: <path d="m4.5 4.5 7 7m0-7-7 7" />,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  up: <path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7" />,
  down: <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />,
  mail: (
    <>
      <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" />
      <path d="m3 4.5 5 4 5-4" />
    </>
  ),
  repeat: (
    <>
      <path d="M3 7.5V7a2.5 2.5 0 0 1 2.5-2.5h7m0 0-2-2m2 2-2 2" />
      <path d="M13 8.5V9a2.5 2.5 0 0 1-2.5 2.5h-7m0 0 2 2m-2-2 2-2" />
    </>
  ),
}

function Glyph({ name, size = 16, filled = false, className = '' }) {
  return (
    <svg
      className={`td-glyph ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {GLYPHS[name]}
    </svg>
  )
}

const startOfDay = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x }
const sameDay = (a, b) => a && b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

function bucketOf(task) {
  if (task.card.completed) return 'completed'
  const due = parseIsoLocal(task.card.due)
  if (!due) return 'none'
  const d = startOfDay(due)
  const today = startOfDay(new Date())
  if (d < today || (task.card.hasDueTime && due < new Date())) return 'overdue'
  if (sameDay(d, today)) return 'today'
  return 'upcoming'
}

function dueLabel(task, locale, t) {
  const due = parseIsoLocal(task.card.due)
  if (!due) return ''
  const d = startOfDay(due)
  const today = startOfDay(new Date())
  let base
  if (sameDay(d, today)) base = t('Today')
  else if (sameDay(d, addDays(today, 1))) base = t('Tomorrow')
  else if (sameDay(d, addDays(today, -1))) base = t('Yesterday')
  else base = due.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: d.getFullYear() !== today.getFullYear() ? 'numeric' : undefined })
  if (task.card.hasDueTime) base += ` ${due.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}`
  return base
}

function compareDue(a, b) {
  const first = parseIsoLocal(a.card.due)?.getTime() ?? Infinity
  const second = parseIsoLocal(b.card.due)?.getTime() ?? Infinity
  return first - second || a.id - b.id
}

const TASK_SORTERS = {
  due: compareDue,
  priority: (a, b) => PRIORITIES.indexOf(b.card.priority) - PRIORITIES.indexOf(a.card.priority) || compareDue(a, b),
  created: (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || b.id - a.id,
}

// Focus tabs over the open tasks: everything, due today (or overdue), or due later.
const FOCUS_FILTERS = ['all', 'today', 'upcoming']
function matchesFocus(task, focus) {
  if (focus === 'all') return true
  if (task.card.completed) return false
  const bucket = bucketOf(task)
  return focus === 'today' ? bucket === 'overdue' || bucket === 'today' : bucket === 'upcoming'
}

// The Mail → Task link travels as optional `source_*` fields, on the card or
// on the row, in either spelling.
function taskField(rec, ...keys) {
  for (const key of keys) {
    const value = rec?.card?.[key] ?? rec?.[key]
    if (value != null && String(value).trim()) return String(value).trim()
  }
  return ''
}
function taskSourceOf(rec) {
  const subject = taskField(rec, 'source_subject', 'sourceSubject')
  const uid = taskField(rec, 'source_uid', 'sourceUid')
  if (!subject && !uid) return null
  return { subject, uid, from: taskField(rec, 'source_from', 'sourceFrom') }
}
// `recurrence` is 'daily' | 'weekly' | 'monthly' | 'yearly', an RRULE, or an
// event-style `{ freq }` object.
function taskRecurrenceOf(rec) {
  const value = rec?.card?.recurrence ?? rec?.recurrence
  if (!value) return ''
  const text = typeof value === 'string' ? value : String(value.freq || '')
  const freq = (text.match(/FREQ=([a-z]+)/i)?.[1] || text).trim().toLowerCase()
  return freq && freq !== 'none' ? freq : ''
}
function recurrenceLabel(freq, t) {
  return { daily: t('Daily'), weekly: t('Weekly'), monthly: t('Monthly'), yearly: t('Yearly') }[freq] || t('Repeat')
}

function readStorage(key) {
  try { return globalThis.localStorage?.getItem(key) ?? null } catch { return null }
}
function writeStorage(key, value) {
  try { globalThis.localStorage?.setItem(key, value) } catch { /* ignore storage errors */ }
}

export default function TodoSection({ accountId, toolbarStyle = 'icon_text_small', searchQuery }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language || 'en'
  const rtl = isRtlLanguage(locale)
  const { networkOnline } = useOfflineSync()

  const [lists, setLists] = useState([])
  const [counts, setCounts] = useState({ total: 0, today: 0, starred: 0 })
  const [tasks, setTasks] = useState([])
  const [loading, setLoading] = useState(false)
  const [view, setView] = useState({ kind: 'all', listId: null })
  const [searchState, setSearchState] = useState({ query: searchQuery, cleared: false })
  if (searchState.query !== searchQuery) setSearchState({ query: searchQuery, cleared: false })
  const search = searchState.query === searchQuery && searchState.cleared ? '' : searchQuery || ''
  const [draft, setDraft] = useState(null)
  const [draftId, setDraftId] = useState(null)
  const [saving, setSaving] = useState(false)
  const [showCompleted, setShowCompleted] = useState(false)
  const [focus, setFocus] = useState('all')
  const [quick, setQuick] = useState({ text: '', parsed: null })
  const [quickSaving, setQuickSaving] = useState(false)
  const quickBusyRef = useRef(false)
  const quickPreviewId = useId()
  const [creatingList, setCreatingList] = useState(false)
  const [renamingId, setRenamingId] = useState(null)
  // Tasks sync backend: '', 'google', 'caldav' (VTODO) or 'local' (single-choice).
  const [backend, setBackend] = useState('')
  const [googleGmail, setGoogleGmail] = useState(false) // account is a Google account
  const [googleGranted, setGoogleGranted] = useState(false) // token actually grants Tasks
  const [caldavAvailable, setCaldavAvailable] = useState(false)
  const [caldavOpen, setCaldavOpen] = useState(false)
  const [cloudOpen, setCloudOpen] = useState(false) // choice modal (onboarding + settings)
  const [reconnecting, setReconnecting] = useState(false)
  const { toasts, pushToast, dismissToast } = useToasts(3000)
  const syncBusy = useRef(false)
  const syncTimerRef = useRef(null)
  const firedReminders = useRef(new Set())
  const reminderTimers = useRef([])
  const accountIdRef = useRef(accountId)
  const listsReqIdRef = useRef(0)
  const tasksReqIdRef = useRef(0)

  useEffect(() => {
    accountIdRef.current = accountId
    listsReqIdRef.current += 1
    tasksReqIdRef.current += 1
    firedReminders.current.clear()
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    setLists([])
    setTasks([])
    setCounts({ total: 0, today: 0, starred: 0 })
    setView({ kind: 'all', listId: null })
    setFocus('all')
    setQuick({ text: '', parsed: null })
    setDraft(null)
    setDraftId(null)
    setCreatingList(false)
    setRenamingId(null)
    setCloudOpen(false)
    setCaldavOpen(false)
  }, [accountId])

  const reloadLists = useCallback(async () => {
    if (!accountId) return
    const reqId = ++listsReqIdRef.current
    try {
      const data = await fetchTaskLists(accountId)
      if (reqId !== listsReqIdRef.current || accountIdRef.current !== accountId) return
      setLists(data.lists || [])
      setCounts({ total: data.total || 0, today: data.today || 0, starred: data.starred || 0 })
    } catch { /* non-fatal */ }
  }, [accountId])

  // `silent` skips the loading spinner — used by the background auto-refresh so
  // it doesn't flicker the UI every few seconds.
  const reload = useCallback(async ({ silent = false } = {}) => {
    if (!accountId) return
    const reqId = ++tasksReqIdRef.current
    if (!silent) setLoading(true)
    try {
      const list = view.kind === 'list' ? view.listId : null
      const rows = await fetchTasks(accountId, { list, search })
      if (reqId !== tasksReqIdRef.current || accountIdRef.current !== accountId) return
      setTasks((rows || []).map((r) => ({ ...r, card: normalizeTask(r.card) })))
    } catch (e) {
      if (reqId !== tasksReqIdRef.current || accountIdRef.current !== accountId) return
      if (!silent) pushToast(e.message || t('Could not load tasks.'), 'error')
    } finally {
      if (!silent && reqId === tasksReqIdRef.current) setLoading(false)
    }
  }, [accountId, view, search, pushToast, t])

  useEffect(() => { reloadLists() }, [reloadLists])
  useEffect(() => {
    const id = setTimeout(() => reload(), search ? 220 : 0)
    return () => clearTimeout(id)
  }, [reload, search])
  // Load the sync backend choice + backend availability for this account, then
  // silently adopt an already-working backend when nothing has been chosen yet.
  // Anything else leaves the choice unmade, so the toolbar offers "Set up sync".
  // Mirrors the Calendar tab; CalDAV tasks reuse the calendar's CalDAV account.
  useEffect(() => {
    if (!accountId) {
      setBackend(''); setGoogleGmail(false); setGoogleGranted(false); setCaldavAvailable(false)
      return undefined
    }
    const controller = new AbortController()
    const { signal } = controller
    ;(async () => {
      const [pref, access, caldav] = await Promise.all([
        getTasksBackend(accountId).catch(() => null),
        loadGoogleSyncAccess(accountId, googleTasksAccess, { signal, cache: 'no-store' }).catch(() => null),
        caldavStatus(accountId).catch(() => ({ available: false })),
      ])
      if (signal.aborted) return
      const chosen = pref?.backend === 'google' && access?.gmail === false ? '' : (pref?.backend || '')
      setBackend(chosen)
      setGoogleGmail(!!access?.gmail)
      setGoogleGranted(Boolean(access?.gmail && access.granted))
      setCaldavAvailable(!!caldav.available)
      if (chosen || !pref || !access) return
      if (access.gmail && access.granted) {
        setTasksBackend(accountId, 'google').catch((err) => console.warn('[TodoSection] Backend preference update failed:', err)); setBackend('google')
      } else if (caldav.available) {
        setTasksBackend(accountId, 'caldav').catch((err) => console.warn('[TodoSection] Backend preference update failed:', err)); setBackend('caldav')
      }
    })()
    return () => controller.abort()
  }, [accountId])

  const refreshAll = useCallback(async (opts) => { await Promise.all([reload(opts), reloadLists()]) }, [reload, reloadLists])

  // Keep the list fresh without any manual "refresh": re-fetch quietly every 5s
  // while the page is open (on top of the immediate refresh each action does).
  const refreshAllRef = useRef(refreshAll)
  useEffect(() => { refreshAllRef.current = refreshAll }, [refreshAll])
  useEffect(() => {
    if (!accountId) return undefined
    const id = setInterval(() => { if (!document.hidden) refreshAllRef.current({ silent: true }) }, 30000)
    return () => clearInterval(id)
  }, [accountId])

  // ── Two-way sync (always on for the chosen backend, no button) ──
  // Runs quietly in the background: on every change (debounced), periodically, and
  // as soon as a backend becomes available. Only the single chosen backend syncs;
  // 'local' (or an unmade choice) syncs nothing.
  const syncEnabled = (backend === 'google' && googleGranted) || (backend === 'caldav' && caldavAvailable)
  const runSyncRef = useRef(async () => {})
  runSyncRef.current = async () => {
    // Cloud sync only runs while online — no point hammering Google/CalDAV with
    // failing requests offline. The local view keeps refreshing regardless.
    if (!syncEnabled || !networkOnline || syncBusy.current) return
    syncBusy.current = true
    try {
      if (backend === 'google') await googleSyncTasks(accountId)
      else await caldavSyncTasks(accountId)
      await refreshAll({ silent: true })
    } catch { /* transient network / auth issues are non-fatal */ } finally {
      syncBusy.current = false
    }
  }

  const syncSoon = useCallback(() => {
    if (!syncEnabled) return
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current)
    syncTimerRef.current = setTimeout(() => runSyncRef.current(), 1200)
  }, [syncEnabled])
  useEffect(() => () => { if (syncTimerRef.current) clearTimeout(syncTimerRef.current) }, [])

  useEffect(() => {
    if (!syncEnabled || !networkOnline) return undefined
    runSyncRef.current()
    const id = setInterval(() => { if (!document.hidden) runSyncRef.current() }, 30000)
    return () => clearInterval(id)
  }, [syncEnabled, networkOnline])

  // ── Sync-choice handlers (shared by onboarding + settings) ──
  const chooseGoogle = useCallback(async () => {
    if (reconnecting) return
    setReconnecting(true)
    try {
      await googleReconnect(accountId, (p) => {
        if (p === 'pending') pushToast(t('Complete sign-in in your browser, then return here…'), 'info')
      })
      await setTasksBackend(accountId, 'google').catch((err) => console.warn('[TodoSection] Backend preference update failed:', err))
      if (accountIdRef.current !== accountId) return
      setBackend('google'); setGoogleGranted(true); setGoogleGmail(true)
      setCloudOpen(false)
      pushToast(t('Connected to Google Tasks.'), 'info')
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
    await setTasksBackend(accountId, 'local').catch((err) => console.warn('[TodoSection] Backend preference update failed:', err))
    if (accountIdRef.current !== accountId) return
    setBackend('local'); setCloudOpen(false)
    pushToast(t('Tasks will stay on this device only.'), 'info')
  }, [accountId, pushToast, t])

  // The CalDAV form and the API talk in the same shapes; bind the account id here so
  // the shared modal stays store-agnostic. This is the *same* CalDAV account the
  // Calendar tab configures — connecting here also connects the calendar.
  const caldavGet = useCallback(() => caldavGetConfig(accountId), [accountId])
  const caldavSet = useCallback((payload) => caldavSetConfig(accountId, payload), [accountId])
  const describeCaldav = useCallback((res) => {
    const n = res && typeof res.taskLists === 'number' ? res.taskLists : null
    return n != null
      ? t('Connected — {{count}} task list(s) found.', { count: n })
      : t('CalDAV connected.')
  }, [t])

  // ── Due-date reminders: fire an in-app toast + OS notification as tasks come
  // due (mirrors the calendar). Timed tasks fire at their due time; date-only
  // tasks fire at 09:00 that day. Only upcoming, not-yet-fired, non-completed
  // tasks within a 12h horizon are scheduled. ──
  useEffect(() => {
    reminderTimers.current.forEach((tm) => clearTimeout(tm))
    reminderTimers.current = []
    const now = Date.now()
    const HORIZON = 12 * 60 * 60 * 1000
    for (const task of tasks) {
      if (task.card.completed) continue
      const due = parseIsoLocal(task.card.due)
      if (!due) continue
      let fireAt
      if (task.card.hasDueTime) {
        fireAt = due.getTime()
      } else {
        const d = startOfDay(due); d.setHours(9, 0, 0, 0); fireAt = d.getTime()
      }
      const key = `${task.id}:${fireAt}`
      if (fireAt <= now || fireAt - now > HORIZON || firedReminders.current.has(key)) continue
      const tm = setTimeout(() => {
        firedReminders.current.add(key)
        const label = task.card.title || t('(untitled task)')
        pushToast(`⏰ ${label}`, 'info')
        const prefs = getNotificationSettings(accountId)
        if (prefs.enabled && !isWithinQuietHours(prefs)) {
          notifyReminder({
            kind: 'todo',
            id: task.id,
            title: t('Task due'),
            body: label,
            sound: prefs.soundMode === 'default',
          })
        }
      }, fireAt - now)
      reminderTimers.current.push(tm)
    }
    return () => { reminderTimers.current.forEach((tm) => clearTimeout(tm)) }
  }, [tasks, t, accountId, pushToast])

  const defaultListId = useMemo(() => {
    const def = lists.find((l) => l.isDefault) || lists[0]
    return def ? def.listId : null
  }, [lists])

  const activeListId = view.kind === 'list' ? view.listId : defaultListId

  // Apply the smart-view filter, then the focus tab, on top of the fetched rows.
  // The Today view is already focused, so it ignores the tabs.
  const showFocusTabs = view.kind !== 'today'
  const activeFocus = showFocusTabs ? focus : 'all'
  const filtered = useMemo(() => {
    let rows = tasks
    if (view.kind === 'today') rows = rows.filter((x) => !x.card.completed && ['overdue', 'today'].includes(bucketOf(x)))
    else if (view.kind === 'important') rows = rows.filter((x) => x.card.starred)
    return activeFocus === 'all' ? rows : rows.filter((x) => matchesFocus(x, activeFocus))
  }, [tasks, view, activeFocus])

  const [sortOrder, setSortOrder] = useState(() => {
    const saved = readStorage('task_order')
    return saved === 'manual' || Object.hasOwn(TASK_SORTERS, saved) ? saved : 'due'
  })
  const [layout, setLayout] = useState(() => (readStorage('task_layout') === 'board' ? 'board' : 'list'))
  const draggedTask = useRef(null)
  const canReorder = sortOrder === 'manual' && view.kind === 'list' && !search
  const effectiveSort = sortOrder === 'manual' ? 'due' : sortOrder
  const active = useMemo(() => filtered.filter((x) => !x.card.completed), [filtered])
  const completed = useMemo(() => filtered.filter((x) => x.card.completed).sort(TASK_SORTERS[effectiveSort]), [filtered, effectiveSort])

  const buckets = useMemo(() => {
    if (canReorder) {
      const items = [...active].sort((a, b) => a.position - b.position || a.id - b.id)
      return items.length ? [{ key: 'manual', items }] : []
    }
    const items = [...active].sort(TASK_SORTERS[effectiveSort])
    if (effectiveSort !== 'due') return items.length ? [{ key: effectiveSort, items }] : []

    const order = ['overdue', 'today', 'upcoming', 'none']
    const map = { overdue: [], today: [], upcoming: [], none: [] }
    for (const task of items) map[bucketOf(task)]?.push(task)
    return order.map((key) => ({ key, items: map[key] })).filter((b) => b.items.length)
  }, [active, canReorder, effectiveSort])

  const moveTask = async (source, target, after = false) => {
    if (!canReorder || source === target) return
    try {
      await reorderTask(accountId, view.listId, source, target, after)
      await reload({ silent: true })
    } catch (error) {
      pushToast(error.message || t('Could not reorder tasks.'), 'error')
    }
  }

  const bucketTitle = (key) => ({
    manual: t('Manual order'), priority: t('Priority'), created: t('Created'), overdue: t('Overdue'), today: t('Today'), upcoming: t('Upcoming'), none: t('No date'),
  }[key] || key)

  // ── Task ops ──
  const openEditor = useCallback((rec) => { setDraft(normalizeTask(rec.card)); setDraftId(rec.id) }, [])
  const openNew = useCallback(() => {
    const card = emptyTask()
    card.listId = activeListId
    if (view.kind === 'today' || activeFocus === 'today') card.due = formatIsoLocalDate(new Date())
    if (view.kind === 'important') card.starred = true
    setDraft(card); setDraftId(null)
  }, [activeListId, view, activeFocus])

  // ── Quick add: "Send report Fri 14:00" / "Raporu gönder yarın 09:30" ──
  const updateQuick = useCallback((text) => {
    setQuick({ text, parsed: text.trim() ? parseNaturalDate(text, { now: new Date(), locale }) : null })
  }, [locale])

  const submitQuickAdd = useCallback(async () => {
    const text = quick.text.trim()
    if (!text || quickBusyRef.current) return
    const parsed = parseNaturalDate(text, { now: new Date(), locale })
    const title = parsed.startDate ? parsed.title : text
    if (!title) { pushToast(t('Give the task a title.'), 'error'); return }
    const card = emptyTask()
    card.title = title
    card.listId = activeListId
    if (view.kind === 'important') card.starred = true
    if (parsed.startDate) {
      card.due = toIsoLocal(parsed.startDate, parsed.hasTime)
      card.hasDueTime = parsed.hasTime
    } else if (view.kind === 'today' || activeFocus === 'today') {
      card.due = formatIsoLocalDate(new Date())
    }
    quickBusyRef.current = true
    setQuickSaving(true)
    try {
      await createTask(accountId, card)
      if (accountIdRef.current !== accountId) return
      setQuick({ text: '', parsed: null })
      pushToast(t('Task added'))
      await refreshAll()
      syncSoon()
    } catch (e) {
      pushToast(e.message || t('Save failed'), 'error')
    } finally {
      quickBusyRef.current = false
      setQuickSaving(false)
    }
  }, [quick.text, locale, activeListId, view, activeFocus, accountId, refreshAll, syncSoon, pushToast, t])

  // Other workspaces (Contacts, Mail, Calendar) can ask us to open a pre-filled
  // new task via crossLinks.requestNewTask.
  useEffect(() => subscribeNewTask((prefill) => {
    const card = emptyTask()
    Object.assign(card, prefill)
    if (card.listId == null) card.listId = activeListId
    setDraft(normalizeTask(card))
    setDraftId(null)
  }), [activeListId])

  // Turn a task into a calendar event (on its due date, or today).
  const addTaskToCalendar = useCallback((card) => {
    const due = parseIsoLocal(card.due) || new Date()
    requestNewEvent({
      title: card.title,
      description: card.notes || '',
      allDay: !card.hasDueTime,
      start: card.hasDueTime ? formatIsoLocalDateTime(due) : formatIsoLocalDate(due),
      end: card.hasDueTime ? formatIsoLocalDateTime(new Date(due.getTime() + 3600000)) : formatIsoLocalDate(due),
    })
  }, [])

  const handleSave = useCallback(async () => {
    if (!draft) return
    if (!draft.title.trim()) { pushToast(t('Give the task a title.'), 'error'); return }
    setSaving(true)
    try {
      if (draftId) { await updateTask(accountId, draftId, draft); pushToast(t('Task saved')) }
      else { await createTask(accountId, draft); pushToast(t('Task added')) }
      await refreshAll()
      syncSoon()
      setDraft(null); setDraftId(null)
    } catch (e) {
      pushToast(e.message || t('Save failed'), 'error')
    } finally {
      setSaving(false)
    }
  }, [accountId, draft, draftId, refreshAll, syncSoon, pushToast, t])

  const handleDelete = useCallback(async (rec) => {
    const id = rec ? rec.id : draftId
    if (!id) return
    if (!await confirmDialog(t('Delete this task?'))) return
    try {
      await deleteTask(accountId, id)
      setDraft(null); setDraftId(null)
      await refreshAll()
      syncSoon()
      pushToast(t('Task deleted'))
    } catch (e) {
      pushToast(e.message || t('Could not delete the task.'), 'error')
    }
  }, [accountId, draftId, refreshAll, syncSoon, pushToast, t])

  const toggleComplete = useCallback(async (rec) => {
    const next = !rec.card.completed
    setTasks((prev) => prev.map((x) => (x.id === rec.id ? { ...x, card: { ...x.card, completed: next } } : x)))
    try {
      await updateTask(accountId, rec.id, { ...normalizeTask(rec.card), completed: next })
      reloadLists()
      syncSoon()
    } catch (e) {
      pushToast(e.message || t('Could not save the change.'), 'error')
      reload()
    }
  }, [accountId, reloadLists, reload, syncSoon, pushToast, t])

  const toggleStar = useCallback(async (rec) => {
    const next = !rec.card.starred
    setTasks((prev) => prev.map((x) => (x.id === rec.id ? { ...x, card: { ...x.card, starred: next } } : x)))
    try {
      await updateTask(accountId, rec.id, { ...normalizeTask(rec.card), starred: next })
      reloadLists()
      syncSoon()
    } catch (e) {
      pushToast(e.message || t('Could not save the change.'), 'error')
      reload()
    }
  }, [accountId, reloadLists, reload, syncSoon, pushToast, t])

  const handleClearCompleted = useCallback(async () => {
    const taskIds = completedTaskIds(completed)
    if (!taskIds.length) return
    if (!await confirmDialog(t('Remove all completed tasks here?'))) return
    try {
      await clearCompleted(accountId, taskIds)
      await refreshAll()
      syncSoon()
      pushToast(t('Completed tasks removed'))
    } catch (e) {
      pushToast(e.message || t('Could not save the change.'), 'error')
    }
  }, [accountId, completed, refreshAll, syncSoon, pushToast, t])

  // ── List management ──
  const submitCreateList = useCallback(async (name) => {
    const trimmed = (name || '').trim()
    setCreatingList(false)
    if (!trimmed) return
    const used = new Set(lists.map((l) => l.color))
    const color = LIST_COLORS.find((c) => !used.has(c)) || LIST_COLORS[lists.length % LIST_COLORS.length]
    try {
      const l = await createTaskList(accountId, { name: trimmed, color })
      await reloadLists()
      syncSoon()
      setView({ kind: 'list', listId: l.listId })
    } catch (e) {
      pushToast(e.message || t('Could not create the list.'), 'error')
    }
  }, [accountId, lists, reloadLists, syncSoon, pushToast, t])

  const submitRenameList = useCallback(async (listId, name) => {
    const trimmed = (name || '').trim()
    setRenamingId(null)
    if (!trimmed) return
    try { await updateTaskList(accountId, listId, { name: trimmed }); await reloadLists(); syncSoon() }
    catch (e) { pushToast(e.message || t('Could not rename the list.'), 'error') }
  }, [accountId, reloadLists, syncSoon, pushToast, t])

  const recolorList = useCallback(async (list, color) => {
    setLists((prev) => prev.map((l) => (l.listId === list.listId ? { ...l, color } : l)))
    try { await updateTaskList(accountId, list.listId, { color }) }
    catch (e) { pushToast(e.message || t('Could not save the change.'), 'error'); reloadLists() }
  }, [accountId, pushToast, reloadLists, t])

  const handleDeleteList = useCallback(async (list) => {
    if (!await confirmDialog(t('Delete the list “{{name}}” and all its tasks?', { name: list.name }))) return
    try {
      await deleteTaskList(accountId, list.listId)
      if (view.kind === 'list' && view.listId === list.listId) setView({ kind: 'all', listId: null })
      await refreshAll()
      syncSoon()
      pushToast(t('List deleted'))
    } catch (e) {
      pushToast(e.message || t('Could not delete the list.'), 'error')
    }
  }, [accountId, view, refreshAll, syncSoon, pushToast, t])

  if (!accountId) {
    return <div className="td-root td-empty-account"><p>{t('Select an account to manage tasks.')}</p></div>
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

  const focusLabel = { all: t('All'), today: t('Today'), upcoming: t('Upcoming') }
  const quickPreview = quick.parsed?.startDate ? formatNaturalDatePreview(quick.parsed, locale) : ''

  const headerTitle = view.kind === 'all' ? t('All tasks')
    : view.kind === 'today' ? t('Today')
      : view.kind === 'important' ? t('Important')
        : (lists.find((l) => l.listId === view.listId)?.name || t('Tasks'))

  return (
    <div className="td-root">
      {/* Toolbar */}
      <div className={`db-submenu db-submenu--${tb} td-toolbar-bar`}>
        <ul>
          <li><button className="db-submenu-main-btn td-toolbar-primary" aria-label={t('New task')} onClick={openNew}>{btn(icon('plus'), t('New task'))}</button></li>
          <li><button className="db-submenu-main-btn" aria-label={t('New list')} onClick={() => setCreatingList(true)}>{btn(icon('label'), t('New list'))}</button></li>
          <li>
            <button className="db-submenu-main-btn" onClick={() => setCloudOpen(true)} aria-label={t('Tasks sync')} title={t('Tasks sync')}>
              {btn(icon('settings'), syncLabel(t, backend, 'CalDAV'))}
            </button>
          </li>
        </ul>
      </div>

      <div className="td-body">
        {/* Sidebar */}
        <nav className="td-lists-pane">
          <button className={`td-nav-item ${view.kind === 'all' ? 'active' : ''}`} onClick={() => setView({ kind: 'all', listId: null })}>
            <span className="td-nav-ic"><Glyph name="inbox" /></span>
            <span className="td-nav-label">{t('All tasks')}</span>
            <span className="td-nav-count">{counts.total}</span>
          </button>
          <button className={`td-nav-item ${view.kind === 'today' ? 'active' : ''}`} onClick={() => setView({ kind: 'today', listId: null })}>
            <span className="td-nav-ic td-nav-today"><Glyph name="today" /></span>
            <span className="td-nav-label">{t('Today')}</span>
            <span className="td-nav-count">{counts.today}</span>
          </button>
          <button className={`td-nav-item ${view.kind === 'important' ? 'active' : ''}`} onClick={() => setView({ kind: 'important', listId: null })}>
            <span className="td-nav-ic td-nav-star"><Glyph name="star" filled /></span>
            <span className="td-nav-label">{t('Important')}</span>
            <span className="td-nav-count">{counts.starred}</span>
          </button>

          <div className="td-nav-divider" />
          <div className="td-lists-head">
            <span>{t('Lists')}</span>
            <button className="td-icon-plus" title={t('New list')} aria-label={t('New list')} onClick={() => setCreatingList(true)}><Glyph name="plus" size={14} /></button>
          </div>

          {creatingList && <InlineNameInput placeholder={t('List name')} onSubmit={submitCreateList} onCancel={() => setCreatingList(false)} />}

          {lists.map((l) => (
            renamingId === l.listId ? (
              <InlineNameInput key={l.listId} initial={l.name} onSubmit={(name) => submitRenameList(l.listId, name)} onCancel={() => setRenamingId(null)} />
            ) : (
              <div key={l.listId} className={`td-nav-item td-list-row ${view.kind === 'list' && view.listId === l.listId ? 'active' : ''}`}>
                <ColorDot color={l.color} label={t('Change list color')} onPick={(c) => recolorList(l, c)} />
                <button type="button" className="td-list-row-main" onClick={() => setView({ kind: 'list', listId: l.listId })}>
                  <span className="td-nav-label">{l.name}</span>
                  <span className="td-nav-count">{l.count}</span>
                </button>
                <span className="td-list-row-actions">
                  <button title={t('Rename')} aria-label={t('Rename')} onClick={() => setRenamingId(l.listId)}><Glyph name="pencil" size={12} /></button>
                  {!l.isDefault && <button title={t('Delete list')} aria-label={t('Delete list')} onClick={() => handleDeleteList(l)}><Glyph name="close" size={12} /></button>}
                </span>
              </div>
            )
          ))}
        </nav>

        {/* Main */}
        <section className="td-main">
          <div className="td-main-head">
            <h2 className="td-main-title"><span className="td-main-title-text">{headerTitle}</span>{loading && <span className="td-loading">•••</span>}</h2>
            {showFocusTabs && (
              <div className="td-focus-tabs" role="group" aria-label={t('Filter')}>
                {FOCUS_FILTERS.map((key) => (
                  <button key={key} type="button" className={`td-focus-tab${activeFocus === key ? ' active' : ''}`}
                    aria-pressed={activeFocus === key} onClick={() => setFocus(key)}>
                    {focusLabel[key]}
                  </button>
                ))}
              </div>
            )}
            <div className="td-focus-tabs" role="group" aria-label={t('View')}>
              {[['list', t('List')], ['board', t('Board')]].map(([key, label]) => (
                <button key={key} type="button" className={`td-focus-tab${layout === key ? ' active' : ''}`}
                  aria-pressed={layout === key} onClick={() => {
                    setLayout(key)
                    writeStorage('task_layout', key)
                  }}>
                  {label}
                </button>
              ))}
            </div>
            {search && (
              <button type="button" className="td-btn td-btn--icon" aria-label={t('Clear search')} title={t('Clear search')}
                onClick={() => setSearchState({ query: searchQuery, cleared: true })}><Glyph name="close" size={14} /></button>
            )}
            {/* The board brings its own sort order. */}
            {layout === 'list' && <select className="td-select td-sort-select" aria-label={t('Sort tasks')}
              value={canReorder ? 'manual' : effectiveSort}
              onChange={(event) => {
                setSortOrder(event.target.value)
                writeStorage('task_order', event.target.value)
              }}>
              <option value="due">{t('Due date')}</option>
              <option value="priority">{t('Priority')}</option>
              <option value="created">{t('Created')}</option>
              {view.kind === 'list' && !search && <option value="manual">{t('Manual order')}</option>}
            </select>}
          </div>

          <div className="td-scroll">
            <div className="td-quickadd">
              <button type="button" className="td-quickadd-btn" aria-label={t('Add')} title={t('Add')}
                disabled={!quick.text.trim() || quickSaving} onClick={() => void submitQuickAdd()}>
                <Glyph name="plus" size={16} />
              </button>
              <input className="td-quickadd-input" aria-label={t('New task')} placeholder={t('Task title')}
                aria-describedby={quickPreview ? quickPreviewId : undefined}
                value={quick.text} dir="auto" enterKeyHint="done"
                onChange={(event) => updateQuick(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault()
                    if (!event.repeat) void submitQuickAdd()
                  } else if (event.key === 'Escape' && quick.text) {
                    event.preventDefault()
                    event.stopPropagation()
                    updateQuick('')
                  }
                }} />
              <span id={quickPreviewId} className={`td-quickadd-preview${quickPreview ? ' is-visible' : ''}`}
                role="status" aria-live="polite">
                {quickPreview && <><Glyph name="today" size={12} /><span>{quickPreview}</span></>}
              </span>
            </div>

            {layout === 'board' && (
              <TaskKanbanBoard accountId={accountId} tasks={filtered} onSelectTask={openEditor} onToggleComplete={toggleComplete} />
            )}

            {layout === 'list' && !loading && active.length === 0 && completed.length === 0 && (
              <EmptyState icon={<Glyph name="checkCircle" size={28} />} title={search || view.kind === 'today' || view.kind === 'important' || activeFocus !== 'all'
                ? t('No matching tasks.')
                : t('Nothing here yet. Use “New task” to add one.')} />
            )}

            {layout === 'list' && buckets.map((b) => (
              <div key={b.key} className="td-bucket">
                <div className={`td-bucket-head ${b.key}`}>{bucketTitle(b.key)} <span className="td-bucket-count">{b.items.length}</span></div>
                {b.items.map((rec, index) => (
                  <TaskRow key={rec.id} rec={rec} locale={locale} t={t} showList={view.kind !== 'list'} lists={lists}
                    dragProps={canReorder ? {
                      draggable: true,
                      onDragStart: (event) => {
                        draggedTask.current = rec.id
                        event.dataTransfer.effectAllowed = 'move'
                        event.dataTransfer.setData('application/x-guvercin-task', String(rec.id))
                      },
                      onDragOver: (event) => {
                        if (draggedTask.current != null && draggedTask.current !== rec.id) event.preventDefault()
                      },
                      onDrop: (event) => {
                        const source = draggedTask.current
                        if (source == null) return
                        event.preventDefault()
                        draggedTask.current = null
                        const row = event.currentTarget.getBoundingClientRect()
                        void moveTask(source, rec.id, event.clientY >= row.top + row.height / 2)
                      },
                      onDragEnd: () => { draggedTask.current = null },
                    } : undefined}
                    onMoveUp={canReorder && index > 0 ? () => moveTask(rec.id, b.items[index - 1].id) : undefined}
                    onMoveDown={canReorder && index + 1 < b.items.length ? () => moveTask(rec.id, b.items[index + 1].id, true) : undefined}
                    onToggle={() => toggleComplete(rec)} onStar={() => toggleStar(rec)} onOpen={() => openEditor(rec)} />
                ))}
              </div>
            ))}

            {layout === 'list' && completed.length > 0 && (
              <div className="td-bucket td-completed">
                <div className="td-bucket-head">
                  <button type="button" className="td-completed-head" aria-expanded={showCompleted} onClick={() => setShowCompleted((s) => !s)}>
                    <Glyph name="chevron" size={12} className={`td-disclosure${showCompleted ? ' is-open' : ''}${rtl ? ' is-rtl' : ''}`} />
                    <span>{t('Completed')}</span>
                    <span className="td-bucket-count">{completed.length}</span>
                  </button>
                  <button type="button" className="td-clear-btn" onClick={handleClearCompleted}>{t('Clear')}</button>
                </div>
                {showCompleted && completed.map((rec) => (
                  <TaskRow key={rec.id} rec={rec} locale={locale} t={t} showList={view.kind !== 'list'} lists={lists}
                    onToggle={() => toggleComplete(rec)} onStar={() => toggleStar(rec)} onOpen={() => openEditor(rec)} />
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      {draft && (
        <TaskEditor key={JSON.stringify([accountId, draftId])} t={t} draft={draft} setDraft={setDraft} saving={saving} isNew={!draftId} lists={lists}
          onCancel={() => { setDraft(null); setDraftId(null) }} onSave={handleSave}
          onAddToCalendar={() => addTaskToCalendar(draft)}
          onDelete={draftId ? () => handleDelete(null) : null} />
      )}

      {/* ── Sync-choice modal (first-run onboarding + settings) ── */}
      {cloudOpen && (
        <SyncChoiceModal
          t={t}
          title={t('Tasks sync')}
          intro={t('Choose where your tasks live. You can change this anytime.')}
          backend={backend}
          davKey="caldav"
          googleAvailable={googleGmail}
          reconnecting={reconnecting}
          googleTitle={t('Google Tasks')}
          googleDesc={t('Two-way sync with your Google account.')}
          davTitle={t('Another server (CalDAV)')}
          davDesc={t('To-do lists on Nextcloud, iCloud Reminders, Fastmail, Radicale…')}
          localTitle={t('This device only')}
          localDesc={t('No cloud. Tasks stay local to this app.')}
          onGoogle={chooseGoogle}
          onDav={chooseCaldav}
          onLocal={chooseLocal}
          onClose={() => setCloudOpen(false)}
        />
      )}

      {/* ── CalDAV account modal (shared with the Calendar tab) ── */}
      {caldavOpen && (
        <DavAccountModal
          t={t}
          title={t('CalDAV account')}
          hint={t('Sync tasks two-way with any CalDAV server that stores to-dos (Nextcloud Tasks, iCloud Reminders, Fastmail, Radicale…). This is the same account the Calendar tab uses. Most providers need an app-specific password.')}
          urlPlaceholder="https://caldav.example.com/"
          getConfig={caldavGet}
          setConfig={caldavSet}
          describeResult={describeCaldav}
          pushToast={pushToast}
          onClose={() => setCaldavOpen(false)}
          onChanged={async (available) => {
            if (accountIdRef.current !== accountId) return
            setCaldavAvailable(available)
            if (available) {
              await setTasksBackend(accountId, 'caldav').catch((err) => console.warn('[TodoSection] Backend preference update failed:', err))
              if (accountIdRef.current !== accountId) return
              setBackend('caldav')
              setTimeout(() => runSyncRef.current(), 100)
            } else if (backend === 'caldav') {
              await setTasksBackend(accountId, '').catch((err) => console.warn('[TodoSection] Backend preference update failed:', err))
              if (accountIdRef.current !== accountId) return
              setBackend('')
            }
          }}
        />
      )}

      <div className="td-toasts">
        {toasts.map((toast) => (
          <div key={toast.id} className={`td-toast td-toast--${toast.type}`}>
            <span className="td-toast-text">{toast.text}</span>
            <button className="td-toast-close" onClick={() => dismissToast(toast.id)} title={t('Dismiss')} aria-label={t('Dismiss')}><Glyph name="close" size={14} /></button>
          </div>
        ))}
      </div>
    </div>
  )
}

// ─────────────────────────── Task row ───────────────────────────

function TaskRow({ rec, locale, t, showList, lists, onToggle, onStar, onOpen, dragProps, onMoveUp, onMoveDown }) {
  const card = rec.card
  const overdue = !card.completed && bucketOf(rec) === 'overdue'
  const list = lists.find((l) => l.listId === card.listId)
  const flatten = (nodes = []) => nodes.flatMap((node) => [node, ...flatten(node.children)])
  const subtasks = flatten(card.subtasks)
  const subDone = subtasks.filter((subtask) => subtask.done).length
  const subTotal = subtasks.length
  const due = dueLabel(rec, locale, t)
  const source = taskSourceOf(rec)
  const repeat = taskRecurrenceOf(rec)

  return (
    <div className={`td-task ${card.completed ? 'done' : ''}`} {...dragProps}>
      {onMoveUp && <button type="button" className="td-icon-btn" aria-label={t('Move task up')} onClick={onMoveUp}><Glyph name="up" size={14} /></button>}
      {onMoveDown && <button type="button" className="td-icon-btn" aria-label={t('Move task down')} onClick={onMoveDown}><Glyph name="down" size={14} /></button>}
      <button className={`td-check ${card.completed ? 'on' : ''}`} onClick={onToggle} title={t('Toggle complete')} aria-label={t('Toggle complete')} aria-pressed={card.completed}>
        {card.completed && <Glyph name="check" size={12} />}
      </button>
      {card.priority !== 'none'
        ? <span className="td-prio" style={{ background: PRIORITY_COLOR[card.priority] }} title={`${t('Priority')}: ${priorityLabel(t, card.priority)}`} />
        : <span className="td-prio td-prio--none" aria-hidden="true" />}
      <button className="td-task-main" onClick={onOpen}>
        <span className="td-task-title"><bdi>{card.title || t('(untitled task)')}</bdi></span>
        <span className="td-task-meta">
          {due && <span className={`td-due ${overdue ? 'overdue' : ''}`}>{overdue ? `${t('Overdue')} · ${due}` : due}</span>}
          {repeat && <span className="td-chip td-chip--repeat"><Glyph name="repeat" size={12} />{recurrenceLabel(repeat, t)}</span>}
          {source && (
            <span className="td-chip td-chip--mail" title={source.from ? `${source.subject} — ${source.from}` : source.subject || undefined}>
              <Glyph name="mail" size={12} /><bdi className="td-chip-text">{source.subject || t('Email')}</bdi>
            </span>
          )}
          {subTotal > 0 && <span className="td-sub"><Glyph name="subtasks" size={12} />{subDone}/{subTotal}</span>}
          {showList && list && <span className="td-task-list"><span className="td-task-list-dot" style={{ background: list.color }} />{list.name}</span>}
          {card.notes && <span className="td-note-ic" title={t('Has notes')}><Glyph name="note" size={12} /></span>}
        </span>
      </button>
      <button className={`td-star ${card.starred ? 'on' : ''}`} onClick={onStar} title={t('Toggle important')} aria-label={t('Toggle important')} aria-pressed={card.starred}><Glyph name="star" filled={card.starred} /></button>
    </div>
  )
}

// ─────────────────────────── Editor ───────────────────────────

function splitDue(due) {
  const d = parseIsoLocal(due)
  if (!d) return { date: '', time: '09:00' }
  return {
    date: formatIsoLocalDate(d),
    time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  }
}

function SubtaskTree({ entries, onChange, t, depth = 0 }) {
  const patch = (index, change) => onChange(entries.map((entry, position) =>
    position === index ? { ...entry, ...change } : entry))
  return entries.map((entry, index) => (
    <div key={index} style={{ marginInlineStart: depth ? 16 : 0 }}>
      <div className="td-subrow">
        <input type="checkbox" checked={entry.done} aria-label={t('Toggle complete')}
          onChange={(event) => patch(index, { done: event.target.checked })} />
        <input className="td-input" value={entry.title} aria-label={t('Subtask title')}
          onChange={(event) => patch(index, { title: event.target.value })} />
        {depth < 4 && <button type="button" className="td-icon-btn" aria-label={t('Add a nested subtask')}
          onClick={() => patch(index, { children: [...(entry.children || []), { title: '', done: false }] })}><Glyph name="plus" size={14} /></button>}
        <button type="button" className="td-icon-btn" aria-label={t('Delete subtask')}
          onClick={() => onChange(entries.filter((_, position) => position !== index))}><Glyph name="close" size={14} /></button>
      </div>
      {!!entry.children?.length && <SubtaskTree entries={entry.children} depth={depth + 1} t={t}
        onChange={(children) => patch(index, { children })} />}
    </div>
  ))
}

const MAX_PASTE_BYTES = 16 * 1024
const MAX_PASTE_LINES = 50
const MAX_SUBTASK_TITLE = 256

export function TaskEditor({ t, draft, setDraft, saving, isNew, lists, onCancel, onSave, onDelete, onAddToCalendar }) {
  const dialogRef = useRef(null)
  useNestedFocusTrap(dialogRef, true, () => { if (!saving) onCancel() })
  const set = (patch) => setDraft((d) => ({ ...d, ...patch }))
  const { date, time } = splitDue(draft.due)
  const [newSub, setNewSub] = useState('')
  const subInput = useRef(null)
  const [pendingLines, setPendingLines] = useState(null)
  const [pasteError, setPasteError] = useState('')

  const pasteSubtasks = (event) => {
    if (pendingLines || saving) {
      event.preventDefault()
      return
    }
    const text = event.clipboardData.getData('text/plain')
    setPasteError('')
    // Bound even the encoder allocation and the split for oversized pastes.
    if (text.length > MAX_PASTE_BYTES || new TextEncoder().encode(text).length > MAX_PASTE_BYTES) {
      event.preventDefault()
      setPasteError(t('Paste up to 16 KiB of text at once.'))
      return
    }
    const lines = text.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean)
    if (lines.length > MAX_PASTE_LINES) {
      event.preventDefault()
      setPasteError(t('Paste up to 50 subtasks at once. You pasted {{lines}}.', { lines: lines.length }))
      return
    }
    if (lines.some((title) => Array.from(title).length > MAX_SUBTASK_TITLE)) {
      event.preventDefault()
      setPasteError(t('Each subtask title can have up to 256 characters.'))
      return
    }
    if (lines.length < 2) return
    event.preventDefault()
    setPendingLines(lines)
  }

  const finishPaste = (confirm) => {
    if (confirm && pendingLines) {
      const additions = pendingLines.map((title) => ({ title, done: false }))
      setDraft((prev) => ({ ...prev, subtasks: [...prev.subtasks, ...additions] }))
    }
    setPendingLines(null)
    subInput.current?.focus()
  }

  const setDate = (val) => {
    if (!val) { set({ due: '', hasDueTime: false }); return }
    if (draft.hasDueTime) set({ due: `${val}T${time}` })
    else set({ due: val })
  }
  const nextWeekday = () => {
    const base = date ? parseIsoLocal(date) : startOfDay(new Date())
    if (!base || (draft.due && formatIsoLocalDate(base) !== draft.due.slice(0, 10))) return
    let next = addDays(base, 1)
    while (next.getDay() === 0 || next.getDay() === 6) next = addDays(next, 1)
    setDate(formatIsoLocalDate(next))
  }
  const setTime = (val) => set({ due: `${date || formatIsoLocalDate(new Date())}T${val}`, hasDueTime: true })
  const toggleTime = (checked) => {
    if (checked) set({ due: `${date || formatIsoLocalDate(new Date())}T09:00`, hasDueTime: true })
    else set({ due: date || draft.due.split('T')[0] || '', hasDueTime: false })
  }

  const addSub = () => {
    const title = newSub.trim()
    if (!title || pendingLines || saving) return
    set({ subtasks: [...draft.subtasks, { title, done: false }] })
    setNewSub('')
  }
  const source = taskSourceOf({ card: draft })
  const repeat = taskRecurrenceOf({ card: draft })

  return (
    <div className="td-modal-overlay" onClick={() => { if (!saving) onCancel() }}>
      <div ref={dialogRef} className="td-editor" role="dialog" aria-modal="true" aria-label={isNew ? t('New task') : t('Edit task')} onClick={(e) => e.stopPropagation()}>
        <div className="td-editor-topbar">
          <div className="td-editor-title">{isNew ? t('New task') : t('Edit task')}</div>
          <div className="td-editor-actions">
            <button className="td-btn" onClick={onCancel} disabled={saving}>{t('Cancel')}</button>
            <button className="td-btn td-btn--primary" onClick={onSave} disabled={saving || !!pendingLines}>{saving ? t('Saving…') : t('Save')}</button>
          </div>
        </div>

        <div className="td-editor-body">
          <input className="td-input td-title-input" aria-label={t('Task title')} placeholder={t('Task title')} value={draft.title} data-dialog-autofocus onChange={(e) => set({ title: e.target.value })} />

          {(source || repeat) && (
            <div className="td-editor-links">
              {source && (
                <span className="td-chip td-chip--mail">
                  <Glyph name="mail" size={12} />
                  <span className="td-chip-text">{t('Source:')} {source.subject || t('Email')}{source.from ? ` — ${source.from}` : ''}</span>
                </span>
              )}
              {repeat && <span className="td-chip td-chip--repeat"><Glyph name="repeat" size={12} />{recurrenceLabel(repeat, t)}</span>}
            </div>
          )}

          <button
            type="button"
            className={`td-important-toggle ${draft.starred ? 'on' : ''}`}
            onClick={() => set({ starred: !draft.starred })}
            aria-pressed={draft.starred}
          >
            <span className="td-important-star"><Glyph name="star" size={18} filled={draft.starred} /></span>
            <span className="td-important-label">{draft.starred ? t('Marked as important') : t('Mark as important')}</span>
          </button>

          <div className="td-form-row2">
            <label className="td-labeled">
              <span>{t('List')}</span>
              <select className="td-select" value={draft.listId ?? ''} onChange={(e) => set({ listId: e.target.value ? Number(e.target.value) : null })}>
                {lists.map((l) => <option key={l.listId} value={l.listId}>{l.name}</option>)}
              </select>
            </label>
            <label className="td-labeled">
              <span>{t('Priority')}</span>
              <select className="td-select" value={draft.priority} onChange={(e) => set({ priority: e.target.value })}>
                {PRIORITIES.map((p) => <option key={p} value={p}>{priorityLabel(t, p)}</option>)}
              </select>
            </label>
          </div>

          <div className="td-form-row2">
            <div className="td-labeled" role="group" aria-label={t('Due date')}>
              <span>{t('Due date')}</span>
              <div className="td-datetime">
                <input className="td-input" type="date" aria-label={t('Date')} value={date} onChange={(e) => setDate(e.target.value)} />
                {draft.hasDueTime && <input className="td-input" type="time" aria-label={t('Time')} value={time} onChange={(e) => setTime(e.target.value)} />}
                <button type="button" className="td-btn" disabled={saving} onClick={nextWeekday}>{t('Next weekday')}</button>
                <output className="td-visually-hidden" aria-label={t('Due date')}>{date}</output>
              </div>
            </div>
            <div className="td-labeled">
              <span>{t('Time')}</span>
              <label className="td-inline-check">
                <input type="checkbox" checked={draft.hasDueTime} onChange={(e) => toggleTime(e.target.checked)} />
                <span>{t('Set a time')}</span>
              </label>
            </div>
          </div>

          <label className="td-labeled">
            <span>{t('Notes')}</span>
            <textarea className="td-textarea" rows={3} placeholder={t('Add notes')} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} />
          </label>

          <div className="td-form-section">
            <div className="td-form-section-title">{t('Subtasks')}</div>
            <SubtaskTree entries={draft.subtasks} t={t} onChange={(subtasks) => set({ subtasks })} />
            <div className="td-subrow td-subrow--add">
              <span className="td-check td-check--sm td-check--ghost" />
              <input ref={subInput} className="td-input" placeholder={t('Add a subtask')} aria-label={t('Add a subtask')}
                readOnly={!!pendingLines || saving} value={newSub} onPaste={pasteSubtasks}
                onChange={(e) => { setNewSub(e.target.value); setPasteError('') }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addSub() } }} />
              <button type="button" className="td-add-btn" onClick={addSub} disabled={!newSub.trim() || !!pendingLines || saving}
                aria-label={t('Add a subtask')}><Glyph name="plus" size={14} /></button>
            </div>
            <div role="status" className={pasteError ? undefined : 'td-visually-hidden'}>
              {pasteError || (pendingLines && t('Add {{lines}} subtasks', { lines: pendingLines.length }))}
            </div>
            {pendingLines && (
              <>
                <ol className="td-sub-preview" tabIndex={0}>
                  {pendingLines.map((line, index) => <li key={index}>{line}</li>)}
                </ol>
                <div className="td-sub-actions">
                  <button type="button" className="td-btn" onClick={() => finishPaste(false)}>{t('Cancel')}</button>
                  <button type="button" className="td-btn" disabled={saving} onClick={() => finishPaste(true)}>
                    {t('Add {{lines}} subtasks', { lines: pendingLines.length })}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {(onDelete || onAddToCalendar) && (
          <div className="td-editor-footer">
            {onAddToCalendar && draft.title.trim() && (
              <button className="td-btn" onClick={onAddToCalendar}>{t('Add to calendar')}</button>
            )}
            {onDelete && <button className="td-btn td-btn--danger td-footer-right" onClick={onDelete}>{t('Delete task')}</button>}
          </div>
        )}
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
    <input ref={ref} className="td-name-input" value={value} placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(() => onSubmit(value))
        else if (e.key === 'Escape') finish(onCancel)
      }}
      onBlur={() => finish(() => onSubmit(value))} />
  )
}

function ColorDot({ color, label, onPick }) {
  const [open, setOpen] = useState(false)
  return (
    <span className="td-colordot-wrap">
      <button type="button" className="td-colordot" aria-label={label} aria-expanded={open}
        style={{ background: color }} onClick={() => setOpen((o) => !o)} />
      {open && (
        <span className="td-colorpop" onMouseLeave={() => setOpen(false)}>
          {LIST_COLORS.map((c) => (
            <button key={c} type="button" className="td-colorpop-swatch" aria-label={c}
              style={{ background: c }} onClick={() => { onPick(c); setOpen(false) }} />
          ))}
        </span>
      )}
    </span>
  )
}
