import assert from 'node:assert/strict'
import test from 'node:test'

const store = new Map()
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
}

const { emptyListReset, sameUnreadToggleContext, toggleUnreadFilter } = await import('./unreadFilterToggle.js')
const { getActiveComboMap, getShortcutKeys, setShortcut } = await import('./keyboardShortcuts.js')
const { createShortcutMatcher } = await import('./shortcuts.js')

test.beforeEach(() => store.clear())

const inbox = { accountId: 1, folder: 'INBOX', listMode: 'folder' }

test('Q01 restores the previous filter on the second press in the same list', () => {
  const first = toggleUnreadFilter({ activeFilter: 'toMe', memory: null, context: inbox })
  assert.equal(first.filter, 'unread')
  assert.deepEqual(first.memory, { ...inbox, previous: 'toMe' })
  const second = toggleUnreadFilter({ activeFilter: first.filter, memory: first.memory, context: inbox })
  assert.deepEqual(second, { filter: 'toMe', memory: null })
})

test('Q01 falls back to All after a context change or a manual unread choice', () => {
  const { memory } = toggleUnreadFilter({ activeFilter: 'suspectedSpam', context: inbox })
  for (const context of [
    { ...inbox, folder: 'Archive' },
    { ...inbox, accountId: 2 },
    { ...inbox, listMode: 'search' },
  ]) {
    assert.equal(sameUnreadToggleContext(memory, context), false)
    assert.equal(toggleUnreadFilter({ activeFilter: 'unread', memory, context }).filter, 'all')
  }
  // Unread chosen from the menu: the toggle has nothing to go back to.
  assert.deepEqual(toggleUnreadFilter({ activeFilter: 'unread', memory: null, context: inbox }), { filter: 'all', memory: null })
  // A folder name compares as given; a missing one means INBOX.
  assert.equal(sameUnreadToggleContext({ accountId: 1, folder: '', listMode: 'folder' }, inbox), true)
})

test('Q01 empty state offers the contextual reset', () => {
  const memory = { ...inbox, previous: 'toMe' }
  assert.deepEqual(emptyListReset({ activeFilter: 'unread', memory, context: inbox }), { kind: 'filter', filter: 'toMe' })
  assert.deepEqual(emptyListReset({ activeFilter: 'unread', memory, context: { ...inbox, folder: 'Sent' } }), { kind: 'filter', filter: 'all' })
  assert.deepEqual(emptyListReset({ activeFilter: 'toMe' }), { kind: 'filter', filter: 'all' })
  assert.deepEqual(emptyListReset({ activeFilter: 'all', activeCategory: 'receipts' }), { kind: 'category', filter: 'all' })
  assert.equal(emptyListReset({ activeFilter: 'all', activeCategory: 'all' }), null)
})

test('Q01 keeps prior binding: a user key on Ctrl+Shift+U wins and Ctrl+U still toggles read', () => {
  const map = getActiveComboMap()
  assert.equal(map['Ctrl+Shift+U'], 'filter_unread')
  assert.equal(map['Ctrl+U'], 'toggle_read')
  assert.deepEqual(getShortcutKeys('filter_unread'), ['Ctrl+Shift+U'])

  setShortcut('archive', { keys: ['Ctrl+Shift+U'] })
  const custom = getActiveComboMap()
  assert.equal(custom['Ctrl+Shift+U'], 'archive')
  assert.equal(custom['Ctrl+U'], 'toggle_read')
})

test('Q01 the modifier shortcut is matched once per press, never on key repeat', () => {
  const matcher = createShortcutMatcher({ isMac: false })
  const map = getActiveComboMap()
  const press = (extra = {}) => matcher.match({ key: 'U', ctrlKey: true, shiftKey: true, ...extra }, map)
  assert.equal(press(), 'filter_unread')
  assert.equal(press({ repeat: true }), null)
})
