import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createShortcutRegistry, formatShortcut } from './shortcutRegistry.js'

test('matches every single-key mail action', () => {
  const { match } = createShortcutRegistry()
  const shortcuts = {
    j: 'next_mail', k: 'prev_mail', e: 'archive', s: 'toggle_star',
    r: 'reply', a: 'reply_all', f: 'forward', '#': 'delete', c: 'compose_new',
  }
  for (const [key, action] of Object.entries(shortcuts)) {
    assert.deepEqual(match({ key }), { action })
  }
  assert.deepEqual(match({ key: 'J' }), { action: 'next_mail' })
  assert.deepEqual(match({ key: '#', shiftKey: true }), { action: 'delete' })
  assert.equal(match({ key: 'S', shiftKey: true }), null)
  assert.equal(match({ key: 'Enter' }), null)
})

test('matches every folder chord and consumes its second key', () => {
  const { match } = createShortcutRegistry()
  for (const [key, folder] of Object.entries({
    i: 'INBOX', s: 'Sent', d: 'Drafts', t: 'Trash', a: 'Archive',
  })) {
    assert.equal(match({ key: 'g', timeStamp: 10 }), null)
    assert.deepEqual(match({ key, timeStamp: 20 }), { folder })
    assert.equal(match({ key: 'i', timeStamp: 30 }), null)
  }
})

test('respects the configured chord window and falls back to single keys', () => {
  const { match, reset } = createShortcutRegistry({ chordTimeout: 50 })
  match({ key: 'g', timeStamp: 10 })
  assert.deepEqual(match({ key: 's', timeStamp: 60 }), { folder: 'Sent' })
  match({ key: 'g', timeStamp: 100 })
  assert.deepEqual(match({ key: 's', timeStamp: 151 }), { action: 'toggle_star' })
  match({ key: 'g', timeStamp: 200 })
  assert.deepEqual(match({ key: 'j', timeStamp: 225 }), { action: 'next_mail' })
  assert.equal(match({ key: 'i', timeStamp: 230 }), null)
  match({ key: 'g', timeStamp: 300 })
  reset()
  assert.equal(match({ key: 'i', timeStamp: 310 }), null)
})

test('uses a one-second default timeout and keeps registry state independent', () => {
  const first = createShortcutRegistry()
  const second = createShortcutRegistry()
  first.match({ key: 'g', timeStamp: 0 })
  assert.equal(second.match({ key: 'i', timeStamp: 10 }), null)
  assert.deepEqual(first.match({ key: 'i', timeStamp: 999 }), { folder: 'INBOX' })
  first.match({ key: 'g', timeStamp: 2000 })
  assert.equal(first.match({ key: 'i', timeStamp: 3001 }), null)
})

test('ignores ineligible events and does not extend chords on key repeat', () => {
  const { match } = createShortcutRegistry({ chordTimeout: 50 })
  for (const flag of ['ctrlKey', 'metaKey', 'altKey', 'isComposing', 'defaultPrevented']) {
    match({ key: 'g', timeStamp: 10 })
    assert.equal(match({ key: 's', timeStamp: 20, [flag]: true }), null)
    assert.equal(match({ key: 'i', timeStamp: 30 }), null)
  }
  match({ key: 'g', timeStamp: 100 })
  assert.equal(match({ key: 'g', repeat: true, timeStamp: 140 }), null)
  assert.equal(match({ key: 'i', timeStamp: 151 }), null)
  assert.equal(match({ key: 'r', repeat: true }), null)
})

test('ignores editors and their descendants, including shadow DOM targets', (t) => {
  const { window } = new JSDOM(`
    <input><textarea></textarea><select><option>Option</option></select>
    <div contenteditable><span id="rich">Text</span><span contenteditable="false" id="plain">Plain</span></div>
    <div contenteditable="plaintext-only" id="text">Text</div><div id="shadow"></div>
  `)
  t.after(() => window.close())
  const { document } = window
  const shadow = document.querySelector('#shadow').attachShadow({ mode: 'open' })
  shadow.innerHTML = '<input>'
  const { match } = createShortcutRegistry()
  let result
  document.addEventListener('keydown', (event) => { result = match(event) })

  for (const editor of [...document.querySelectorAll('input, textarea, select, option, #rich, #text'), shadow.firstElementChild]) {
    match({ key: 'g' })
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 's', bubbles: true, composed: true }))
    assert.equal(result, null)
    assert.equal(match({ key: 'i' }), null)
    assert.equal(match({ key: 'j', target: editor }), null)
  }

  assert.deepEqual(match({ key: 'j', target: document.querySelector('#plain') }), { action: 'next_mail' })
})

test('formats platform-specific modifier labels and preserves plain chords', () => {
  assert.equal(formatShortcut('Ctrl+Shift+R', 'MacIntel'), '⌘⇧R')
  assert.equal(formatShortcut('Cmd+K', 'macOS'), '⌘K')
  assert.equal(formatShortcut('Ctrl+K', 'Win32'), 'Ctrl+K')
  assert.equal(formatShortcut('Ctrl+Alt+K', 'Linux'), 'Ctrl+Alt+K')
  assert.equal(formatShortcut('g i', 'macOS'), 'g i')
  assert.equal(formatShortcut('#', 'Windows'), '#')
  assert.equal(formatShortcut(null, 'Windows'), '')
})
