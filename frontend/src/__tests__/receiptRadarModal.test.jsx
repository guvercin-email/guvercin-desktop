// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import ReceiptRadarModal from '../components/ReceiptRadarModal.jsx'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: key => key, i18n: { language: 'en' } }),
}))

const now = new Date(2026, 11, 15, 14)
const invoice = { id: 1, name: 'Ada', subject: 'e-Fatura', date: '2026-12-10', preview_snippet: '1.299,90 TL' }
const renewal = { id: 2, sender: 'Studio', subject: 'Subscription renewal', snippet: 'Next billing 2027-01-02 $50' }
const trial = { id: 3, sender: 'Space', subject: 'Trial ends tomorrow', date: '2026-12-15', snippet: 'Then €19' }
const mails = [invoice, renewal, trial]
const show = (props = {}) => render(<ReceiptRadarModal accountId={4} now={now} mails={mails} {...props} />)
const rows = () => [...document.querySelectorAll('li')]
const vendors = () => rows().map(row => row.getAttribute('aria-label'))
const reminder = () => [...rows()[0].querySelectorAll('button')].find(node => node.querySelector('time'))

function press(key, options) {
  return act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, ...options, bubbles: true, cancelable: true }))
  })
}

test('accessible name, privacy notice, focus wrap, Escape and focus restoration', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  await show({ onClose })
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog.getAttribute('aria-modal')).toBe('true')
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Receipt radar')
  expect(document.getElementById(dialog.getAttribute('aria-describedby')).textContent)
    .toBe('Computed locally on this device. Nothing is uploaded.')
  const close = dialog.querySelector('[aria-label="Close"]')
  expect(document.activeElement).toBe(close)
  await press('Tab', { shiftKey: true })
  expect(document.activeElement).toBe(rows().at(-1).querySelector('.rr-dismiss'))
  await press('Tab')
  expect(document.activeElement).toBe(close)
  await press('Tab')
  expect(document.activeElement).toBe(button('All'))
  await press('Escape')
  expect(onClose).toHaveBeenCalledTimes(1)
  await show({ open: false })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.activeElement).toBe(opener)
  await press('Escape')
  expect(onClose).toHaveBeenCalledTimes(1)
})

test('keyboard and click filters use one selected tab, wrap and respect RTL', async () => {
  await show()
  expect(vendors()).toEqual(['Ada', 'Studio', 'Space'])
  const all = button('All')
  all.focus()
  await press('ArrowRight')
  expect(document.activeElement).toBe(button('Receipts'))
  expect(button('Receipts').getAttribute('aria-selected')).toBe('true')
  expect(all.tabIndex).toBe(-1)
  expect(vendors()).toEqual(['Ada'])
  await press('End')
  expect(vendors()).toEqual(['Studio', 'Space'])
  expect(document.querySelector('[role="tabpanel"]').getAttribute('aria-labelledby')).toBe(button('Renewals & Trials').id)
  expect(document.querySelectorAll('[role="tab"][tabindex="0"]')).toHaveLength(1)
  await press('ArrowRight')
  expect(document.activeElement).toBe(all)
  all.parentElement.style.direction = 'rtl'
  await press('ArrowRight')
  expect(document.activeElement).toBe(button('Renewals & Trials'))
  await press('Home')
  expect(document.activeElement).toBe(all)
  await click('Receipts')
  expect(vendors()).toEqual(['Ada'])
  await click('All')
  expect(rows()).toHaveLength(3)
})

test('currency rows show this month and total receipts only, even when notices quote prices', async () => {
  const previous = { ...invoice, id: 5, date: '2026-11-30', snippet: 'ignored', preview_snippet: '0,10 TL' }
  const dollar = { ...invoice, id: 6, preview_snippet: '$5.00' }
  await show({ mails: [...mails, invoice, previous, dollar] })
  const totals = [...document.querySelectorAll('tbody tr')].map(row => [...row.cells].map(cell => cell.textContent))
  expect(totals).toEqual([['TRY', '1,299.90', '1,300.00'], ['USD', '5.00', '5.00']])
  expect(rows()).toHaveLength(5)
  expect(rows()[1].querySelector('time').dateTime).toBe('2027-01-02')
  expect(rows()[2].textContent).toContain('Trial ends Dec 16, 2026')
})

test('renders untrusted headers as text and opens the original mail only via callback', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const onOpenMessage = vi.fn()
  const mail = { ...invoice, subject: 'Invoice <img src="remote">', name: 'Vendor', preview_snippet: 'Confidential $17' }
  await show({ mails: [mail], onOpenMessage })
  expect(document.querySelector('img')).toBeNull()
  expect(document.body.textContent).toContain(mail.subject)
  expect(document.body.textContent).not.toContain('Confidential')
  expect(onOpenMessage).not.toHaveBeenCalled()
  await click('Open message')
  expect(onOpenMessage.mock.calls[0][0]).toBe(mail)
  expect(fetch).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})

test('creates the displayed local task once while pending and after success, even across filters', async () => {
  const save = deferred()
  const onCreateTask = vi.fn(() => save.promise)
  await show({ mails: [renewal], onCreateTask })
  expect(reminder().textContent).toBe('Remind me · Dec 30, 2026')
  await act(async () => reminder().click())
  expect(onCreateTask).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Studio — Subscription renewal', due: '2026-12-30', hasDueTime: false, listId: null,
  }))
  expect(reminder().getAttribute('aria-disabled')).toBe('true')
  await act(async () => reminder().click())
  await click('Receipts')
  expect(document.querySelector('[role="status"]').textContent).toBe('No matching messages')
  await act(async () => save.resolve())
  await click('All')
  expect(reminder().textContent).toContain('Task added')
  await act(async () => reminder().click())
  expect(onCreateTask).toHaveBeenCalledTimes(1)
})

test('reports callback failure and retries without leaking stale task state between accounts', async () => {
  const late = deferred()
  const onCreateTask = vi.fn().mockRejectedValueOnce(Error('private')).mockReturnValueOnce(false)
    .mockReturnValueOnce(late.promise).mockResolvedValueOnce(true)
  const props = { mails: [invoice], onCreateTask }
  await show(props)
  for (let i = 0; i < 2; i++) {
    await act(async () => reminder().click())
    expect(document.querySelector('[role="alert"]').textContent).toBe('Save failed')
    expect(reminder().getAttribute('aria-disabled')).toBe('false')
  }
  await act(async () => reminder().click())
  await show({ ...props, accountId: 7 })
  await act(async () => late.resolve())
  expect(reminder().textContent).toContain('Remind me')
  await act(async () => reminder().click())
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(reminder().textContent).toContain('Task added')
})

test('dismiss updates spend and focus, persists across remount and stays scoped to the account', async () => {
  await show()
  await click('Dismiss')
  expect(document.querySelector('table')).toBeNull()
  expect(vendors()).toEqual(['Studio', 'Space'])
  expect(document.activeElement).toBe(button('Dismiss'))
  await show({ open: false })
  await show()
  expect(vendors()).toEqual(['Studio', 'Space'])
  await click('Dismiss')
  await click('Dismiss')
  expect(document.activeElement).toBe(button('All'))
  expect(rows()).toHaveLength(0)
  await show({ accountId: 8 })
  expect(vendors()).toEqual(['Ada', 'Studio', 'Space'])
  await show()
  expect(rows()).toHaveLength(0)
})

test('large inbox totals cover every match and loading more moves focus to the next page', async () => {
  const mails = Array.from({ length: 54 }, (_, id) => ({ ...invoice, id, preview_snippet: '1 TL' }))
  await show({ mails, onOpenMessage: vi.fn() })
  expect(rows()).toHaveLength(50)
  expect(document.querySelector('tbody td:last-child').textContent).toBe('54.00')
  await click('Load more')
  expect(rows()).toHaveLength(54)
  expect(rows()[50].contains(document.activeElement)).toBe(true)
  expect(document.querySelector('.rr-more')).toBeNull()
  await click('Dismiss')
  expect(document.querySelector('tbody td:last-child').textContent).toBe('53.00')
})
