/**
 * Two-key navigation chords ("g i" → inbox, "g s" → sent, …).
 *
 * A small, deterministic state machine with exactly two states:
 *
 *   idle ──(prefix key)──▶ pending ──(known 2nd key)──▶ idle + match
 *                            │
 *                            ├─(Escape)──────────────▶ idle (cancelled: escape)
 *                            ├─(any other key)───────▶ idle (cancelled: unknown)
 *                            ├─(Ctrl/Meta/Alt combo)─▶ idle (cancelled: modifier)
 *                            ├─(editable target)─────▶ idle (cancelled: editable)
 *                            └─(timeout elapses)─────▶ idle (cancelled: timeout)
 *
 * The engine never touches the DOM on its own: feed it keydown events through
 * `handleKeyDown` and it reports what happened. Timers are injectable so tests
 * (and callers that want their own scheduler) stay deterministic.
 */

import { physicalKey } from './shortcuts.js'

export const DEFAULT_CHORD_TIMEOUT_MS = 1200

/**
 * Built-in chords. `label` is an i18n key that already exists in every locale
 * catalogue; the HUD renders it through `t(label)`.
 */
export const DEFAULT_CHORDS = Object.freeze([
  { keys: 'g i', action: 'inbox', label: 'Inbox' },
  { keys: 'g s', action: 'sent', label: 'Sent' },
  { keys: 'g d', action: 'drafts', label: 'Drafts' },
  { keys: 'g a', action: 'archive', label: 'Archive' },
  { keys: 'g c', action: 'calendar', label: 'Calendar' },
  { keys: 'g k', action: 'contacts', label: 'Contacts' },
  { keys: 'g t', action: 'tasks', label: 'Tasks' },
  { keys: 'g r', action: 'reading_list', label: 'Reading list' },
  { keys: 'g v', action: 'cold_vault', label: 'Cold Vault' },
  { keys: 'g h', action: 'inbox_health', label: 'Inbox health' },
  { keys: 'g ,', action: 'settings', label: 'Settings' },
].map((chord) => Object.freeze(chord)))

const MODIFIER_ONLY_KEYS = new Set([
  'Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS', 'Fn', 'FnLock',
  'Hyper', 'Super', 'Symbol', 'SymbolLock', 'NumLock', 'ScrollLock',
])
const IGNORED_KEYS = new Set(['Dead', 'Unidentified', 'Process', 'Compose'])
// Turkish-Q types `ı` on the key labelled I; fold both Turkish forms to `i`.
const TURKISH_I_FOLD = { 'ı': 'i', 'İ': 'i' }
const LATIN_OR_DIGIT = /^[\p{Script=Latin}\p{Nd}]$/u
const ANY_LETTER = /^\p{L}$/u

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])
const EDITABLE_ROLES = '[role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]'
// Single-key chords must never fire while a modal or a menu owns the keyboard.
const KEYBOARD_OWNER_SELECTOR = [
  'dialog', '[role="dialog"]', '[role="alertdialog"]',
  '[role="menu"]', '[role="menubar"]', '[role="listbox"]',
].join(', ')
const CONTENTEDITABLE_SELECTOR = '[contenteditable]'

const isSingleCharacter = (value) => typeof value === 'string' && [...value].length === 1

/**
 * Canonical chord token for a raw `KeyboardEvent.key` (plus optional `code`),
 * or null when the key can never be part of a chord. Letters are lower-cased,
 * Turkish ı/İ fold to `i`, and letters from non-Latin layouts fall back to
 * their physical QWERTY key so `g i` keeps working on Cyrillic or Greek.
 */
export function normalizeChordKey(key, code) {
  if (!key || MODIFIER_ONLY_KEYS.has(key) || IGNORED_KEYS.has(key)) return null
  if (key === 'Escape' || key === 'Esc') return 'Escape'
  if (!isSingleCharacter(key)) return key
  if (Object.hasOwn(TURKISH_I_FOLD, key)) return TURKISH_I_FOLD[key]
  if (ANY_LETTER.test(key) && !LATIN_OR_DIGIT.test(key)) {
    const physical = physicalKey(code)
    if (physical) return physical
  }
  return key.toLowerCase()
}

/** Parse "g i", "G I" or ["g", "i"] into exactly two normalized tokens, or null. */
export function parseChord(keys) {
  const parts = Array.isArray(keys)
    ? keys
    : (typeof keys === 'string' ? keys.trim().split(/\s+/) : [])
  if (parts.length !== 2) return null
  const tokens = parts.map((part) => normalizeChordKey(String(part)))
  if (tokens.some((token) => !isSingleCharacter(token))) return null
  return tokens
}

/** True when Ctrl, Meta (⌘ / Windows) or Alt (Option) is held. */
export function hasBlockingModifier(event) {
  return Boolean(event?.ctrlKey || event?.metaKey || event?.altKey)
}

/**
 * Whether keyboard focus sits somewhere a bare letter must type or be handled
 * locally instead of triggering a chord: form fields, contenteditable hosts,
 * text-like ARIA widgets, and anything inside a dialog or menu.
 */
export function isEditableTarget(el) {
  if (!el || typeof el !== 'object') return false
  const element = el.nodeType === 3 ? el.parentElement : el
  if (!element || element.nodeType !== 1) return false

  if (EDITABLE_TAGS.has(String(element.tagName).toUpperCase())) return true
  if (element.isContentEditable === true) return true

  if (typeof element.closest !== 'function') return false
  // Any editable host up the tree wins, even across a contenteditable="false"
  // island (a mention chip inside the compose editor is still "in the editor").
  for (let host = element.closest(CONTENTEDITABLE_SELECTOR); host; host = host.parentElement?.closest(CONTENTEDITABLE_SELECTOR)) {
    if (String(host.getAttribute('contenteditable')).toLowerCase() !== 'false') return true
  }
  if (element.closest(EDITABLE_ROLES)) return true
  return Boolean(element.closest(KEYBOARD_OWNER_SELECTOR))
}

function eventTarget(event) {
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : []
  return path[0] ?? event?.target ?? null
}

function toChordEntry(definition) {
  const tokens = parseChord(definition?.keys)
  if (!tokens) throw new TypeError(`Invalid two-key chord: ${JSON.stringify(definition?.keys)}`)
  const action = String(definition?.action ?? '').trim()
  if (!action) throw new TypeError(`Chord "${tokens.join(' ')}" needs an action`)
  return Object.freeze({
    keys: tokens.join(' '),
    prefix: tokens[0],
    key: tokens[1],
    action,
    label: definition.label ?? action,
  })
}

/**
 * Create a chord engine.
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs=1200]  how long a prefix stays armed
 * @param {Array}  [options.chords=DEFAULT_CHORDS]  initial chord definitions
 * @param {(match: {action: string, keys: string, label: string}) => void} [options.onMatch]
 * @param {(prefix: string|null) => void} [options.onPrefixChange]
 * @param {(reason: string) => void} [options.onCancel]
 * @param {Function} [options.setTimer=setTimeout]
 * @param {Function} [options.clearTimer=clearTimeout]
 */
export function createChordEngine({
  timeoutMs = DEFAULT_CHORD_TIMEOUT_MS,
  chords = DEFAULT_CHORDS,
  onMatch,
  onPrefixChange,
  onCancel,
  setTimer = (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimer = (handle) => globalThis.clearTimeout(handle),
} = {}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CHORD_TIMEOUT_MS
  const registry = new Map()
  let prefix = null
  let timer = null

  function stopTimer() {
    if (timer !== null) clearTimer(timer)
    timer = null
  }

  function setPrefix(next) {
    if (prefix === next) return
    prefix = next
    onPrefixChange?.(next)
  }

  function cancel(reason = 'manual') {
    stopTimer()
    if (prefix === null) return false
    setPrefix(null)
    onCancel?.(reason)
    return true
  }

  function arm(nextPrefix) {
    stopTimer()
    setPrefix(nextPrefix)
    timer = setTimer(() => {
      timer = null
      cancel('timeout')
    }, timeout)
  }

  function register(definition, { replace = false } = {}) {
    const entry = toChordEntry(definition)
    if (registry.has(entry.keys) && !replace) {
      throw new Error(`Chord "${entry.keys}" is already registered to "${registry.get(entry.keys).action}"`)
    }
    registry.set(entry.keys, entry)
    return () => {
      if (registry.get(entry.keys) === entry) registry.delete(entry.keys)
      if (prefix !== null && !isPrefix(prefix)) cancel('unregistered')
    }
  }

  function unregister(keys) {
    const tokens = parseChord(keys)
    if (!tokens) return false
    const removed = registry.delete(tokens.join(' '))
    if (removed && prefix !== null && !isPrefix(prefix)) cancel('unregistered')
    return removed
  }

  function isPrefix(token) {
    for (const entry of registry.values()) if (entry.prefix === token) return true
    return false
  }

  /** Chords that complete the given prefix, in registration order. */
  function getAvailable(forPrefix = prefix) {
    if (forPrefix === null || forPrefix === undefined) return []
    const token = normalizeChordKey(String(forPrefix))
    return [...registry.values()].filter((entry) => entry.prefix === token)
  }

  function result(type, extra = {}) {
    return { type, prefix, ...extra }
  }

  /**
   * Feed one keydown event. Returns `{ type, consumed, … }` where `type` is
   * one of: 'ignored', 'prefix', 'match', 'cancelled'. When `consumed` is true
   * the engine has already called `preventDefault()` on the event.
   */
  function handleKeyDown(event) {
    if (!event || event.defaultPrevented) return result('ignored', { reason: 'handled', consumed: false })
    if (event.isComposing || event.keyCode === 229) return result('ignored', { reason: 'composing', consumed: false })
    // Auto-repeat from a held key neither arms, completes nor cancels a chord.
    if (event.repeat) return result('ignored', { reason: 'repeat', consumed: false })

    const token = normalizeChordKey(event.key, event.code)
    // A bare modifier press (e.g. reaching for Shift) neither arms nor cancels.
    if (token === null) return result('ignored', { reason: 'modifier-key', consumed: false })

    if (hasBlockingModifier(event)) {
      const wasPending = cancel('modifier')
      return result(wasPending ? 'cancelled' : 'ignored', { reason: 'modifier', consumed: false })
    }

    if (isEditableTarget(eventTarget(event))) {
      const wasPending = cancel('editable')
      return result(wasPending ? 'cancelled' : 'ignored', { reason: 'editable', consumed: false })
    }

    if (prefix === null) {
      // Shift+G is a different shortcut, not the chord prefix.
      if (event.shiftKey && ANY_LETTER.test(token)) return result('ignored', { reason: 'shift', consumed: false })
      if (!isPrefix(token)) return result('ignored', { reason: 'unbound', consumed: false })
      arm(token)
      event.preventDefault?.()
      return result('prefix', { consumed: true })
    }

    if (token === 'Escape') {
      cancel('escape')
      event.preventDefault?.()
      return result('cancelled', { reason: 'escape', consumed: true })
    }

    const entry = !(event.shiftKey && ANY_LETTER.test(token)) && registry.get(`${prefix} ${token}`)
    if (!entry) {
      // Let the stray key through so it can still reach its own handler.
      cancel('unknown')
      return result('cancelled', { reason: 'unknown', consumed: false })
    }

    stopTimer()
    setPrefix(null)
    event.preventDefault?.()
    const match = { action: entry.action, keys: entry.keys, label: entry.label }
    onMatch?.(match)
    return result('match', { ...match, consumed: true })
  }

  function destroy() {
    stopTimer()
    prefix = null
    registry.clear()
  }

  for (const definition of chords ?? []) register(definition)

  return {
    handleKeyDown,
    register,
    unregister,
    cancel,
    destroy,
    getAvailable,
    isPrefix,
    getPrefix: () => prefix,
    getChords: () => [...registry.values()],
    timeoutMs: timeout,
  }
}
