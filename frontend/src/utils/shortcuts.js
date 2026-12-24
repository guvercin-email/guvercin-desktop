/**
 * Layout-independent keyboard event normalisation, the sequence matcher and
 * the list-cursor helpers shared by the mail list, the Settings recorder and
 * the shortcut help.
 *
 * Every shortcut in the app goes through `chordFromEvent`, so recording a key
 * in Settings and pressing it in the mail list always agree:
 *
 * - Characters made with AltGr (Windows/Linux, reported as Ctrl+Alt) or Option
 *   (macOS) are matched as the produced character, so `#` on Turkish-Q
 *   (AltGr+3 / Option+3) or French AZERTY reaches "Delete".
 * - Turkish dotless/dotted I fold to `i`, so `G I` works on Turkish-Q, where
 *   the key labelled I types `ı`.
 * - On non-Latin layouts (Arabic, Persian, Hebrew, Greek, Cyrillic…) a letter
 *   falls back to its physical QWERTY key (`event.code` `KeyJ` → `J`), so the
 *   single-letter shortcuts keep working.
 * - Shift counts for letters and named keys, but not for symbols: `#` and `?`
 *   need Shift on some layouts and not on others.
 *
 * A chord is "Mods+Key" with modifiers in the fixed order Ctrl, Alt, Shift.
 * `Ctrl` means the platform's primary modifier (⌘ on macOS). A sequence is
 * chords joined by one space, e.g. "G I".
 */

export const detectMac = (platform = globalThis.navigator?.platform || globalThis.navigator?.userAgent || '') => (
  /Mac|iPhone|iPad|iPod/.test(platform)
)

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock', 'NumLock', 'ScrollLock'])
const IGNORED_KEYS = new Set(['Dead', 'Unidentified', 'Process', 'Compose'])

const NAMED_KEYS = {
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  esc: 'Escape',
  escape: 'Escape',
  del: 'Delete',
  delete: 'Delete',
  backspace: 'Backspace',
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  insert: 'Insert',
}

// Mirrors the backend search folding (rust-backend offline_search_helpers.rs).
const TURKISH_I_FOLD = { 'ı': 'i', 'İ': 'i', I: 'i' }
const LATIN_OR_DIGIT = /^[\p{Script=Latin}\p{Nd}]$/u
const ANY_LETTER = /^\p{L}$/u
const ASCII_ALNUM = /^[a-z0-9]$/i

/** Physical QWERTY character for a `KeyboardEvent.code`, or null. */
export function physicalKey(code) {
  const letter = /^Key([A-Z])$/.exec(code || '')
  if (letter) return letter[1].toLowerCase()
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code || '')
  return digit ? digit[1] : null
}

/** Canonical token for one non-modifier key name ("e" → "E", "esc" → "Escape"). */
export function canonicalKey(rawKey) {
  if (!rawKey || MODIFIER_KEYS.has(rawKey) || IGNORED_KEYS.has(rawKey)) return null
  if (Object.hasOwn(TURKISH_I_FOLD, rawKey)) return 'I'
  const lower = rawKey.toLowerCase()
  if (Object.hasOwn(NAMED_KEYS, lower)) return NAMED_KEYS[lower]
  if (/^f\d{1,2}$/.test(lower)) return lower.toUpperCase()
  if ([...rawKey].length === 1) {
    const upper = rawKey.toUpperCase()
    return [...upper].length === 1 ? upper : rawKey
  }
  return rawKey
}

const isSingleCharacter = (token) => [...token].length === 1
const isLetterToken = (token) => isSingleCharacter(token) && ANY_LETTER.test(token)

/** Shift only distinguishes letters and named keys; symbols carry it implicitly. */
function shiftMatters(token) {
  return !isSingleCharacter(token) || isLetterToken(token)
}

function serialize({ primary, alt, shift, token }) {
  const parts = []
  if (primary) parts.push('Ctrl')
  if (alt) parts.push('Alt')
  if (shift && shiftMatters(token)) parts.push('Shift')
  parts.push(token)
  return parts.join('+')
}

/**
 * Canonical chord for a keyboard event, or null when the event cannot be a
 * shortcut (only modifiers held, IME composition, a dead key, the platform's
 * non-primary modifier, or an AltGr/Option letter whose meaning is ambiguous).
 */
export function chordFromEvent(event, { isMac = detectMac() } = {}) {
  if (!event) return null
  const native = event.nativeEvent ?? event
  if (native.isComposing || native.keyCode === 229 || event.isComposing || event.keyCode === 229) return null
  const key = event.key
  if (!key || MODIFIER_KEYS.has(key) || IGNORED_KEYS.has(key)) return null
  // Control on macOS and the Windows key elsewhere are not shortcut modifiers.
  if (isMac ? event.ctrlKey : event.metaKey) return null

  const printable = isSingleCharacter(key)
  const altGraph = event.__altGraph === true || event.getModifierState?.('AltGraph') === true
  const windowsAltGr = !isMac && event.ctrlKey && event.altKey && printable && !ASCII_ALNUM.test(key)
  const physical = physicalKey(event.code)
  const macOption = isMac && event.altKey && !event.metaKey && printable
    && key.toLowerCase() !== physical
  const characterMode = printable && (altGraph || windowsAltGr || macOption)

  let token = canonicalKey(key)
  if (!token) return null
  // The produced character is what counts in character mode, but a plain
  // letter or digit under AltGr is ambiguous (Ctrl+Alt+E vs AltGr+E): skip it.
  if (characterMode && ASCII_ALNUM.test(token)) return null

  if (printable && isLetterToken(token) && !LATIN_OR_DIGIT.test(token)) {
    const fallback = physical && physical.toUpperCase()
    if (fallback) token = fallback
  }

  return serialize({
    primary: !characterMode && (isMac ? event.metaKey : event.ctrlKey),
    alt: !characterMode && event.altKey,
    shift: event.shiftKey,
    token,
  })
}

/** Re-serialize a stored chord ("shift+?" → "?", "ctrl+e" → "Ctrl+E"). */
export function canonicalChord(chord) {
  if (typeof chord !== 'string') return null
  const text = chord.trim()
  if (!text) return null
  // A trailing "+" is the plus key itself ("Ctrl++").
  const plusKey = text.endsWith('++') || text === '+'
  const parts = plusKey ? [...text.slice(0, -1).split('+').filter(Boolean), '+'] : text.split('+')
  const keyPart = parts.pop()
  const token = canonicalKey(keyPart === 'Space' ? ' ' : keyPart)
  if (!token) return null
  const mods = new Set(parts.map((part) => part.trim().toLowerCase()))
  return serialize({
    primary: mods.has('ctrl') || mods.has('cmd') || mods.has('control') || mods.has('command') || mods.has('meta'),
    alt: mods.has('alt') || mods.has('option'),
    shift: mods.has('shift'),
    token,
  })
}

/** Canonical form of a stored sequence ("g  i" → "G I"), or null. */
export function canonicalSequence(sequence) {
  if (typeof sequence !== 'string') return null
  const chords = sequence.trim().split(/\s+/).filter(Boolean)
  if (chords.length === 0 || chords.length > 2) return null
  const canonical = chords.map(canonicalChord)
  return canonical.every(Boolean) ? canonical.join(' ') : null
}

/** True when a chord carries Ctrl/Cmd or Alt, so it may fire inside text fields. */
export function hasCommandModifier(chord) {
  return /(^|\+)(Ctrl|Alt)\+/.test(chord || '')
}

/** A single printable key with no Ctrl/Cmd/Alt (WCAG 2.1.4 "character key shortcut"). */
export function isCharacterKeyShortcut(sequence) {
  return (sequence || '').split(' ').every((chord) => {
    if (hasCommandModifier(chord)) return false
    const token = chord.replace(/^Shift\+/, '')
    return isSingleCharacter(token)
  })
}

export function isEditingEvent(event) {
  const path = event.composedPath?.() ?? []
  const target = path[0] ?? event.target
  const element = target?.nodeType === 3 ? target.parentElement : target

  if (element?.isContentEditable) return true

  let editable
  for (const node of path.length > 0 ? path : [element]) {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(node?.tagName) || node?.closest?.('input, textarea, select')) return true

    if (editable === undefined) {
      const host = node?.closest?.('[contenteditable="" i], [contenteditable="true" i], [contenteditable="plaintext-only" i], [contenteditable="false" i]')
      if (host) editable = host.getAttribute('contenteditable').toLowerCase() !== 'false'
    }
  }
  return editable === true
}

/**
 * Index a `{ sequence: actionId }` map: exact bindings plus the first chords
 * of every two-chord sequence.
 */
export function indexKeymap(comboMap = {}) {
  const prefixes = new Set()
  for (const sequence of Object.keys(comboMap)) {
    const space = sequence.indexOf(' ')
    if (space > 0) prefixes.add(sequence.slice(0, space))
  }
  return { bindings: comboMap, prefixes }
}

/**
 * Stateless single-chord lookup. Plain keys are ignored while typing in an
 * editable field; Ctrl/Cmd/Alt combos still fire there.
 */
export function matchChord(event, comboMap, options) {
  if (!event || event.defaultPrevented) return null
  const chord = chordFromEvent(event, options)
  if (!chord || !Object.hasOwn(comboMap, chord)) return null
  if (!hasCommandModifier(chord) && isEditingEvent(event)) return null
  return comboMap[chord]
}

/**
 * One matcher per keyboard listener. `match(event, comboMap)` resolves the
 * event against the user's keymap, including two-chord sequences such as
 * "G I", and returns the action id or null. A sequence must be completed
 * within `chordTimeout` ms; otherwise the second key is matched on its own.
 */
export function createShortcutMatcher({ chordTimeout = 1000, isMac } = {}) {
  let pending = null
  let indexed = null
  let indexedFrom = null

  function reset() {
    pending = null
  }

  function match(event, comboMap = {}) {
    if (!event || event.defaultPrevented) {
      reset()
      return null
    }
    if (MODIFIER_KEYS.has(event.key)) return null
    if (event.repeat) return null
    const chord = chordFromEvent(event, isMac === undefined ? undefined : { isMac })
    if (!chord) {
      reset()
      return null
    }
    if (!hasCommandModifier(chord) && isEditingEvent(event)) {
      reset()
      return null
    }
    if (indexedFrom !== comboMap) {
      indexed = indexKeymap(comboMap)
      indexedFrom = comboMap
    }
    const now = event.timeStamp ?? globalThis.performance?.now?.() ?? Date.now()
    const started = pending
    reset()

    if (started && now - started.at <= chordTimeout) {
      const sequence = `${started.chord} ${chord}`
      if (Object.hasOwn(indexed.bindings, sequence)) return indexed.bindings[sequence]
    }
    if (Object.hasOwn(indexed.bindings, chord)) return indexed.bindings[chord]
    if (indexed.prefixes.has(chord)) pending = { chord, at: now }
    return null
  }

  return { match, reset, isPending: () => pending !== null }
}

/* ── Keyboard list cursor ─────────────────────────────────────────── */

/**
 * The nearest row that survives a removal: the next one after `anchorKey` in
 * `orderedKeys` (or the previous one with `policy: 'previous'`), turning the
 * other way at the list edge. Null when nothing survives.
 */
export function pickSuccessor(orderedKeys, removed, anchorKey, policy = 'next') {
  if (policy === 'list') return null
  const index = orderedKeys.indexOf(anchorKey)
  if (index < 0) return null
  const step = policy === 'previous' ? -1 : 1
  for (let at = index + step; at >= 0 && at < orderedKeys.length; at += step) {
    if (!removed.has(orderedKeys[at])) return orderedKeys[at]
  }
  for (let at = index - step; at >= 0 && at < orderedKeys.length; at -= step) {
    if (!removed.has(orderedKeys[at])) return orderedKeys[at]
  }
  return null
}

/**
 * Where the keyboard cursor sits once `removed` rows leave the list: the gap
 * they leave, described by the surviving rows on either side. `J` then opens
 * `next` and `K` opens `previous`, instead of restarting at the first row.
 */
export function cursorGapAfterRemoval(orderedKeys, removed, anchorKey) {
  const removedSet = removed instanceof Set ? removed : new Set(removed)
  const positions = orderedKeys
    .map((key, index) => (removedSet.has(key) ? index : -1))
    .filter((index) => index >= 0)
  if (positions.length === 0) return null
  const anchorIndex = orderedKeys.indexOf(anchorKey)
  const start = removedSet.has(anchorKey) ? anchorIndex : positions[0]
  let next = null
  for (let at = start + 1; at < orderedKeys.length; at += 1) {
    if (!removedSet.has(orderedKeys[at])) { next = orderedKeys[at]; break }
  }
  let previous = null
  for (let at = start - 1; at >= 0; at -= 1) {
    if (!removedSet.has(orderedKeys[at])) { previous = orderedKeys[at]; break }
  }
  if (next === null && previous === null) return null
  return { next, previous, removed: orderedKeys.filter((key) => removedSet.has(key)) }
}

/**
 * The row index `J` (delta > 0) or `K` should open from a cursor gap, given
 * the current ordered keys; -1 when that neighbour is gone or never existed.
 * Rows that came back (an undo) take precedence: the cursor returns to them.
 */
export function indexFromCursorGap(orderedKeys, gap, delta) {
  if (!gap) return -1
  const restored = (gap.removed || []).map((key) => orderedKeys.indexOf(key)).filter((index) => index >= 0)
  if (restored.length > 0) return delta > 0 ? Math.min(...restored) : Math.max(...restored)
  const target = delta > 0 ? gap.next : gap.previous
  return target == null ? -1 : orderedKeys.indexOf(target)
}
