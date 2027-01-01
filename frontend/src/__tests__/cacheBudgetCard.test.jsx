// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import CacheBudgetCard from '../components/CacheBudgetCard.jsx'
import { getCacheBudget, setCacheBudget } from '../utils/cacheBudget.js'
import { click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, vars) => key.replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name]),
    i18n: { language: 'en' },
  }),
}))

const MiB = 1024 ** 2
const identity = { account_id: 1, mailbox: 'INBOX', uid_validity: 5, uid: '8' }
const message = { ...identity, cached_bytes: 600 * MiB, can_refetch: true, subject: 'Travel' }
const part = { ...identity, attachment_id: '1', filename: 'photo.jpg', size_bytes: 100 * MiB }
const props = {
  accountId: 1,
  messages: [message],
  attachments: [part, { ...part, attachment_id: '2', filename: 'clip.mp4', size_bytes: 300 * MiB }],
}
const safety = 'Clears local cache only — your messages stay safe on the mail server.'
const select = () => document.querySelector('select')
const meter = () => document.querySelector('[role="meter"]')
const buttons = () => [...document.querySelectorAll('button')]
const references = (element, attribute) => element.getAttribute(attribute).split(' ')
  .map(id => document.getElementById(id).textContent).join(' ')

async function choose(value) {
  await act(async () => {
    select().value = value
    select().dispatchEvent(new Event('change', { bubbles: true }))
  })
}

test('empty accounts have no actions, no fabricated percentage and an explicit local safety note', async () => {
  await render(<CacheBudgetCard />)
  expect(document.querySelector('section')).toBeNull()
  await render(<CacheBudgetCard accountId={1} />)
  expect(references(document.querySelector('section'), 'aria-labelledby')).toBe('Local cache budget')
  expect(document.body.textContent).toContain(safety)
  expect(document.body.textContent).toContain('No cached attachments.')
  expect(document.body.textContent).toContain('0 B used locally')
  expect(buttons()).toHaveLength(0)
  expect(select().value).toBe('unlimited')
  expect(meter()).toBeNull()
  await choose('2 GiB')
  expect(meter().getAttribute('aria-valuenow')).toBe('0')
})

test('changing the limit saves only the account preference and never triggers cleanup or network access', async () => {
  const onEvictLocal = vi.fn()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await render(<CacheBudgetCard {...props} onEvictLocal={onEvictLocal} />)
  expect(select().labels[0].textContent).toContain('Account limit')
  expect([...select().options].map(option => option.textContent))
    .toEqual(['Unlimited', '512 MiB', '1 GiB', '2 GiB', '5 GiB'])
  select().focus()
  expect(document.activeElement).toBe(select())
  expect([...document.querySelectorAll('dd')].map(node => node.textContent))
    .toEqual(['200 MiB', '400 MiB', '600 MiB'])
  await choose('512 MiB')
  expect(localStorage.length).toBe(1)
  expect(getCacheBudget(1)).toBe('512 MiB')
  expect(meter().getAttribute('aria-valuemax')).toBe(String(512 * MiB))
  expect(meter().getAttribute('aria-valuenow')).toBe(String(512 * MiB))
  expect(meter().getAttribute('aria-valuetext')).toBe('600 MiB of 512 MiB used locally')
  expect(document.querySelector('[role="status"]').textContent).toContain('88 MiB over budget')

  await render(<CacheBudgetCard {...props} accountId={2} />)
  expect(select().value).toBe('unlimited')
  expect(document.body.textContent).not.toContain('clip.mp4')
  expect(document.body.textContent).not.toContain('Travel')
  await choose('5 GiB')
  await render(<CacheBudgetCard {...props} onEvictLocal={onEvictLocal} />)
  expect(select().value).toBe('512 MiB')
  expect(getCacheBudget(2)).toBe('5 GiB')
  await choose('1 GiB')
  expect(meter().getAttribute('aria-valuenow')).toBe(String(600 * MiB))
  expect(document.body.textContent).not.toContain('over budget')
  await choose('unlimited')
  expect(meter()).toBeNull()
  expect(onEvictLocal).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

test('corrupt or inaccessible preferences fall back safely and failed writes are visible', async () => {
  localStorage.setItem('cache_budget_1', 'toString')
  expect(getCacheBudget(1)).toBe('unlimited')
  expect(setCacheBudget(1, '7 GiB')).toBe(false)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
  await render(<CacheBudgetCard {...props} />)
  await choose('2 GiB')
  expect(document.querySelector('[role="alert"]').textContent).toContain('Could not save')
  expect(select().value).toBe('unlimited')
  save.mockRestore()
  await choose('5 GiB')
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(select().value).toBe('5 GiB')
})

test('ranks the top five, isolates RTL filenames and describes the full effect on each native button', async () => {
  const attachments = Array.from({ length: 8 }, (_, i) => ({
    ...part, attachment_id: String(i), filename: `ملف-${i}.txt`, size_bytes: (i + 1) * MiB,
  }))
  await render(<div dir="rtl"><CacheBudgetCard {...props} attachments={attachments} onEvictLocal={vi.fn()} /></div>)
  expect(buttons()).toHaveLength(5)
  expect([...document.querySelectorAll('li strong bdi:first-child')].map(node => node.textContent))
    .toEqual([7, 6, 5, 4, 3].map(i => `ملف-${i}.txt`))
  const action = buttons()[0]
  action.focus()
  expect(document.activeElement).toBe(action)
  expect(action.type).toBe('button')
  expect(references(action, 'aria-labelledby')).toContain('Evict local copy ملف-7.txt')
  const description = references(action, 'aria-describedby')
  expect(description).toContain('Travel · INBOX · Whole message: 600 MiB')
  expect(description).toContain('message body and all its attachments')
  expect(description).toContain(safety)
})

test('one click sends only the scoped identity and blocks duplicate sibling actions until refresh', async () => {
  const pending = deferred()
  const onEvictLocal = vi.fn(() => pending.promise)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await render(<CacheBudgetCard {...props} onEvictLocal={onEvictLocal} />)
  await click('Evict local copy')
  expect(buttons().every(node => node.disabled)).toBe(true)
  await act(async () => buttons()[1].click())
  expect(onEvictLocal.mock.calls).toEqual([[identity]])
  expect(document.querySelector('ol').getAttribute('aria-busy')).toBe('true')
  await act(async () => pending.resolve())
  await render(<CacheBudgetCard {...props} messages={[]} onEvictLocal={onEvictLocal} />)
  expect(buttons()).toHaveLength(0)
  expect(document.body.textContent).toContain('0 B used locally')
  expect(fetch).not.toHaveBeenCalled()
})

test('protected messages have no action and missing callbacks disable eviction', async () => {
  const onEvictLocal = vi.fn()
  await render(<CacheBudgetCard {...props} onEvictLocal={onEvictLocal} messages={[{ ...message, is_draft: true }]} />)
  expect(document.body.textContent).toContain('Protected local copy')
  expect([...document.querySelectorAll('dd')].map(node => node.textContent))
    .toEqual(['200 MiB', '400 MiB', '0 B'])
  expect(buttons()).toHaveLength(0)
  await render(<CacheBudgetCard {...props} />)
  expect(buttons()[0].disabled).toBe(true)
  expect(onEvictLocal).not.toHaveBeenCalled()
})

test('failed local eviction is retryable, and a late failure stays with its original account', async () => {
  const pending = deferred()
  const onEvictLocal = vi.fn().mockRejectedValueOnce(new Error('private details'))
    .mockImplementationOnce(async () => { await pending.promise; throw new Error('late') })
  await render(<CacheBudgetCard {...props} onEvictLocal={onEvictLocal} />)
  await click('Evict local copy')
  expect(document.querySelector('[role="alert"]').textContent).toBe('Could not clear the local copy.')
  expect(buttons()[0].disabled).toBe(false)
  await click('Evict local copy')
  expect(document.querySelector('[role="alert"]')).toBeNull()
  await render(<CacheBudgetCard accountId={2} />)
  await act(async () => pending.resolve())
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(document.body.textContent).not.toContain('Travel')
})
