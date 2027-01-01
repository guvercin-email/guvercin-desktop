import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import {
  DEFAULT_CHORDS,
  DEFAULT_CHORD_TIMEOUT_MS,
  createChordEngine,
  hasBlockingModifier,
  isEditableTarget,
  normalizeChordKey,
  parseChord,
} from './chordShortcuts.js'

/** A manual scheduler: timers only fire when the test advances the clock. */
function fakeClock() {
  let now = 0
  let nextId = 1
  const timers = new Map()
  return {
    setTimer(callback, ms) {
      const id = nextId++
      timers.set(id, { at: now + ms, callback })
      return id
    },
    clearTimer(id) {
      timers.delete(id)
    },
    advance(ms) {
      now += ms
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= now && timers.has(id)) {
          timers.delete(id)
          timer.callback()
        }
      }
    },
    pending: () => timers.size,
  }
}

function keydown(key, extra = {}) {
  const event = {
    key,
    code: extra.code,
    target: extra.target ?? null,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    ...extra,
  }
  event.preventDefault = () => { event.defaultPrevented = true }
  return event
}

function setup(options = {}) {
  const clock = fakeClock()
  const matches = []
  const prefixes = []
  const cancels = []
  const engine = createChordEngine({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onMatch: (match) => matches.push(match),
    onPrefixChange: (prefix) => prefixes.push(prefix),
    onCancel: (reason) => cancels.push(reason),
    ...options,
  })
  const press = (key, extra) => engine.handleKeyDown(keydown(key, extra))
  return { engine, clock, matches, prefixes, cancels, press }
}

function dom(t, markup) {
  const { window } = new JSDOM(`<!doctype html><body>${markup}</body>`)
  t.after(() => window.close())
  return window.document
}

/* ── Chord matching ───────────────────────────────────────────────── */

test('every built-in g-chord resolves to its navigation action', () => {
  const expected = {
    i: 'inbox', s: 'sent', d: 'drafts', a: 'archive', c: 'calendar', k: 'contacts',
    t: 'tasks', r: 'reading_list', v: 'cold_vault', h: 'inbox_health', ',': 'settings',
  }
  assert.equal(DEFAULT_CHORDS.length, Object.keys(expected).length)
  for (const [second, action] of Object.entries(expected)) {
    const { press, matches } = setup()
    const first = press('g')
    assert.equal(first.type, 'prefix')
    assert.equal(first.consumed, true)
    const result = press(second)
    assert.equal(result.type, 'match', `g ${second}`)
    assert.equal(result.action, action)
    assert.equal(result.consumed, true)
    assert.deepEqual(matches.map((m) => m.action), [action])
  }
})

test('a match returns the engine to idle and notifies prefix changes in order', () => {
  const { engine, press, prefixes, clock } = setup()
  press('g')
  assert.equal(engine.getPrefix(), 'g')
  assert.equal(clock.pending(), 1)
  press('i')
  assert.equal(engine.getPrefix(), null)
  assert.equal(clock.pending(), 0, 'the timeout is cleared on a match')
  assert.deepEqual(prefixes, ['g', null])
})

test('consumed keys have preventDefault called; ignored keys are left alone', () => {
  const { engine } = setup()
  const g = keydown('g')
  engine.handleKeyDown(g)
  assert.equal(g.defaultPrevented, true)
  const i = keydown('i')
  engine.handleKeyDown(i)
  assert.equal(i.defaultPrevented, true)
  const j = keydown('j')
  assert.equal(engine.handleKeyDown(j).type, 'ignored')
  assert.equal(j.defaultPrevented, false)
})

test('the second key alone, or a non-prefix key, does nothing', () => {
  const { press, matches, prefixes } = setup()
  assert.equal(press('i').type, 'ignored')
  assert.equal(press('x').reason, 'unbound')
  assert.deepEqual(matches, [])
  assert.deepEqual(prefixes, [])
})

test('Caps Lock, Turkish-Q and non-Latin layouts still reach the chord', () => {
  const caps = setup()
  caps.press('G')
  assert.equal(caps.press('I').action, 'inbox')

  const turkish = setup()
  turkish.press('g')
  assert.equal(turkish.press('ı').action, 'inbox')

  const cyrillic = setup()
  assert.equal(cyrillic.press('п', { code: 'KeyG' }).type, 'prefix')
  assert.equal(cyrillic.press('ш', { code: 'KeyI' }).action, 'inbox')
})

test('Shift+letter is a different shortcut and never arms or completes a chord', () => {
  const { press, matches } = setup()
  assert.equal(press('G', { shiftKey: true }).reason, 'shift')
  press('g')
  const result = press('I', { shiftKey: true })
  assert.equal(result.type, 'cancelled')
  assert.deepEqual(matches, [])
})

test('key auto-repeat neither completes nor cancels a pending chord', () => {
  const { engine, press } = setup()
  press('g')
  assert.equal(press('g', { repeat: true }).reason, 'repeat')
  assert.equal(engine.getPrefix(), 'g')
  assert.equal(press('s').action, 'sent')
})

test('events another handler already consumed are skipped', () => {
  const { engine, press } = setup()
  assert.equal(press('g', { defaultPrevented: true }).reason, 'handled')
  assert.equal(engine.getPrefix(), null)
})

test('IME composition is never treated as a chord', () => {
  const { engine, press } = setup()
  assert.equal(press('g', { isComposing: true }).reason, 'composing')
  assert.equal(press('g', { keyCode: 229 }).reason, 'composing')
  assert.equal(engine.getPrefix(), null)
})

/* ── Timeout ──────────────────────────────────────────────────────── */

test('the prefix expires after the default 1200 ms timeout', () => {
  const { engine, press, clock, cancels, matches } = setup()
  assert.equal(engine.timeoutMs, DEFAULT_CHORD_TIMEOUT_MS)
  assert.equal(DEFAULT_CHORD_TIMEOUT_MS, 1200)
  press('g')
  clock.advance(1199)
  assert.equal(engine.getPrefix(), 'g')
  clock.advance(1)
  assert.equal(engine.getPrefix(), null)
  assert.deepEqual(cancels, ['timeout'])
  assert.equal(press('i').type, 'ignored', 'a late second key is a plain key again')
  assert.deepEqual(matches, [])
})

test('a custom timeout is honoured and re-arming restarts the clock', () => {
  const { engine, press, clock } = setup({ timeoutMs: 300 })
  assert.equal(engine.timeoutMs, 300)
  press('g')
  clock.advance(299)
  press('Escape')
  press('g')
  clock.advance(299)
  assert.equal(engine.getPrefix(), 'g', 'the second arm has its own full window')
  clock.advance(1)
  assert.equal(engine.getPrefix(), null)
})

test('invalid timeouts fall back to the default', () => {
  for (const timeoutMs of [0, -5, Number.NaN, Infinity]) {
    assert.equal(setup({ timeoutMs }).engine.timeoutMs, DEFAULT_CHORD_TIMEOUT_MS)
  }
})

test('the default scheduler uses real timers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const engine = createChordEngine()
  engine.handleKeyDown(keydown('g'))
  t.mock.timers.tick(DEFAULT_CHORD_TIMEOUT_MS - 1)
  assert.equal(engine.getPrefix(), 'g')
  t.mock.timers.tick(1)
  assert.equal(engine.getPrefix(), null)
  engine.destroy()
})

/* ── Cancellation ─────────────────────────────────────────────────── */

test('Escape cancels a pending chord and is consumed', () => {
  const { engine, press, cancels, matches, clock } = setup()
  press('g')
  const escape = keydown('Escape')
  const result = engine.handleKeyDown(escape)
  assert.equal(result.type, 'cancelled')
  assert.equal(result.reason, 'escape')
  assert.equal(escape.defaultPrevented, true)
  assert.equal(engine.getPrefix(), null)
  assert.equal(clock.pending(), 0)
  assert.equal(press('i').type, 'ignored')
  assert.deepEqual(cancels, ['escape'])
  assert.deepEqual(matches, [])
})

test('Escape with no pending chord is left for other handlers', () => {
  const { engine } = setup()
  const escape = keydown('Escape')
  assert.equal(engine.handleKeyDown(escape).type, 'ignored')
  assert.equal(escape.defaultPrevented, false)
})

test('an unknown second key cancels without swallowing the key', () => {
  const { engine, press, cancels, matches } = setup()
  press('g')
  const stray = keydown('x')
  const result = engine.handleKeyDown(stray)
  assert.equal(result.type, 'cancelled')
  assert.equal(result.reason, 'unknown')
  assert.equal(stray.defaultPrevented, false)
  assert.equal(press('i').type, 'ignored')
  assert.deepEqual(cancels, ['unknown'])
  assert.deepEqual(matches, [])
})

test('pressing a bare modifier mid-chord keeps the chord armed', () => {
  const { engine, press } = setup()
  press('g')
  for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) {
    assert.equal(press(key).reason, 'modifier-key')
  }
  assert.equal(engine.getPrefix(), 'g')
  assert.equal(press('d').action, 'drafts')
})

test('cancel() is idempotent and reports whether a chord was pending', () => {
  const { engine, press, cancels } = setup()
  assert.equal(engine.cancel(), false)
  press('g')
  assert.equal(engine.cancel(), true)
  assert.equal(engine.cancel(), false)
  assert.deepEqual(cancels, ['manual'])
})

/* ── Modifier guard ───────────────────────────────────────────────── */

test('Ctrl, Meta and Alt combos never arm a chord', () => {
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    const { engine, press, prefixes } = setup()
    const result = press('g', { [modifier]: true })
    assert.equal(result.type, 'ignored', modifier)
    assert.equal(result.reason, 'modifier')
    assert.equal(engine.getPrefix(), null)
    assert.deepEqual(prefixes, [])
  }
})

test('a modifier combo during a pending chord cancels it and passes through', () => {
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    const { engine, press, cancels, matches } = setup()
    press('g')
    const event = keydown('i', { [modifier]: true })
    const result = engine.handleKeyDown(event)
    assert.equal(result.type, 'cancelled', modifier)
    assert.equal(result.reason, 'modifier')
    assert.equal(event.defaultPrevented, false, 'Ctrl+I etc. still reach the app')
    assert.deepEqual(cancels, ['modifier'])
    assert.deepEqual(matches, [])
  }
})

test('hasBlockingModifier only counts Ctrl, Meta and Alt', () => {
  assert.equal(hasBlockingModifier({ ctrlKey: true }), true)
  assert.equal(hasBlockingModifier({ metaKey: true }), true)
  assert.equal(hasBlockingModifier({ altKey: true }), true)
  assert.equal(hasBlockingModifier({ shiftKey: true }), false)
  assert.equal(hasBlockingModifier(null), false)
})

/* ── Editable targets ─────────────────────────────────────────────── */

test('isEditableTarget recognises form fields, editors and keyboard-owning containers', (t) => {
  const document = dom(t, `
    <input id="text"><input id="check" type="checkbox"><textarea id="area"></textarea>
    <select id="pick"><option>a</option></select>
    <div contenteditable id="editor"><p id="para">Hello <b id="bold">world</b></p></div>
    <div contenteditable="false" id="readonly">Read only</div>
    <div contenteditable="true"><span contenteditable="false"><i id="island">x</i></span></div>
    <div role="textbox" id="aria-textbox"></div><div role="combobox"><span id="in-combo">v</span></div>
    <dialog open><button id="in-dialog">OK</button></dialog>
    <div role="dialog"><a id="in-role-dialog" href="#x">x</a></div>
    <div role="alertdialog"><button id="in-alert">Yes</button></div>
    <ul role="menu"><li role="menuitem" id="menuitem">Open</li></ul>
    <div role="listbox"><div role="option" id="option">One</div></div>
    <main><button id="plain-button">Go</button><div id="plain-div">List</div></main>
  `)
  const el = (id) => document.getElementById(id)

  for (const id of ['text', 'check', 'area', 'pick', 'editor', 'para', 'bold', 'aria-textbox', 'in-combo',
    'in-dialog', 'in-role-dialog', 'in-alert', 'menuitem', 'option']) {
    assert.equal(isEditableTarget(el(id)), true, id)
  }
  assert.equal(isEditableTarget(el('bold').firstChild), true, 'text nodes resolve to their parent')
  assert.equal(isEditableTarget(el('island')), true, 'inside an editable host overall')

  for (const id of ['readonly', 'plain-button', 'plain-div']) {
    assert.equal(isEditableTarget(el(id)), false, id)
  }
  assert.equal(isEditableTarget(document.body), false)
  assert.equal(isEditableTarget(document), false)
  assert.equal(isEditableTarget(null), false)
  assert.equal(isEditableTarget(undefined), false)
  assert.equal(isEditableTarget('input'), false)
})

test('chords typed into editable targets are suppressed', (t) => {
  const document = dom(t, `
    <input id="search"><textarea id="body"></textarea><div contenteditable id="editor"></div>
    <dialog open><button id="confirm">OK</button></dialog><div role="menu"><button id="item">Item</button></div>
  `)
  for (const id of ['search', 'body', 'editor', 'confirm', 'item']) {
    const { engine, press, matches, prefixes } = setup()
    const target = document.getElementById(id)
    const first = keydown('g', { target })
    const result = engine.handleKeyDown(first)
    assert.equal(result.type, 'ignored', id)
    assert.equal(result.reason, 'editable')
    assert.equal(first.defaultPrevented, false, 'the letter still types')
    press('i', { target })
    assert.deepEqual(matches, [], id)
    assert.deepEqual(prefixes, [], id)
  }
})

test('moving focus into a field mid-chord cancels the chord', (t) => {
  const document = dom(t, '<input id="search"><div id="list"></div>')
  const { engine, press, cancels, matches } = setup()
  press('g', { target: document.getElementById('list') })
  const result = press('i', { target: document.getElementById('search') })
  assert.equal(result.type, 'cancelled')
  assert.equal(result.reason, 'editable')
  assert.equal(engine.getPrefix(), null)
  assert.deepEqual(cancels, ['editable'])
  assert.deepEqual(matches, [])
})

test('the composed path wins over event.target (shadow DOM retargeting)', (t) => {
  const document = dom(t, '<div id="host"></div><input id="inner">')
  const { engine } = setup()
  const event = keydown('g', { target: document.getElementById('host') })
  event.composedPath = () => [document.getElementById('inner')]
  assert.equal(engine.handleKeyDown(event).reason, 'editable')
})

test('real DOM keyboard events work end to end', (t) => {
  const document = dom(t, '<main id="app" tabindex="-1"></main><input id="field">')
  const window = document.defaultView
  const { engine, matches } = setup()
  window.addEventListener('keydown', (event) => engine.handleKeyDown(event))
  const fire = (id, key) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    document.getElementById(id).dispatchEvent(event)
    return event
  }
  assert.equal(fire('app', 'g').defaultPrevented, true)
  assert.equal(fire('app', 'c').defaultPrevented, true)
  fire('field', 'g')
  fire('field', 'c')
  assert.deepEqual(matches.map((m) => m.action), ['calendar'])
})

/* ── Custom chord registration ────────────────────────────────────── */

test('custom chords can be registered, used and unregistered', () => {
  const { engine, press, matches } = setup()
  const off = engine.register({ keys: 'g p', action: 'spam', label: 'Spam' })
  press('g')
  assert.equal(press('p').action, 'spam')
  off()
  press('g')
  assert.equal(press('p').type, 'cancelled')
  assert.deepEqual(matches.map((m) => m.action), ['spam'])
})

test('a new prefix key can be introduced by registration', () => {
  const { engine, press, matches } = setup({ chords: [] })
  assert.equal(press('g').type, 'ignored', 'no chords, no prefix')
  engine.register({ keys: ['y', 'n'], action: 'new_note' })
  assert.equal(engine.isPrefix('y'), true)
  press('y')
  assert.equal(press('n').action, 'new_note')
  assert.equal(matches[0].label, 'new_note', 'label defaults to the action id')
})

test('duplicate registration throws unless replace is requested', () => {
  const { engine, press } = setup()
  assert.throws(() => engine.register({ keys: 'g i', action: 'other' }), /already registered/)
  engine.register({ keys: 'G I', action: 'priority_inbox' }, { replace: true })
  press('g')
  assert.equal(press('i').action, 'priority_inbox')
})

test('unregistering the last chord for an armed prefix cancels it', () => {
  const { engine, press, cancels } = setup({ chords: [{ keys: 'q w', action: 'x' }] })
  press('q')
  assert.equal(engine.unregister('q w'), true)
  assert.equal(engine.getPrefix(), null)
  assert.deepEqual(cancels, ['unregistered'])
  assert.equal(engine.unregister('q w'), false)
  assert.equal(engine.unregister('nonsense'), false)
})

test('malformed chord definitions are rejected', () => {
  const { engine } = setup()
  for (const keys of ['g', 'g i x', '', null, 'g Escape', ['g'], ['Shift', 'i']]) {
    assert.throws(() => engine.register({ keys, action: 'x' }), TypeError, String(keys))
  }
  assert.throws(() => engine.register({ keys: 'g z' }), /needs an action/)
})

test('getAvailable lists completions for a prefix in registration order', () => {
  const { engine, press } = setup()
  assert.deepEqual(engine.getAvailable(), [], 'nothing while idle')
  press('g')
  const available = engine.getAvailable()
  assert.deepEqual(available.map((c) => c.key), ['i', 's', 'd', 'a', 'c', 'k', 't', 'r', 'v', 'h', ','])
  assert.equal(available[0].label, 'Inbox')
  assert.deepEqual(engine.getAvailable('G').map((c) => c.action), available.map((c) => c.action))
  assert.deepEqual(engine.getAvailable('z'), [])
})

test('destroy clears timers and registrations', () => {
  const { engine, press, clock } = setup()
  press('g')
  engine.destroy()
  assert.equal(clock.pending(), 0)
  assert.equal(engine.getPrefix(), null)
  assert.deepEqual(engine.getChords(), [])
  assert.equal(press('g').type, 'ignored')
})

test('the engine is deterministic: the same key stream gives the same results', () => {
  const stream = ['g', 'i', 'x', 'g', 'Escape', 'g', 'x', 'g', ',', 'j', 'g', 'h']
  const run = () => {
    const { press } = setup()
    return stream.map((key) => {
      const { type, reason, action } = press(key)
      return [type, reason ?? null, action ?? null]
    })
  }
  assert.deepEqual(run(), run())
  assert.deepEqual(run().filter(([type]) => type === 'match').map(([, , action]) => action), ['inbox', 'settings', 'inbox_health'])
})

/* ── Pure helpers ─────────────────────────────────────────────────── */

test('normalizeChordKey folds case and layouts, and drops modifiers', () => {
  assert.equal(normalizeChordKey('G'), 'g')
  assert.equal(normalizeChordKey('İ'), 'i')
  assert.equal(normalizeChordKey(','), ',')
  assert.equal(normalizeChordKey('Esc'), 'Escape')
  assert.equal(normalizeChordKey('λ', 'KeyL'), 'l')
  assert.equal(normalizeChordKey('λ'), 'λ', 'no physical code, keep the character')
  assert.equal(normalizeChordKey('Shift'), null)
  assert.equal(normalizeChordKey('Dead'), null)
  assert.equal(normalizeChordKey(''), null)
})

test('parseChord accepts strings and arrays of exactly two keys', () => {
  assert.deepEqual(parseChord('g i'), ['g', 'i'])
  assert.deepEqual(parseChord('  G   , '), ['g', ','])
  assert.deepEqual(parseChord(['G', 'K']), ['g', 'k'])
  assert.equal(parseChord('g'), null)
  assert.equal(parseChord('g i k'), null)
  assert.equal(parseChord(42), null)
})

test('the built-in chord table is frozen', () => {
  assert.equal(Object.isFrozen(DEFAULT_CHORDS), true)
  assert.equal(Object.isFrozen(DEFAULT_CHORDS[0]), true)
})
