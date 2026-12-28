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
  READER_FOCUS_HIDDEN_BARS, canUseReaderFocus, readerFocusListScroll, readerFocusReturnTarget,
} = await import('./readerFocus.js')
const { getActiveComboMap, setShortcut } = await import('./keyboardShortcuts.js')
const { createShortcutMatcher } = await import('./shortcuts.js')

test.beforeEach(() => store.clear())

const mail = { id: '7', mailbox: 'INBOX' }

test('focus reading only applies to a message open in the reading pane', () => {
  assert.equal(canUseReaderFocus({ selectedMail: mail }), true)
  for (const blocked of [
    { selectedMail: null },
    { selectedMail: mail, activeTabId: 'tab-1' },
    { selectedMail: mail, composing: true },
    { selectedMail: mail, importPreview: true },
    { selectedMail: mail, mailFullscreen: true },
    { selectedMail: mail, hasMailSource: false },
    { selectedMail: mail, keyringBlocked: true },
  ]) assert.equal(canUseReaderFocus(blocked), false, JSON.stringify(blocked))
  assert.deepEqual([...READER_FOCUS_HIDDEN_BARS], ['mailboxes', 'maillist', 'tabs'])
})

test('the list scroll comes back only for the same message in the same account', () => {
  const snapshot = { accountId: 1, mailKey: 'INBOX:7', listScroll: 480 }
  assert.equal(readerFocusListScroll(snapshot, { accountId: 1, mailKey: 'INBOX:7' }), 480)
  assert.equal(readerFocusListScroll(snapshot, { accountId: 1, mailKey: 'INBOX:8' }), null)
  assert.equal(readerFocusListScroll(snapshot, { accountId: 2, mailKey: 'INBOX:7' }), null)
  assert.equal(readerFocusListScroll({ ...snapshot, listScroll: null }, { accountId: 1, mailKey: 'INBOX:7' }), null)
  assert.equal(readerFocusListScroll(null, {}), null)
})

test('focus returns to the entry element only while it is usable', () => {
  const fallback = { focus() {} }
  const node = (overrides = {}) => ({ isConnected: true, focus() {}, closest: () => null, ...overrides })
  const live = node()
  assert.equal(readerFocusReturnTarget({ returnFocus: live }, fallback), live)
  assert.equal(readerFocusReturnTarget({ returnFocus: node({ isConnected: false }) }, fallback), fallback)
  assert.equal(readerFocusReturnTarget({ returnFocus: node({ closest: () => ({}) }) }, fallback), fallback)
  assert.equal(readerFocusReturnTarget({ returnFocus: null }, fallback), fallback)
  assert.equal(readerFocusReturnTarget(null, null), null)
})

test('custom_z_wins_and_ime_is_ignored', () => {
  assert.equal(getActiveComboMap().Z, 'reader_focus')
  setShortcut('archive', { keys: ['E', 'Z'] })
  assert.equal(getActiveComboMap().Z, 'archive')
  store.clear()

  const map = getActiveComboMap()
  const matcher = createShortcutMatcher({ isMac: false })
  const field = { tagName: 'INPUT', closest: () => field }
  // Typing in a field, or composing with an IME, never toggles focus reading.
  assert.equal(matcher.match({ key: 'z', target: field }, map), null)
  assert.equal(matcher.match({ key: 'z', isComposing: true, target: null }, map), null)
  assert.equal(matcher.match({ key: 'z', target: null }, map), 'reader_focus')
})
