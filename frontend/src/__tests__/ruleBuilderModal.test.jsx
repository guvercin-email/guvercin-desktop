// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import RuleBuilderModal from '../components/RuleBuilderModal.jsx'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, values) => key.replace(/{{(\w+)}}/g, (_, name) => values[name]),
  }),
}))

// jsdom lacks native dialog methods. Leave keyboard handling to the real trap.
HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
HTMLDialogElement.prototype.close ??= function () { this.open = false }

const cache = Object.freeze([
  Object.freeze({ id: 1, address: 'alerts@example.org', subject: 'Report A', size: 1048576, has_attachments: true }),
  Object.freeze({ id: 2, address: 'alerts@example.org', subject: 'Digest', size: 2097152, has_attachments: false }),
  Object.freeze({ id: 3, address: 'other@example.com', subject: 'Report B', size: 3145728, has_attachments: true }),
])
const dialog = () => document.querySelector('dialog')
const name = () => dialog().querySelector('label input')
const row = (n) => dialog().querySelector(`[aria-label="Condition ${n}"]`)
const field = (n, label) => row(n).querySelector(`[aria-label="${label}"]`)
const input = (label) => dialog().querySelector(`input[aria-label="${label}"]`)
const samples = () => [...dialog().querySelectorAll('li bdi:first-child')].map((node) => node.textContent)
const status = () => dialog().querySelector('[role="status"]').textContent
const type = (node, value) => act(async () => changeValue(node, value))
const toggle = (value) => act(async () => dialog().querySelector(`input[value="${value}"]`).click())
const select = (node, value) => act(async () => {
  node.value = value
  node.dispatchEvent(new Event('change', { bubbles: true }))
})
const key = (key, shiftKey = false) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, shiftKey }))
})

test('named modal traps focus, skips disabled controls, handles Escape and restores the opener', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  const onSave = vi.fn()
  await render(<RuleBuilderModal onClose={onClose} onSave={onSave} />)
  expect(dialog().open).toBe(true)
  expect(dialog().getAttribute('aria-modal')).toBe('true')
  expect(document.getElementById(dialog().getAttribute('aria-labelledby')).textContent).toBe('New mail rule')
  expect(document.activeElement).toBe(name())
  expect(button('Save').disabled).toBe(true)
  expect(button('Remove').disabled).toBe(true)
  await key('Tab', true)
  expect(document.activeElement).toBe(button('Cancel'))
  await key('Tab')
  expect(document.activeElement).toBe(name())
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  try {
    await key('g')
    expect(shortcut).not.toHaveBeenCalled()
    await key('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onSave).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', shortcut)
  }
  await render(<RuleBuilderModal open={false} />)
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(opener)
})

test('live preview follows row edits, AND/OR and removal before naming the rule or picking actions', async () => {
  await render(<RuleBuilderModal cachedMails={cache} />)
  expect(status()).toBe('Dry-run preview: would match 0 cached messages')
  await type(field(1, 'Value'), 'alerts')
  expect(status()).toBe('Dry-run preview: would match 2 cached messages')
  expect(samples()).toEqual(['Report A', 'Digest'])
  await click('Add condition')
  expect(document.activeElement).toBe(field(2, 'Field'))
  expect(samples()).toEqual([])
  await select(field(2, 'Field'), 'subject')
  await select(field(2, 'Operator'), 'starts_with')
  await type(field(2, 'Value'), 'report')
  expect(samples()).toEqual(['Report A'])
  await toggle('OR')
  expect(status()).toBe('Dry-run preview: would match 3 cached messages')
  expect(samples()).toEqual(['Report A', 'Digest', 'Report B'])
  await act(async () => field(1, 'Remove condition 1').click())
  expect(document.activeElement).toBe(field(1, 'Field'))
  expect(field(1, 'Field').value).toBe('subject')
  expect(samples()).toEqual(['Report A', 'Report B'])
  expect(button('Remove').disabled).toBe(true)
})

test('save requires nonblank fields, sends a trimmed snapshot and excludes unchecked actions', async () => {
  const onSave = vi.fn()
  await render(<RuleBuilderModal onSave={onSave} cachedMails={cache} />)
  await type(name(), '  ')
  await type(field(1, 'Value'), ' alerts ')
  await toggle('star')
  expect(button('Save').disabled).toBe(true)
  await type(name(), '  Notifications ')
  await toggle('star')
  expect(button('Save').disabled).toBe(true)
  await toggle('move_to_folder')
  await toggle('add_label')
  await type(input('Folder name'), ' Updates ')
  await type(input('Label name'), '   ')
  await click('Save')
  expect(onSave).not.toHaveBeenCalled()
  await type(input('Label name'), ' Later ')
  await toggle('mark_read')
  await toggle('skip_inbox')
  expect(button('Save').disabled).toBe(false)
  await click('Add condition')
  expect(button('Save').disabled).toBe(true)
  await act(async () => field(2, 'Remove condition 2').click())
  await click('Save')
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(onSave).toHaveBeenCalledWith({
    name: 'Notifications', logic: 'AND',
    conditions: [{ field: 'from', operator: 'contains', value: 'alerts' }],
    actions: [
      { type: 'move_to_folder', folder: 'Updates' }, { type: 'add_label', label: 'Later' },
      { type: 'mark_read' }, { type: 'skip_inbox' },
    ],
  })
})

test('attachment and size rows use typed inputs, reset stale operators and save boolean and numeric values', async () => {
  const onSave = vi.fn()
  await render(<RuleBuilderModal cachedMails={cache} onSave={onSave} />)
  await type(name(), 'File rules')
  await toggle('archive')
  await select(field(1, 'Operator'), 'not_contains')
  await select(field(1, 'Field'), 'has_attachment')
  expect(field(1, 'Operator')).toBeNull()
  expect(samples()).toEqual(['Report A', 'Report B'])
  await select(field(1, 'Has attachment'), 'false')
  expect(samples()).toEqual(['Digest'])
  await click('Add condition')
  await select(field(2, 'Field'), 'larger_than_mb')
  expect(field(2, 'Operator')).toBeNull()
  await type(field(2, 'Size in MB'), '-1')
  expect(button('Save').disabled).toBe(true)
  await type(field(2, 'Size in MB'), '2.5')
  expect(samples()).toEqual([])
  await toggle('OR')
  expect(samples()).toEqual(['Digest', 'Report B'])
  await click('Save')
  expect(onSave).toHaveBeenCalledWith({
    name: 'File rules', logic: 'OR',
    conditions: [{ field: 'has_attachment', operator: 'equals', value: false }, { field: 'larger_than_mb', value: 2.5 }],
    actions: [{ type: 'archive' }],
  })
})

test('cache changes refresh samples safely without resetting the draft or making requests', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await render(<RuleBuilderModal cachedMails={cache} />)
  await select(field(1, 'Field'), 'domain')
  await type(field(1, 'Value'), 'example.org')
  expect(samples()).toHaveLength(2)
  const subject = '<img src="unknown">'
  await render(<RuleBuilderModal cachedMails={[{ ...cache[0], subject }, { ...cache[1], subject: '' }]} />)
  expect(samples()).toEqual([subject, '(no subject)'])
  expect(dialog().querySelector('img')).toBeNull()
  await render(<RuleBuilderModal cachedMails={[]} />)
  expect(samples()).toEqual([])
  expect(field(1, 'Value').value).toBe('example.org')
  expect(fetch).not.toHaveBeenCalled()
})

test('Cancel and native cancellation use the current callback and reopening starts fresh', async () => {
  const onCancel = vi.fn()
  const onSave = vi.fn()
  await render(<RuleBuilderModal onCancel={onCancel} onSave={onSave} />)
  await type(name(), 'Discard me')
  await click('Cancel')
  expect(onCancel).toHaveBeenCalledTimes(1)
  await render(<RuleBuilderModal open={false} />)
  await render(<RuleBuilderModal onCancel={onCancel} onSave={onSave} />)
  expect(name().value).toBe('')
  const latest = vi.fn()
  await render(<RuleBuilderModal onCancel={latest} onSave={onSave} />)
  const cancel = new Event('cancel', { cancelable: true })
  await act(async () => dialog().dispatchEvent(cancel))
  expect(cancel.defaultPrevented).toBe(true)
  await key('Escape')
  expect(latest).toHaveBeenCalledTimes(2)
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onSave).not.toHaveBeenCalled()
})
