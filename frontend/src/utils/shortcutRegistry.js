// The single-key mail shortcuts and G-chord folder jumps used to live here as
// a second, hard-coded registry that ignored Settings. They are now ordinary
// entries of the shortcut catalogue (utils/keyboardShortcuts.js), matched by
// utils/shortcuts.js.
export { isEditingEvent } from './shortcuts.js'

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
