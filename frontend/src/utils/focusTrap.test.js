import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createFocusTrap, getFocusableElements } from './focusTrap.js'

function setup(t, markup) {
  const { window } = new JSDOM(`<button id="opener">Open</button><div role="dialog">${markup}</div>`)
  t.after(() => window.close())
  const { document } = window
  const container = document.querySelector('[role="dialog"]')
  const opener = document.querySelector('#opener')
  const press = (key, options = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    document.activeElement.dispatchEvent(event)
    return event
  }
  return { document, container, opener, press }
}

test('lists tabbable descendants in tab order and filters unavailable elements', (t) => {
  const { container } = setup(t, `
    <button id="normal">Normal</button>
    <button tabindex="2" id="second">Second</button>
    <button tabindex="1" id="first">First</button>
    <a id="link" href="#target">Link</a><a>No destination</a>
    <div contenteditable id="editor">Edit</div><div tabindex="-1">Programmatic</div>
    <button disabled>Disabled</button><input type="hidden">
    <fieldset disabled><legend><button id="legend">Legend</button></legend><input></fieldset>
    <div hidden><textarea></textarea></div><div inert><select></select></div>
    <div style="display:none"><button>Hidden ancestor</button></div>
    <button style="visibility:hidden">Invisible</button>
    <details><summary id="summary">Details</summary><button>Collapsed</button></details>
    <input type="radio" name="choice"><input type="radio" name="choice" id="checked" checked>
  `)
  assert.deepEqual(getFocusableElements(container).map(({ id }) => id),
    ['first', 'second', 'normal', 'link', 'editor', 'legend', 'summary', 'checked'])
})

test('cycles focus in both directions and restores the opener on cleanup', (t) => {
  const { document, container, opener, press } = setup(t, '<button id="first">First</button><input id="last">')
  opener.focus()
  const dispose = createFocusTrap(container)
  assert.equal(document.activeElement.id, 'first')
  assert.equal(press('Tab', { shiftKey: true }).defaultPrevented, true)
  assert.equal(document.activeElement.id, 'last')
  assert.equal(press('Tab').defaultPrevented, true)
  assert.equal(document.activeElement.id, 'first')
  press('Tab')
  assert.equal(document.activeElement.id, 'last')

  dispose()
  assert.equal(document.activeElement, opener)
  assert.equal(press('Tab').defaultPrevented, false)
  dispose()
})

test('recalculates candidates and redirects tab navigation from outside the dialog', (t) => {
  const { document, container, opener, press } = setup(t, '<button id="first">First</button><button id="last">Last</button>')
  const dispose = createFocusTrap(container)
  t.after(dispose)
  document.querySelector('#last').disabled = true
  press('Tab')
  assert.equal(document.activeElement.id, 'first')

  opener.focus()
  press('Tab', { shiftKey: true })
  assert.equal(document.activeElement.id, 'first')
  opener.focus()
  press('Tab')
  assert.equal(document.activeElement.id, 'first')
})

test('focuses the container when empty and cleans up its temporary tabindex', (t) => {
  const { document, container, opener, press } = setup(t, '<button disabled>Disabled</button>')
  opener.focus()
  const dispose = createFocusTrap(container)
  assert.equal(document.activeElement, container)
  assert.equal(container.getAttribute('tabindex'), '-1')
  assert.equal(press('Tab').defaultPrevented, true)
  assert.equal(press('Tab', { shiftKey: true }).defaultPrevented, true)
  assert.equal(document.activeElement, container)
  dispose()
  assert.equal(container.hasAttribute('tabindex'), false)
  assert.equal(document.activeElement, opener)
})

test('retains existing dialog focus and delegates Escape to the dismissal callback', (t) => {
  const { document, container, press } = setup(t, '<button>First</button><input id="initial">')
  const initial = document.querySelector('#initial')
  initial.focus()
  container.setAttribute('tabindex', '-1')
  let dismissed = 0
  const dispose = createFocusTrap(container, {
    onEscape(event) {
      assert.equal(event.defaultPrevented, true)
      dismissed += 1
      dispose()
    },
  })
  assert.equal(document.activeElement, initial)
  assert.equal(press('Tab', { ctrlKey: true }).defaultPrevented, false)
  assert.equal(press('Escape', { isComposing: true }).defaultPrevented, false)
  initial.addEventListener('keydown', (event) => event.preventDefault(), { once: true })
  press('Escape')
  assert.equal(dismissed, 0)
  assert.equal(press('Escape').defaultPrevented, true)
  assert.equal(press('Escape').defaultPrevented, false)
  assert.equal(dismissed, 1)
  assert.equal(container.getAttribute('tabindex'), '-1')
})

test('leaves Escape available when no dismissal callback is supplied', (t) => {
  const { container, press } = setup(t, '<button>First</button>')
  t.after(createFocusTrap(container))
  assert.equal(press('Escape').defaultPrevented, false)
})

test('the innermost dialog owns Tab and Escape and restores focus to its trigger', (t) => {
  const { document, container, opener, press } = setup(t, '<button id="reconnect">Reconnect</button>')
  const nested = document.createElement('div')
  nested.innerHTML = '<button id="copy">Copy</button><button id="cancel">Cancel</button>'
  document.body.append(nested)
  opener.focus()
  let parentEscapes = 0
  const releaseParent = createFocusTrap(container, { onEscape: () => parentEscapes++ })
  const releaseNested = createFocusTrap(nested, { onEscape: () => releaseNested() })
  assert.equal(document.activeElement.id, 'copy')
  press('Tab')
  assert.equal(document.activeElement.id, 'cancel')
  press('Escape')
  assert.equal(parentEscapes, 0)
  assert.equal(document.activeElement.id, 'reconnect')
  press('Escape')
  assert.equal(parentEscapes, 1)
  releaseParent()
  assert.equal(document.activeElement, opener)
})
