import assert from 'node:assert/strict'
import test from 'node:test'

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
}

const {
  findConflict, formatCombo, getActiveComboMap, getShortcuts, isMac, resetAllShortcuts, setShortcut,
} = await import('./keyboardShortcuts.js')
const { createShortcutMatcher } = await import('./shortcuts.js')

const STORAGE_KEY = 'keyboard_shortcuts_global'
const press = (key, extra = {}) => createShortcutMatcher().match({ key, ...extra }, getActiveComboMap())

test.beforeEach(() => store.clear())

test('the default keymap holds every built-in single key', () => {
  const map = getActiveComboMap()
  for (const [key, id] of Object.entries({
    J: 'next_mail', K: 'prev_mail', E: 'archive', S: 'toggle_star', R: 'reply', A: 'reply_all',
    F: 'forward', '#': 'delete', Delete: 'delete', C: 'compose_new', 'Ctrl+R': 'reply',
    'G I': 'go_inbox', 'G S': 'go_sent', 'G D': 'go_drafts', 'G T': 'go_trash', 'G A': 'go_archive',
  })) assert.equal(map[key], id, key)
  assert.equal(map.Backspace, isMac ? 'delete' : undefined)
})

test('disabling archive makes E do nothing (WCAG 2.1.4)', () => {
  assert.equal(press('e'), 'archive')
  setShortcut('archive', { enabled: false })
  assert.equal(press('e'), null)
  assert.equal(getActiveComboMap().E, undefined)
})

test('rebinding delete to Delete alone makes # do nothing', () => {
  setShortcut('delete', { keys: ['Delete'] })
  assert.equal(press('#', { shiftKey: true }), null)
  assert.equal(press('Delete'), 'delete')
})

test('rebinding reply moves R and Ctrl+R to the new key', () => {
  setShortcut('reply', { keys: 'Ctrl+Y' })
  assert.equal(press('r'), null)
  assert.equal(press('y', isMac ? { metaKey: true } : { ctrlKey: true }), 'reply')
})

test('Backspace can be bound on any platform and an empty list clears every key', () => {
  setShortcut('move_to_trash', { enabled: true, keys: ['Backspace'] })
  if (!isMac) assert.equal(press('Backspace'), 'move_to_trash')
  setShortcut('delete', { keys: [] })
  const deleteShortcut = getShortcuts().find((s) => s.id === 'delete')
  assert.deepEqual(deleteShortcut.keys, [])
  assert.equal(deleteShortcut.isCustom, true)
  assert.equal(press('Delete'), null)
})

test('legacy single-key overrides migrate to key lists', () => {
  store.set(STORAGE_KEY, JSON.stringify({
    archive: { keys: 'Y' },
    reply: { keys: null },
    advanced_search: { keys: 'Shift+?', enabled: true },
  }))
  const byId = Object.fromEntries(getShortcuts().map((s) => [s.id, s]))
  assert.deepEqual(byId.archive.keys, ['Y'])
  assert.deepEqual(byId.reply.keys, [])
  assert.deepEqual(byId.advanced_search.keys, ['?'])
  assert.equal(press('?', { shiftKey: true }), 'advanced_search')
  setShortcut('archive', { enabled: false })
  assert.deepEqual(JSON.parse(store.get(STORAGE_KEY)).archive, { keys: ['Y'], enabled: false })
})

test('conflicts cover shared keys and sequence prefixes', () => {
  assert.equal(findConflict('E', 'toggle_star'), 'archive')
  assert.equal(findConflict('G', 'archive'), 'go_inbox')
  assert.equal(findConflict('G X', 'archive'), null)
  assert.equal(findConflict('S', 'archive'), 'toggle_star')
  setShortcut('toggle_star', { enabled: false })
  assert.equal(findConflict('S', 'archive'), null)
  resetAllShortcuts()
  assert.equal(findConflict('S', 'archive'), 'toggle_star')
})

test('formats sequences one step at a time', () => {
  assert.equal(formatCombo('G I'), 'G I')
  assert.equal(formatCombo('Ctrl+Shift+R'), isMac ? '⌘⇧R' : 'Ctrl+Shift+R')
  assert.equal(formatCombo('Ctrl++'), isMac ? '⌘+' : 'Ctrl++')
  assert.equal(formatCombo(''), '')
})

// Labels reach t() as variables, so the i18n scanner and check:translations
// never see them; a label missing from a catalog shows up in English.
test('every shortcut and category label is translated in all locales', async () => {
  const { readdir, readFile } = await import('node:fs/promises')
  const { SHORTCUT_CATEGORIES, SHORTCUT_DEFINITIONS } = await import('./keyboardShortcuts.js')
  const localesDir = new URL('../locales/', import.meta.url)
  const labels = [...SHORTCUT_CATEGORIES, ...SHORTCUT_DEFINITIONS].map(({ label }) => label)
  const locales = (await readdir(localesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  assert.ok(locales.length > 1)
  for (const { name } of locales) {
    const catalog = JSON.parse(await readFile(new URL(`${name}/translation.json`, localesDir), 'utf8'))
    const missing = labels.filter((label) => typeof catalog[label] !== 'string' || !catalog[label].trim())
    assert.deepEqual(missing, [], `${name} is missing shortcut labels`)
  }
})
