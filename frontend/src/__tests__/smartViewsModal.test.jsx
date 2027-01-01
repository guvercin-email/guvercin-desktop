// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import SmartViewsModal from '../components/SmartViewsModal.jsx'
import { loadSmartViews, saveSmartView } from '../utils/smartViews.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, values) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]),
  }),
}))

const mail = { id: 1, address: 'ada@example.org', date: new Date().toISOString(), seen: false, flagged: true }
const read = { ...mail, id: 2, seen: true, has_attachments: true, size: 6000000 }
const dialog = () => document.querySelector('dialog')
const names = () => [...document.querySelectorAll('li strong')].map((el) => el.textContent)
const row = (name) => [...document.querySelectorAll('li')].find((li) => li.querySelector('strong').textContent === name)
const status = () => document.querySelector('[role="status"]').textContent
const input = (selector, value) => act(async () => changeValue(document.querySelector(selector), value))
const press = (key, options) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
})
const open = (props = {}) => render(<SmartViewsModal open accountId={1} mails={[mail, read]} {...props} />)
const action = (label) => act(async () => document.querySelector('[aria-label="' + label + '"]').click())

test('shows local counts and applies only the selected view with its stored shape', async () => {
  const onApplyView = vi.fn()
  await open({ onApplyView, mails: [mail, read, { ...mail, account_id: 2 }] })
  expect(names()).toEqual(['Unread this week', 'Large attachments', 'Starred', 'Action needed'])
  expect(row('Starred').textContent).toContain('2 total · 1 unread')
  expect(row('Large attachments').textContent).toContain('1 total · 0 unread')
  expect(document.querySelector('[aria-label^="Edit "]')).toBeNull()
  expect(document.querySelector('[aria-label^="Delete "]')).toBeNull()
  await act(async () => row('Action needed').querySelector('button').click())
  expect(onApplyView).toHaveBeenCalledExactlyOnceWith(loadSmartViews(1)[3])
  await open({ mails: [{ ...mail, seen: true }] })
  expect(row('Action needed').textContent).toContain('0 total · 0 unread')
  expect(row('Starred').textContent).toContain('1 total · 0 unread')
})

test('refreshes time-based counts without new mail and stops polling on close', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const edge = { ...mail, date: Date.now() - 7 * 86400000 }
  await open({ mails: [edge] })
  expect(row('Unread this week').textContent).toContain('1 total')
  await act(async () => vi.advanceTimersByTime(30000))
  expect(row('Unread this week').textContent).toContain('0 total')
  await open({ open: false })
  expect(vi.getTimerCount()).toBe(0)
})

test('starter pin changes survive reopening and only affect the active account', async () => {
  const onViewsChange = vi.fn()
  const onApplyView = vi.fn()
  await open({ onViewsChange, onApplyView })
  await action('Pin Starred')
  expect(names()[0]).toBe('Starred')
  expect(onViewsChange).toHaveBeenCalledExactlyOnceWith(loadSmartViews(1))
  expect(onApplyView).not.toHaveBeenCalled()
  await open({ open: false })
  expect(dialog()).toBeNull()
  await open({ accountId: 2 })
  expect(names()[0]).toBe('Unread this week')
  await open()
  expect(names()[0]).toBe('Starred')
  await action('Unpin Starred')
  expect(loadSmartViews(1).some((view) => view.pinned)).toBe(false)
})

test('live preview, create, apply, edit, cancel deletion and confirm deletion', async () => {
  const onApplyView = vi.fn()
  await open({ onApplyView })
  await click('New smart view')
  expect(document.activeElement.labels[0].textContent).toBe('Name')
  expect(button('Save').disabled).toBe(true)
  await input('textarea', 'from:ada')
  expect(status()).toContain('2 total · 1 unread')
  await input('textarea', 'from:ada is:unread')
  expect(status()).toContain('1 total · 1 unread')
  await input('input', 'Ada')
  await click('Save')
  const view = loadSmartViews(1).at(-1)
  expect(view.name).toBe('Ada')
  expect(row('Ada').textContent).toContain('1 total · 1 unread')
  await act(async () => row('Ada').querySelector('button').click())
  expect(onApplyView).toHaveBeenCalledExactlyOnceWith(view)
  await action('Pin Ada')
  await action('Edit Ada')
  expect(document.querySelector('textarea').value).toBe(view.query)
  await input('input', 'Invoices')
  await input('textarea', 'subject:invoice')
  expect(status()).toContain('0 total')
  await click('Save')
  expect(loadSmartViews(1)[0]).toEqual({ ...view, name: 'Invoices', query: 'subject:invoice', pinned: true })
  expect(document.activeElement.getAttribute('aria-label')).toBe('Edit Invoices')
  await action('Delete Invoices')
  expect(document.activeElement).toBe(button('Cancel'))
  await click('Cancel')
  expect(document.activeElement.getAttribute('aria-label')).toBe('Delete Invoices')
  await action('Delete Invoices')
  await click('Delete')
  expect(names()).toHaveLength(4)
  expect(loadSmartViews(1)).toHaveLength(4)
  expect(document.activeElement).toBe(button('New smart view'))
})

test('invalid, duplicate and overlong drafts cannot be saved', async () => {
  await open()
  await click('New smart view')
  await input('textarea', 'is:starred')
  for (const name of ['  ', 'starred', 'a'.repeat(101)]) {
    await input('input', name)
    expect(document.querySelector('input').getAttribute('aria-invalid')).toBe('true')
    expect(button('Save').disabled).toBe(true)
  }
  await input('input', 'New')
  for (const query of ['  ', 'subject:"draft', 'é'.repeat(8193)]) {
    await input('textarea', query)
    expect(status()).toContain('16 KiB')
    expect(button('Save').disabled).toBe(true)
  }
  await click('Cancel')
  expect(loadSmartViews(1)).toHaveLength(4)
})

test('switching accounts drops the open draft and any private view names', async () => {
  saveSmartView(1, { name: 'Private', query: 'from:ada' })
  await open()
  await action('Edit Private')
  await input('input', 'Unsaved')
  await open({ accountId: 2 })
  expect(document.querySelector('input')).toBeNull()
  expect(names()).not.toContain('Private')
  await open({ accountId: null })
  expect(dialog()).toBeNull()
  expect(loadSmartViews(1).at(-1).name).toBe('Private')
})

test('failed storage writes keep the editor open with a retryable draft', async () => {
  await open()
  await click('New smart view')
  await input('input', 'Retry')
  await input('textarea', 'is:unread')
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota') })
  await click('Save')
  expect(document.querySelector('[role="alert"]').textContent).toContain('Could not save')
  expect(document.querySelector('input').value).toBe('Retry')
  expect(loadSmartViews(1)).toHaveLength(4)
  await click('Save')
  expect(names()).toContain('Retry')
})

test('labelled dialog traps focus in RTL, shields shortcuts, handles Escape and restores focus', async () => {
  const previous = document.createElement('button')
  document.body.append(previous)
  previous.focus()
  const onClose = vi.fn()
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  try {
    await render(<div dir="rtl"><SmartViewsModal accountId={7} onClose={onClose} /></div>)
    expect(dialog().open).toBe(true)
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')).textContent).toBe('Smart views')
    expect(document.activeElement).toBe(button('New smart view'))
    await press('k')
    expect(shortcut).not.toHaveBeenCalled()
    button('Close').focus()
    await press('Tab', { shiftKey: true })
    expect(document.activeElement.getAttribute('aria-label')).toBe('Pin Action needed')
    await press('Tab')
    expect(document.activeElement).toBe(button('Close'))
    await click('New smart view')
    expect(document.querySelector('input').dir).toBe('auto')
    expect(document.querySelector('textarea').dir).toBe('ltr')
    await press('Escape', { isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    await render(null)
    expect(document.activeElement).toBe(previous)
    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('keydown', shortcut)
  }
})
