export const MAIL_SHORTCUTS = Object.freeze({
  j: 'next_mail',
  k: 'prev_mail',
  e: 'archive',
  s: 'toggle_star',
  r: 'reply',
  a: 'reply_all',
  f: 'forward',
  '#': 'delete',
  c: 'compose_new',
})

export const FOLDER_SHORTCUTS = Object.freeze({
  'g i': 'INBOX',
  'g s': 'Sent',
  'g d': 'Drafts',
  'g t': 'Trash',
  'g a': 'Archive',
})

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
 * Create a matcher for one keyboard listener. match(event) returns
 * { action } or { folder } for a complete shortcut, and null otherwise.
 */
export function createShortcutRegistry({ chordTimeout = 1000 } = {}) {
  let pendingSince = null

  function reset() {
    pendingSince = null
  }

  function match(event) {
    if (event.defaultPrevented || event.isComposing || isEditingEvent(event)
      || event.ctrlKey || event.metaKey || event.altKey) {
      reset()
      return null
    }
    if (event.repeat || event.key === 'Shift') return null

    const key = event.key?.toLowerCase()
    const now = event.timeStamp ?? performance.now()
    const chordStarted = pendingSince
    reset()

    // Shift is often required to type '#', but Shift+letter is a distinct shortcut.
    if (event.shiftKey && key !== '#') return null
    if (chordStarted !== null && now - chordStarted <= chordTimeout) {
      const folder = FOLDER_SHORTCUTS[`g ${key}`]
      if (folder) return { folder }
    }

    if (key === 'g') pendingSince = now
    if (Object.hasOwn(MAIL_SHORTCUTS, key)) return { action: MAIL_SHORTCUTS[key] }
    return null
  }

  return { match, reset }
}

/** Format a platform-neutral combo or a space-separated chord for display. */
export function formatShortcut(combo, platform = globalThis.navigator?.platform ?? '') {
  if (!combo) return ''
  const mac = /mac|iphone|ipad|ipod|darwin/i.test(platform)
  return combo.trim().split(/\s+/).map((step) => step.replace(
    /(?:Ctrl|Control|Cmd|Command|Meta|Alt|Shift)\+/gi,
    (modifier) => {
      switch (modifier.toLowerCase()) {
        case 'alt+': return mac ? '⌥' : 'Alt+'
        case 'shift+': return mac ? '⇧' : 'Shift+'
        default: return mac ? '⌘' : 'Ctrl+'
      }
    },
  )).join(' ')
}
