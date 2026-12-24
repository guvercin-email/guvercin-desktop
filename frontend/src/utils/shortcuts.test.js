import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canonicalChord, canonicalSequence, chordFromEvent, createShortcutMatcher, cursorGapAfterRemoval,
  indexFromCursorGap, isCharacterKeyShortcut, pickSuccessor,
} from './shortcuts.js'

const win = { isMac: false }
const mac = { isMac: true }

test('normalises international layouts to the shortcut they mean', () => {
  const cases = [
    ['Turkish-Q AltGr+3 on Windows', { key: '#', code: 'Digit3', ctrlKey: true, altKey: true }, win, '#'],
    ['Turkish-Q AltGr+3 reported as AltGraph', { key: '#', code: 'Digit3', getModifierState: (m) => m === 'AltGraph' }, win, '#'],
    ['Turkish-Q Option+3 on macOS', { key: '#', code: 'Digit3', altKey: true }, mac, '#'],
    ['Turkish-Q dotless ı', { key: 'ı', code: 'KeyI' }, win, 'I'],
    ['Turkish-Q dotted İ', { key: 'İ', code: 'Quote', shiftKey: true }, win, 'Shift+I'],
    ['French AZERTY AltGr+3', { key: '#', code: 'Digit3', ctrlKey: true, altKey: true }, win, '#'],
    ['French AZERTY A key', { key: 'a', code: 'KeyQ' }, win, 'A'],
    ['German QWERTZ # key', { key: '#', code: 'Backslash' }, win, '#'],
    ['Arabic J key', { key: 'ت', code: 'KeyJ' }, win, 'J'],
    ['Arabic K key', { key: 'ن', code: 'KeyK' }, win, 'K'],
    ['Russian E key', { key: 'у', code: 'KeyE' }, win, 'E'],
    ['Greek G key', { key: 'γ', code: 'KeyG' }, win, 'G'],
    ['Hebrew I key', { key: 'ן', code: 'KeyI' }, win, 'I'],
    ['Russian Ctrl+R', { key: 'к', code: 'KeyR', ctrlKey: true }, win, 'Ctrl+R'],
    ['Arabic Cmd+R', { key: 'ق', code: 'KeyR', metaKey: true }, mac, 'Ctrl+R'],
    ['US Shift+3', { key: '#', code: 'Digit3', shiftKey: true }, win, '#'],
    ['US Shift+/', { key: '?', code: 'Slash', shiftKey: true }, win, '?'],
    ['Shift+letter stays distinct', { key: 'S', code: 'KeyS', shiftKey: true }, win, 'Shift+S'],
    ['Delete', { key: 'Delete', code: 'Delete' }, win, 'Delete'],
    ['Backspace is a normal key', { key: 'Backspace', code: 'Backspace' }, win, 'Backspace'],
    ['Ctrl+Backspace', { key: 'Backspace', code: 'Backspace', ctrlKey: true }, win, 'Ctrl+Backspace'],
    ['Ctrl+Alt+digit keeps its modifiers', { key: '1', code: 'Digit1', ctrlKey: true, altKey: true }, win, 'Ctrl+Alt+1'],
    ['Space', { key: ' ', code: 'Space' }, win, 'Space'],
  ]
  for (const [name, event, options, expected] of cases) {
    assert.equal(chordFromEvent(event, options), expected, name)
  }
})

test('rejects events that cannot be shortcuts', () => {
  assert.equal(chordFromEvent({ key: 'e', keyCode: 229 }, win), null)
  assert.equal(chordFromEvent({ key: 'e', isComposing: true }, win), null)
  assert.equal(chordFromEvent({ key: 'e', nativeEvent: { isComposing: true } }, win), null)
  assert.equal(chordFromEvent({ key: 'Shift', shiftKey: true }, win), null)
  assert.equal(chordFromEvent({ key: 'AltGraph' }, win), null)
  assert.equal(chordFromEvent({ key: 'Dead', code: 'KeyE', altKey: true }, mac), null)
  // The platform's non-primary modifier.
  assert.equal(chordFromEvent({ key: 'e', metaKey: true }, win), null)
  assert.equal(chordFromEvent({ key: 'e', ctrlKey: true }, mac), null)
  // AltGr + a plain letter is ambiguous with Ctrl+Alt+letter.
  assert.equal(chordFromEvent({ key: 'e', ctrlKey: true, altKey: true, getModifierState: (m) => m === 'AltGraph' }, win), null)
})

test('canonicalises stored keys and sequences', () => {
  assert.equal(canonicalChord('ctrl+shift+r'), 'Ctrl+Shift+R')
  assert.equal(canonicalChord('Shift+?'), '?')
  assert.equal(canonicalChord('Shift+3'), '3')
  assert.equal(canonicalChord('cmd+,'), 'Ctrl+,')
  assert.equal(canonicalChord('Ctrl++'), 'Ctrl++')
  assert.equal(canonicalChord('Space'), 'Space')
  assert.equal(canonicalChord('ı'), 'I')
  assert.equal(canonicalSequence('g  i'), 'G I')
  assert.equal(canonicalSequence('G ı'), 'G I')
  assert.equal(canonicalSequence('a b c'), null)
  assert.equal(canonicalSequence(''), null)
  assert.equal(canonicalSequence(null), null)
  assert.equal(isCharacterKeyShortcut('E'), true)
  assert.equal(isCharacterKeyShortcut('G I'), true)
  assert.equal(isCharacterKeyShortcut('#'), true)
  assert.equal(isCharacterKeyShortcut('Ctrl+R'), false)
  assert.equal(isCharacterKeyShortcut('Delete'), false)
})

test('the matcher reaches G I through the Turkish dotless i and an Arabic layout', () => {
  const keymap = { 'G I': 'go_inbox', J: 'next_mail', '#': 'delete' }
  const turkish = createShortcutMatcher(win)
  assert.equal(turkish.match({ key: 'g', code: 'KeyG', timeStamp: 0 }, keymap), null)
  assert.equal(turkish.match({ key: 'ı', code: 'KeyI', timeStamp: 200 }, keymap), 'go_inbox')
  const arabic = createShortcutMatcher(win)
  assert.equal(arabic.match({ key: 'ل', code: 'KeyG', timeStamp: 0 }, keymap), null)
  assert.equal(arabic.match({ key: 'ه', code: 'KeyI', timeStamp: 100 }, keymap), 'go_inbox')
  assert.equal(arabic.match({ key: 'ت', code: 'KeyJ', timeStamp: 300 }, keymap), 'next_mail')
  assert.equal(arabic.match({ key: '#', code: 'Digit3', ctrlKey: true, altKey: true }, keymap), 'delete')
})

test('the matcher only knows the keys it is given', () => {
  const matcher = createShortcutMatcher(win)
  assert.equal(matcher.match({ key: 'e' }, { E: 'archive' }), 'archive')
  assert.equal(matcher.match({ key: 'e' }, {}), null)
  assert.equal(matcher.match({ key: '#', shiftKey: true }, { Delete: 'delete' }), null)
  assert.equal(matcher.match({ key: 'Backspace' }, { Backspace: 'delete' }), 'delete')
  // Without a sequence starting with G, a lone G does not wait for a second key.
  matcher.match({ key: 'g', timeStamp: 0 }, { S: 'toggle_star' })
  assert.equal(matcher.isPending(), false)
})

test('pickSuccessor finds the nearest survivor in the policy direction', () => {
  const keys = ['a', 'b', 'c', 'd', 'e']
  assert.equal(pickSuccessor(keys, new Set(['c']), 'c'), 'd')
  assert.equal(pickSuccessor(keys, new Set(['c']), 'c', 'previous'), 'b')
  assert.equal(pickSuccessor(keys, new Set(['c', 'd']), 'c'), 'e')
  assert.equal(pickSuccessor(keys, new Set(['e']), 'e'), 'd')
  assert.equal(pickSuccessor(keys, new Set(['a']), 'a', 'previous'), 'b')
  assert.equal(pickSuccessor(keys, new Set(keys), 'c'), null)
  assert.equal(pickSuccessor(keys, new Set(['c']), 'c', 'list'), null)
  assert.equal(pickSuccessor(keys, new Set(['c']), 'zz'), null)
  // Property: never returns a removed key; only null when everything went.
  for (let mask = 1; mask < 32; mask += 1) {
    const removed = new Set(keys.filter((_, index) => mask & (1 << index)))
    for (const anchor of removed) {
      const next = pickSuccessor(keys, removed, anchor)
      assert.equal(next !== null && removed.has(next), false)
      assert.equal(next === null, removed.size === keys.length)
    }
  }
})

test('cursor gap keeps J/K next to the removed rows', () => {
  const before = ['a', 'b', 'c', 'd', 'e']
  const gap = cursorGapAfterRemoval(before, new Set(['c']), 'c')
  assert.deepEqual(gap, { next: 'd', previous: 'b', removed: ['c'] })
  const after = ['a', 'b', 'd', 'e']
  assert.equal(indexFromCursorGap(after, gap, 1), 2)
  assert.equal(indexFromCursorGap(after, gap, -1), 1)
  // Bulk removal without an anchor: the gap opens at the first removed row.
  assert.deepEqual(cursorGapAfterRemoval(before, ['b', 'd'], null), { next: 'c', previous: 'a', removed: ['b', 'd'] })
  // At the end of the list there is nothing below the gap.
  const tail = cursorGapAfterRemoval(before, new Set(['e']), 'e')
  assert.deepEqual(tail, { next: null, previous: 'd', removed: ['e'] })
  assert.equal(indexFromCursorGap(['a', 'b', 'c', 'd'], tail, 1), -1)
  assert.equal(indexFromCursorGap(['a', 'b', 'c', 'd'], tail, -1), 3)
  assert.equal(cursorGapAfterRemoval(before, new Set(before), 'a'), null)
  assert.equal(cursorGapAfterRemoval(before, new Set(), 'a'), null)
  assert.equal(indexFromCursorGap(after, null, 1), -1)
  // After an undo the restored row is where the cursor goes back to.
  assert.equal(indexFromCursorGap(before, gap, 1), 2)
  assert.equal(indexFromCursorGap(before, gap, -1), 2)
})
