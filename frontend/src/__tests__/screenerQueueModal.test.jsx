// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'
import { button, click, deferred, render } from './render.jsx'
import ScreenerQueueModal from '../components/ScreenerQueueModal.jsx'
import { buildScreenerQueue } from '../utils/quietBundles.js'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => key.replace('{{count}}', vars?.count),
    i18n: { language: 'en' },
  }),
}))

beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  HTMLDialogElement.prototype.close ??= function () { this.open = false }
})

afterEach(() => {
  const root = document.documentElement
  root.removeAttribute('style')
  delete root.dataset.theme
  delete root.dataset.themeBase
})

const queue = buildScreenerQueue([
  { address: 'a@work.test', date: '2026-06-12T10:00:00Z', subject: '<img src=x> مرحبا' },
  { address: 'a@work.test', date: '2026-06-01T10:00:00Z', subject: 'Old' },
  { address: 'b@example.org' },
], { accountId: 7, knownContacts: [], screenerState: {} })

const modal = (props = {}) => (
  <ScreenerQueueModal open accountId={7} queue={queue} onDecision={vi.fn()} onClose={vi.fn()} {...props} />
)
const status = () => document.querySelector('[role="status"]').textContent
const key = (key, options) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  document.activeElement.dispatchEvent(event)
  return event.defaultPrevented
}

test('omits a closed dialog and distinguishes unloaded contacts from a cleared queue', async () => {
  await render(modal({ open: false }))
  expect(document.querySelector('dialog')).toBeNull()
  await render(modal({ accountId: null }))
  expect(document.querySelector('dialog')).toBeNull()
  await render(modal({ queue: null }))
  expect(status()).toBe('Loading…')
  await render(modal({ queue: [] }))
  expect(status()).toBe('All senders reviewed.')
  expect(document.querySelector('ul')).toBeNull()
  expect(document.activeElement).toBe(button('Close'))
  expect(key('Tab')).toBe(true)
  expect(document.activeElement).toBe(button('Close'))
})

test('names the dialog and groups, isolates bidirectional text and renders preview metadata as text', async () => {
  await render(<div dir="rtl">{modal()}</div>)
  const dialog = document.querySelector('dialog[open]')
  const label = (element) => document.getElementById(element.getAttribute('aria-labelledby')).textContent
  expect(dialog.getAttribute('aria-modal')).toBe('true')
  expect(label(dialog)).toBe('Review new senders')
  expect(status()).toBe('Senders to review: 2')
  const [first, second] = dialog.querySelectorAll('li')
  expect(label(first.querySelector('[role="group"]'))).toBe('a@work.test')
  expect(label(second.querySelector('[role="group"]'))).toBe('b@example.org')
  expect(first.querySelector('bdi').dir).toBe('ltr')
  expect(first.querySelector('p[dir="auto"]').textContent).toBe('<img src=x> مرحبا')
  expect(first.querySelector('img')).toBeNull()
  expect(first.textContent).toContain('2 messages')
  expect(first.querySelector('time').dateTime).toBe('2026-06-12T10:00:00.000Z')
  expect(second.textContent).toContain('(No subject)')
  expect(second.querySelector('time')).toBeNull()
  expect(first.querySelectorAll('button[type="button"]')).toHaveLength(3)
})

test.each([
  ['Allow to Inbox', 'approved', 'primary'],
  ['Send to Newsletters', 'approved', 'newsletters'],
  ['Block Sender', 'blocked', null],
])('%s takes one click and moves focus to the next sender, then Close', async (label, decision, splitKey) => {
  const onDecision = vi.fn()
  await render(modal({ onDecision }))
  button(label).focus()
  await click(label)
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({
    accountId: 7, scope: 'addr', value: 'a@work.test', decision, splitKey,
  })
  expect(document.body.textContent).not.toContain('a@work.test')
  expect(status()).toBe('Senders to review: 1')
  expect(document.activeElement).toBe(button('Allow to Inbox'))
  await click(label)
  expect(onDecision.mock.calls[1][0].value).toBe('b@example.org')
  expect(status()).toBe('All senders reviewed.')
  expect(document.activeElement).toBe(button('Close'))
})

test('locks decisions during a save and supports retry after rejection or declined persistence', async () => {
  const save = deferred()
  const onDecision = vi.fn().mockReturnValueOnce(save.promise).mockRejectedValueOnce(new Error('private'))
  await render(modal({ onDecision }))
  await click('Send to Newsletters')
  expect(button('Block Sender').getAttribute('aria-disabled')).toBe('true')
  await click('Block Sender')
  expect(onDecision).toHaveBeenCalledTimes(1)
  await act(async () => save.resolve(false))
  expect(document.querySelector('[role="alert"]').textContent).toBe('Could not save your choice.')
  await click('Block Sender')
  expect(document.body.textContent).not.toContain('private')
  expect(document.querySelectorAll('li')).toHaveLength(2)
  await click('Allow to Inbox')
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(document.querySelectorAll('li')).toHaveLength(1)
})

test('a late decision or stale queue cannot affect the next account', async () => {
  const save = deferred()
  await render(modal({ onDecision: () => save.promise }))
  await click('Block Sender')
  await render(modal({ accountId: 8, queue: [...queue, { ...queue[0], accountId: 8 }] }))
  await act(async () => save.resolve(true))
  expect(document.querySelectorAll('li')).toHaveLength(1)
  expect(document.querySelector('bdi').textContent).toBe('a@work.test')
  expect(button('Block Sender').getAttribute('aria-disabled')).toBe('false')
})

test('Tab wraps both ways, Escape respects IME and restores the opener when closed', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  await render(modal({ onClose }))
  const last = [...document.querySelectorAll('li button')].at(-1)
  expect(document.activeElement).toBe(button('Close'))
  expect(key('Tab', { shiftKey: true })).toBe(true)
  expect(document.activeElement).toBe(last)
  expect(key('Tab')).toBe(true)
  expect(document.activeElement).toBe(button('Close'))
  expect(key('Escape', { isComposing: true })).toBe(false)
  expect(onClose).not.toHaveBeenCalled()
  expect(key('Escape')).toBe(true)
  expect(onClose).toHaveBeenCalledTimes(1)
  await render(modal({ open: false }))
  expect(document.activeElement).toBe(opener)
  expect(key('Tab')).toBe(false)
})

test('Close, native cancel and Escape use the latest callback', async () => {
  await render(modal())
  const onClose = vi.fn()
  await render(modal({ onClose }))
  await click('Close')
  const event = new Event('cancel', { cancelable: true })
  document.querySelector('dialog').dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  key('Escape')
  expect(onClose).toHaveBeenCalledTimes(3)
})

test.each(['light', 'dark'])('checks the %s palette and replaces a low-contrast custom pair only inside the dialog', async (base) => {
  const theme = JSON.parse(readFileSync(`public/themes/builtin/${base}.json`, 'utf8'))
  const fetchTheme = vi.fn(async () => ({ ok: true, json: async () => theme }))
  vi.stubGlobal('fetch', fetchTheme)
  const root = document.documentElement
  root.dataset.theme = 'custom'
  root.dataset.themeBase = base
  for (const [key, value] of Object.entries(theme.vars)) root.style.setProperty(key, value)
  await render(modal())
  expect(fetchTheme).not.toHaveBeenCalled()
  const dialog = document.querySelector('dialog')
  const background = theme.vars['--c-surface-1']
  await act(async () => root.style.setProperty('--c-text-1', background))
  expect(fetchTheme).toHaveBeenCalledWith(`/themes/builtin/${base}.json`, expect.anything())
  expect(dialog.style.getPropertyValue('--c-text-1')).toBe(theme.vars['--c-text-1'])
  expect(root.style.getPropertyValue('--c-text-1')).toBe(background)
  await act(async () => root.style.setProperty('--c-text-1', theme.vars['--c-text-1']))
  expect(dialog.style.getPropertyValue('--c-text-1')).toBe('')
})
