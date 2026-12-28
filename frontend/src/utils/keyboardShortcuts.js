import {
  canonicalSequence, chordFromEvent, detectMac, matchChord,
} from './shortcuts.js'

/**
 * Keyboard shortcuts registry, storage, and matching engine.
 *
 * Shortcuts are app-wide (not per-account), so they live under a single global
 * localStorage key. Each shortcut has a stable `id`, a default key combo, and a
 * default enabled flag. Users can rebind the combo or toggle it on/off; those
 * overrides are stored and merged over the defaults on read.
 *
 * A shortcut can have several keys (`Delete` and `#` both delete). Each key is
 * a canonical, platform-neutral sequence string (see utils/shortcuts.js): the
 * token `Ctrl` means the platform's primary command modifier — Cmd (⌘) on
 * macOS, Ctrl elsewhere — so a single default like `Ctrl+N` does the right
 * thing on every OS. Modifiers are always serialized in the fixed order Ctrl,
 * Alt, Shift, followed by the main key, e.g. `Ctrl+Shift+R`, `Delete`, `E`;
 * two-step sequences are joined by a space, e.g. `G I`.
 *
 * This catalogue is the only keymap. The mail list, the dashboard, the help
 * dialog and Settings all read it, so disabling or rebinding a shortcut here
 * also disables or rebinds its single-key form (WCAG 2.1.4).
 */

export const isMac = typeof navigator !== 'undefined' && detectMac()

const STORAGE_KEY = 'keyboard_shortcuts_global'

/** Ordered category metadata (id → human label). */
export const SHORTCUT_CATEGORIES = [
  { id: 'mail', label: 'Mail Actions' },
  { id: 'navigation', label: 'Navigation & Tabs' },
  { id: 'view', label: 'View & Layout' },
  { id: 'compose', label: 'Compose' },
  { id: 'application', label: 'Application' },
]

/**
 * The full shortcut catalogue. `defaultKeys` is one sequence or a list of
 * them; `null` means "no default binding" (user can assign one). `enabled: false` means the shortcut ships defined but
 * inactive — the user can turn it on. The commonly-known actions are enabled
 * with conventional bindings by default.
 */
export const SHORTCUT_DEFINITIONS = [
  /* ── Mail actions ─────────────────────────────────────────────── */
  { id: 'compose_new', category: 'mail', label: 'New message', defaultKeys: ['Ctrl+N', 'C'], enabled: true },
  { id: 'reply', category: 'mail', label: 'Reply', defaultKeys: ['Ctrl+R', 'R'], enabled: true },
  { id: 'reply_all', category: 'mail', label: 'Reply all', defaultKeys: ['Ctrl+Shift+R', 'A'], enabled: true },
  { id: 'forward', category: 'mail', label: 'Forward', defaultKeys: ['Ctrl+Shift+F', 'F'], enabled: true },
  // The Mac "delete" key reports Backspace. `#` is AltGr+3 / Option+3 on
  // Turkish-Q and AZERTY, which chordFromEvent matches as the character.
  { id: 'delete', category: 'mail', label: 'Delete', defaultKeys: isMac ? ['Delete', 'Backspace', '#'] : ['Delete', '#'], enabled: true },
  { id: 'move_to_trash', category: 'mail', label: 'Move to Trash', defaultKeys: 'Ctrl+Backspace', enabled: false },
  { id: 'archive', category: 'mail', label: 'Archive', defaultKeys: 'E', enabled: true },
  { id: 'mark_spam', category: 'mail', label: 'Mark as spam', defaultKeys: 'Shift+S', enabled: true },
  { id: 'toggle_read', category: 'mail', label: 'Toggle read / unread', defaultKeys: 'Ctrl+U', enabled: true },
  { id: 'toggle_star', category: 'mail', label: 'Toggle star', defaultKeys: 'S', enabled: true },
  { id: 'select_all', category: 'mail', label: 'Select all messages', defaultKeys: 'Ctrl+A', enabled: true },
  { id: 'add_label', category: 'mail', label: 'Add label…', defaultKeys: 'L', enabled: false },
  { id: 'print', category: 'mail', label: 'Print message', defaultKeys: 'Ctrl+P', enabled: true },
  // Shows only unread messages; a second press returns to the filter that was
  // active before. It never changes a message's read state (that is Ctrl+U).
  // The label reuses a key every catalogue already has; see the test that
  // checks shortcut labels across all locales.
  { id: 'filter_unread', category: 'mail', label: 'Toggle unread filter', defaultKeys: 'Ctrl+Shift+U', enabled: true },

  /* ── Navigation & tabs ────────────────────────────────────────── */
  { id: 'next_mail', category: 'navigation', label: 'Next message', defaultKeys: 'J', enabled: true },
  { id: 'prev_mail', category: 'navigation', label: 'Previous message', defaultKeys: 'K', enabled: true },
  { id: 'search', category: 'navigation', label: 'Search mail', defaultKeys: 'Ctrl+F', enabled: true },
  { id: 'advanced_search', category: 'navigation', label: 'Advanced search', defaultKeys: 'Ctrl+Shift+K', enabled: false },
  { id: 'refresh', category: 'navigation', label: 'Refresh / sync', defaultKeys: 'F5', enabled: true },
  { id: 'close_tab', category: 'navigation', label: 'Close current tab', defaultKeys: 'Ctrl+W', enabled: true },
  { id: 'go_inbox', category: 'navigation', label: 'Go to Inbox', defaultKeys: 'G I', enabled: true },
  { id: 'go_sent', category: 'navigation', label: 'Go to Sent', defaultKeys: 'G S', enabled: true },
  { id: 'go_drafts', category: 'navigation', label: 'Go to Drafts', defaultKeys: 'G D', enabled: true },
  { id: 'go_trash', category: 'navigation', label: 'Go to Trash', defaultKeys: 'G T', enabled: true },
  { id: 'go_archive', category: 'navigation', label: 'Go to Archive', defaultKeys: 'G A', enabled: true },
  { id: 'go_mail', category: 'navigation', label: 'Go to Mail', defaultKeys: 'Ctrl+Alt+1', enabled: false },
  { id: 'go_calendar', category: 'navigation', label: 'Go to Calendar', defaultKeys: 'Ctrl+Alt+2', enabled: false },
  { id: 'go_contacts', category: 'navigation', label: 'Go to Contacts', defaultKeys: 'Ctrl+Alt+3', enabled: false },
  { id: 'go_todo', category: 'navigation', label: 'Go to Todo', defaultKeys: 'Ctrl+Alt+4', enabled: false },

  /* ── View & layout ────────────────────────────────────────────── */
  { id: 'toggle_fullscreen', category: 'view', label: 'Toggle reading fullscreen', defaultKeys: 'F11', enabled: false },
  // Focus reading: hides the app rail, mailboxes, list and tabs around the open
  // message. Listed after every mail action, so a user who has already bound Z
  // to something else keeps it (getActiveComboMap keeps the first binding).
  { id: 'reader_focus', category: 'view', label: 'Focus reading', defaultKeys: 'Z', enabled: true },

  /* ── Compose (active within a compose view) ───────────────────── */
  { id: 'compose_send', category: 'compose', label: 'Send message', defaultKeys: 'Ctrl+Enter', enabled: true },
  { id: 'compose_save_draft', category: 'compose', label: 'Save draft', defaultKeys: 'Ctrl+S', enabled: true },
  { id: 'compose_discard', category: 'compose', label: 'Discard draft', defaultKeys: null, enabled: false },
  { id: 'compose_open_window', category: 'compose', label: 'Pop out to window', defaultKeys: null, enabled: false },

  /* ── Application ──────────────────────────────────────────────── */
  { id: 'open_settings', category: 'application', label: 'Open settings', defaultKeys: 'Ctrl+,', enabled: true },
]

const DEFINITION_BY_ID = SHORTCUT_DEFINITIONS.reduce((acc, def) => {
  acc[def.id] = def
  return acc
}, {})

/** Canonical, de-duplicated key list from a stored or default value. */
export function normalizeKeyList(value) {
  const list = Array.isArray(value) ? value : (value ? [value] : [])
  const out = []
  for (const entry of list) {
    const sequence = canonicalSequence(entry)
    if (sequence && !out.includes(sequence)) out.push(sequence)
  }
  return out
}

const sameKeys = (a, b) => a.length === b.length && a.every((key, index) => key === b[index])

/* ── Display ──────────────────────────────────────────────────────── */

/**
 * Canonical chord for a keyboard event (see utils/shortcuts.js), or null if
 * only modifier keys are held (no actionable key).
 */
export function comboFromEvent(event) {
  return chordFromEvent(event, { isMac })
}

const SYMBOL_LABELS = {
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
}

function formatChord(chord) {
  // "Ctrl++" ends with the plus key itself.
  const parts = chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+')
  return parts
    .map((part) => {
      if (part === 'Ctrl') return isMac ? '⌘' : 'Ctrl'
      if (part === 'Alt') return isMac ? '⌥' : 'Alt'
      if (part === 'Shift') return isMac ? '⇧' : 'Shift'
      return SYMBOL_LABELS[part] || part
    })
    .join(isMac ? '' : '+')
}

/** Human-readable rendering of a key or sequence ("G I" stays two steps). */
export function formatCombo(combo) {
  if (!combo) return ''
  return combo.trim().split(/\s+/).map(formatChord).join(' ')
}

/* ── Storage ──────────────────────────────────────────────────────── */

function readOverrides() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeOverrides(overrides) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides))
  } catch {
    /* storage full / unavailable — ignore */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('guvercin-shortcuts-changed'))
  }
}

/**
 * Resolved list of every shortcut merged with the user's overrides. Each item:
 * { id, category, label, keys: string[], enabled, defaultKeys: string[],
 *   defaultEnabled, isCustom }
 *
 * Overrides written before shortcuts could hold several keys stored one
 * string (`keys: 'Y'`) or `null`; they read as `['Y']` and `[]`.
 */
export function getShortcuts() {
  const overrides = readOverrides()
  return SHORTCUT_DEFINITIONS.map((def) => {
    const override = overrides[def.id] && typeof overrides[def.id] === 'object' ? overrides[def.id] : {}
    const defaultKeys = normalizeKeyList(def.defaultKeys)
    const keys = Object.prototype.hasOwnProperty.call(override, 'keys')
      ? normalizeKeyList(override.keys)
      : defaultKeys
    const enabled = typeof override.enabled === 'boolean' ? override.enabled : def.enabled
    return {
      id: def.id,
      category: def.category,
      label: def.label,
      keys,
      enabled,
      defaultKeys,
      defaultEnabled: def.enabled,
      isCustom: !sameKeys(keys, defaultKeys) || enabled !== def.enabled,
    }
  })
}

/**
 * Runtime lookup map: canonical sequence → action id, for enabled shortcuts
 * only. A disabled shortcut contributes none of its keys.
 */
export function getActiveComboMap() {
  const map = {}
  for (const s of getShortcuts()) {
    if (!s.enabled) continue
    for (const key of s.keys) {
      if (!Object.hasOwn(map, key)) map[key] = s.id
    }
  }
  return map
}

/** The enabled keys of one shortcut, for hints such as menu labels. */
export function getShortcutKeys(id) {
  const shortcut = getShortcuts().find((s) => s.id === id)
  return shortcut?.enabled ? shortcut.keys : []
}

/**
 * Persist a single shortcut's keys and/or enabled flag. `keys` takes a list,
 * a single sequence, or null/[] for "no key".
 */
export function setShortcut(id, patch) {
  if (!DEFINITION_BY_ID[id]) return
  const overrides = readOverrides()
  const previous = overrides[id] && typeof overrides[id] === 'object' ? overrides[id] : {}
  const next = { ...previous }
  if (Object.prototype.hasOwnProperty.call(previous, 'keys')) next.keys = normalizeKeyList(previous.keys)
  if (Object.prototype.hasOwnProperty.call(patch, 'keys')) next.keys = normalizeKeyList(patch.keys)
  if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) next.enabled = Boolean(patch.enabled)
  overrides[id] = next
  writeOverrides(overrides)
}

/** Drop overrides for one shortcut, restoring its defaults. */
export function resetShortcut(id) {
  const overrides = readOverrides()
  if (overrides[id]) {
    delete overrides[id]
    writeOverrides(overrides)
  }
}

/** Restore every shortcut to its shipped default. */
export function resetAllShortcuts() {
  writeOverrides({})
}

/**
 * Find which enabled shortcut (if any) a single key press matches, honoring
 * the editable-field guard: shortcuts without a command modifier (Ctrl/Cmd/Alt)
 * are ignored while the user is typing in an input, textarea, select, or
 * contenteditable element, so plain keys like `E` or `Delete` don't hijack
 * text entry. Two-step sequences need a matcher from utils/shortcuts.js.
 */
export function matchShortcut(event, comboMap) {
  return matchChord(event, comboMap, { isMac })
}

const overlaps = (a, b) => a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `)

/**
 * Detect key collisions: returns the id of another enabled shortcut already
 * bound to `combo` — or to a sequence that starts with it, or that it starts
 * with (`G` blocks `G I`) — or null. Used by the settings editor to warn.
 */
export function findConflict(combo, excludeId) {
  const sequence = canonicalSequence(combo)
  if (!sequence) return null
  for (const s of getShortcuts()) {
    if (s.id === excludeId || !s.enabled) continue
    if (s.keys.some((key) => overlaps(key, sequence))) return s.id
  }
  return null
}

