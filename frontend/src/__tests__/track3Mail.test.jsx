// @vitest-environment jsdom
import { act, useState } from 'react'
import { expect, test, vi } from 'vitest'
import { SnoozeDialog } from '../pages/dashboard/MailDialogs.jsx'
import SubscriptionsModal from '../components/SubscriptionsModal.jsx'
import AttachmentsHub from '../components/AttachmentsHub.jsx'
import ExternalLinkPrompt from '../components/ExternalLinkPrompt.jsx'
import { apiFetch } from '../utils/api.js'
import { copyTextToClipboard } from '../utils/externalLinks.js'
import { analyzeLink, sanitizeLink } from '../utils/linkSanitizer.js'
import { changeValue, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
  const t = (key, args) => key.replace(/{{(\w+)}}/g, (_, name) => args[name])
  return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn() }))
vi.mock('../utils/externalLinks.js', async (original) => ({ ...await original(), copyTextToClipboard: vi.fn() }))

function Snooze({ save }) {
  const [draft, setDraft] = useState({ account: 7, key: 42, date: '' })
  return <SnoozeDialog snoozeDraft={draft} setSnoozeDraft={setDraft}
    saveSnooze={(event) => { event.preventDefault(); save(draft) }} />
}

test('Q04 fills local times across midnight and next Monday without submitting', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 28, 23, 30, 53, 100))
  const save = vi.fn()
  await render(<Snooze save={save} />)
  const input = document.querySelector('input')
  for (const [preset, date] of [
    ['In one hour', '2026-12-29T00:30'],
    ['Tomorrow at 09:00', '2026-12-29T09:00'],
    ['Next Monday at 09:00', '2027-01-04T09:00'],
  ]) {
    await click(preset)
    expect(input.value).toBe(date)
  }
  expect(save).not.toHaveBeenCalled()
  await act(async () => changeValue(input, '2027-01-05T10:00'))
  await click('Snooze message')
  expect(save).toHaveBeenCalledExactlyOnceWith({ account: 7, key: 42, date: '2027-01-05T10:00' })
})

test.runIf(Intl.DateTimeFormat().resolvedOptions().timeZone === 'America/New_York')(
  'Q04 adds elapsed time across spring DST and rejects an ambiguous fall hour', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-08T01:30:00-05:00'))
    await render(<Snooze />)
    await click('In one hour')
    expect(document.querySelector('input').value).toBe('2026-03-08T03:30')
    vi.setSystemTime(new Date('2026-11-01T01:30:00-04:00'))
    await click('In one hour')
    expect(document.querySelector('[role=alert]').textContent).toBe('Choose a future snooze time.')
    expect(document.querySelector('input').value).toBe('2026-03-08T03:30')
  },
)

test('Q06 combines counted unread totals with search, refresh and account reset', async () => {
  const items = [[4, 4], [4, 3], [0, 0], [], [3, 4], ['2', '2']].map(([message_count, unread_count], i) =>
    ({ message_count, unread_count, sender_address: 'list' + i + '@example.test' }))
  const api = { listSubscriptions: vi.fn().mockResolvedValue(items), bulkSenderAction: vi.fn(), unsubscribeSender: vi.fn() }
  const modal = (id) => <SubscriptionsModal open accountId={id} api={api} />
  await render(modal('A'))
  const names = () => [...document.querySelectorAll('.subs-modal__address')].map((node) => node.textContent)
  const toggle = () => act(async () => document.querySelector('input[type=checkbox]').click())
  const query = (value) => act(async () => changeValue(document.querySelector('input[type=search]'), value))
  await toggle()
  expect(names()).toEqual([items[0].sender_address])
  await query('list1')
  expect(document.body.textContent).toContain('No results')
  await query('')
  await toggle()
  expect(names()).toEqual(items.map((item) => item.sender_address))
  expect(api.listSubscriptions).toHaveBeenCalledTimes(1)
  await toggle()
  await click('Refresh')
  expect(names()).toHaveLength(1)
  await render(modal('B'))
  expect(names()).toHaveLength(items.length)
  expect(api.bulkSenderAction).not.toHaveBeenCalled()
  expect(api.unsubscribeSender).not.toHaveBeenCalled()
})

test('Q09 submits sender and MiB floor before paging and ignores stale responses', async () => {
  const stale = deferred()
  const file = { filename: 'floor.pdf', category: 'documents', size_bytes: 5242880 }
  apiFetch.mockImplementation(async () => Response.json({ attachments: [file], next_offset: 50 }))
  await render(<AttachmentsHub accountId={7} />)
  const lastParams = () => Object.fromEntries(new URL(apiFetch.mock.lastCall[0], 'https://example.test').searchParams)
  await click('List')
  await click('Documents')
  apiFetch.mockReturnValueOnce(stale.promise)
  await click('Next')
  expect(lastParams().offset).toBe('50')
  const signal = apiFetch.mock.lastCall[1].signal
  const [filename, sender] = document.querySelectorAll('input')
  const size = document.querySelector('select')
  await act(async () => {
    changeValue(filename, ' floor ')
    changeValue(sender, ' Deniz ')
    size.value = '5'
    size.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(apiFetch).toHaveBeenCalledTimes(3)
  await click('Search')
  expect(lastParams()).toEqual({ search: 'floor', sender: 'Deniz', min_size: '5242880', category: 'documents', offset: '0', limit: '50' })
  expect(signal.aborted).toBe(true)
  await act(async () => stale.resolve(Response.json({ attachments: [] })))
  expect(document.querySelector('.attachments-hub__items--list').textContent).toContain('floor.pdf')
  await click('Clear filters')
  expect(lastParams()).toEqual({ category: 'documents', limit: '50', offset: '0' })
  expect([filename.value, sender.value, size.value]).toEqual(['', '', ''])
})

test('Q16 counts duplicates without re-encoding and distinguishes protected queries', () => {
  const url = 'https://a.test/?utm_x=a&utm_x=b&x=%2f#s'
  expect(analyzeLink(url)).toEqual({ url: 'https://a.test/?x=%2f#s', removed: 2, preserved: false })
  for (const original of ['https://a.test/?sig=x&utm_a=1', 'https://a.test/?code=1&state=a', 'https://a.test/password/reset?utm_a=2']) {
    expect(analyzeLink(original)).toEqual({ url: original, removed: 0, preserved: true })
    expect(sanitizeLink(original)).toBe(original)
  }
  for (const original of ['invalid', 'https://a.test/', 'https://a.test/?a=%2b', null]) {
    expect(analyzeLink(original)).toEqual({ url: original, removed: 0, preserved: false })
    expect(sanitizeLink(original)).toBe(original)
  }
})

test('Q16 explains without exposing fields and keeps copy targets distinct', async () => {
  const url = 'https://a.test/?utm_x=private&utm_x=b&x=%2f#s'
  const onSelect = vi.fn()
  const prompt = (value) => <ExternalLinkPrompt open url={value} onSelect={onSelect} />
  await render(prompt(url))
  const note = () => document.querySelector('.elp-clean-note')?.textContent
  expect(note()).toContain('Tracking fields removed: 2')
  expect(note()).not.toMatch(/private|utm_x|a\.test/)
  await click('Copy')
  await click('Copy link to clipboard')
  expect(copyTextToClipboard.mock.calls).toEqual([['https://a.test/?x=%2f#s'], [url]])
  await render(prompt('https://a.test/?sig=secret'))
  expect(note()).toBe('Original query kept to avoid breaking this link.')
  await click('Copy')
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('copy', false, false)
  await render(prompt('https://a.test/'))
  expect(note()).toBeUndefined()
})
