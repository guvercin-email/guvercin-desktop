// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import { MailMuteControl, SearchDatePresets } from '../pages/DashboardPage.jsx'
import CommandPalette from '../components/CommandPalette.jsx'
import { OfflineSyncProvider } from '../context/OfflineSyncContext.jsx'
import { apiFetch } from '../utils/api.js'
import { getMailMuteUntil, setMailMuteUntil, shouldNotifyForMail } from '../utils/notificationSettings.js'
import { notify } from '../utils/notify.js'
import { changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', async (original) => {
  const t = (key, args) => key.replace(/{{(\w+)}}/g, (_, name) => args[name])
  return { ...await original(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn() }))

test('Q18 fills inclusive absolute dates and preserves existing search criteria', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2027, 0, 1, 0, 15))
  const criteria = { keywords: 'budget', readStatus: 'unread', hasAttachments: true }
  let draft = criteria
  const change = vi.fn((update) => { draft = update(draft) })
  await render(<SearchDatePresets setAdvancedSearchDraft={change} />)
  await click('Last 7 days')
  expect(draft).toEqual({ ...criteria, dateStart: '2026-12-26', dateEnd: '2027-01-01' })
  await click('Last 30 days')
  expect(draft).toEqual({ ...criteria, dateStart: '2026-12-03', dateEnd: '2027-01-01' })
  await click('Clear dates')
  expect(draft).toEqual({ ...criteria, dateStart: '', dateEnd: '' })
  expect(change).toHaveBeenCalledTimes(3)
})

test('Q19 ranks three stable IDs only for empty searches and resets on account switch', async () => {
  const run = vi.fn()
  const close = vi.fn()
  const ids = ['search', 'compose', 'folder-1', 'theme', 'refresh']
  const palette = (account = 'A', available = ids) => <CommandPalette key={account} isOpen={!!available.length}
    onClose={close} actions={available.map((id) => ({ id, label: id, keywords: ['all'], onSelect: () => run(id) }))} />
  const order = () => [...document.querySelectorAll('.cmd-palette-item-label')].map((node) => node.textContent)
  await render(palette())
  for (const id of ['search', 'compose', 'theme', 'refresh', 'compose', 'folder-1']) {
    await act(async () => document.getElementById('cmd-palette-option-' + id).click())
    await render(palette('A', []))
    await render(palette())
  }
  expect(order()).toEqual(['compose', 'refresh', 'theme', 'search', 'folder-1'])
  expect(document.querySelectorAll('.cmd-palette-item-category')).toHaveLength(3)
  await render(palette('A', ['folder-1', 'search', 'compose', 'theme']))
  expect(order()).toEqual(['compose', 'theme', 'folder-1', 'search'])
  const input = document.querySelector('[role=combobox]')
  await act(async () => changeValue(input, 'all'))
  expect(order()).toEqual(['folder-1', 'search', 'compose', 'theme'])
  const key = (key) => act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
  await key('ArrowDown')
  expect(input.getAttribute('aria-activedescendant')).toBe('cmd-palette-option-search')
  await key('Enter')
  expect(run).toHaveBeenLastCalledWith('search')
  expect(run).toHaveBeenCalledTimes(7)
  expect(close).toHaveBeenCalledTimes(7)
  await render(palette('B'))
  expect(order()).toEqual(ids)
})

test('Q20 temporary mute precedes VIP and leaves daily quiet hours and other accounts intact', () => {
  const now = new Date(2026, 11, 28, 21, 15).getTime()
  const until = now + 3_600_000
  const mail = { address: 'vip@example.test' }
  const prefs = { enabled: true, senderMode: 'vip', vipSenders: [mail.address] }
  expect(setMailMuteUntil('A', until)).toBe(true)
  expect(shouldNotifyForMail(prefs, mail, new Date(until - 1), 'A')).toBe(false)
  expect(shouldNotifyForMail(prefs, mail, new Date(until - 1), 'B')).toBe(true)
  expect(shouldNotifyForMail(prefs, mail, new Date(until), 'A')).toBe(true)
  expect(shouldNotifyForMail({ ...prefs, dndEnabled: true, quietStart: '22:00', quietEnd: '07:00' },
    mail, new Date(until), 'A')).toBe(false)
  localStorage.setItem('mail_mute_until_A', 'Infinity')
  expect(getMailMuteUntil('A')).toBe(0)
  expect(getMailMuteUntil(null)).toBe(0)
})

const mute = 'Mute new mail for this account for 1 hour'
test('Q20 menu reflects reopen, storage, focus, manual unmute and automatic expiry', async () => {
  vi.useFakeTimers()
  localStorage.setItem('notification_settings_A', '{"enabled":true}')
  const menu = <MailMuteControl accountId="A" />
  await render(menu)
  await click(mute)
  expect(getMailMuteUntil('A')).toBe(Date.now() + 3_600_000)
  await render(null)
  await render(menu)
  expect(document.querySelector('[role=status]').textContent).toContain('New mail muted until')
  await click('End temporary mute')
  expect(localStorage.getItem('mail_mute_until_A')).toBeNull()
  setMailMuteUntil('A', Date.now() + 100)
  await act(async () => window.dispatchEvent(new Event('storage')))
  expect(document.body.textContent).toContain('End temporary mute')
  await act(async () => vi.advanceTimersByTime(100))
  expect(document.body.textContent).toContain(mute)
  await click(mute)
  setMailMuteUntil('A', 0)
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(document.body.textContent).toContain(mute)
  expect(localStorage.getItem('notification_settings_A')).toBe('{"enabled":true}')
})

test('Q20 reports failed writes and tolerates unreadable storage', async () => {
  const error = vi.spyOn(notify, 'error').mockImplementation(() => {})
  const fail = () => { throw new Error('denied') }
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(fail)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail)
  await render(<MailMuteControl accountId="A" />)
  await click(mute)
  expect(error).toHaveBeenCalledWith('Failed to save.')
  expect(document.body.textContent).toContain(mute)
})

test('Q20 background polling skips muted arrivals and removes mute on account removal', async () => {
  vi.useFakeTimers()
  sessionStorage.setItem('guvercin_active_account_id', '1')
  const delivered = vi.fn()
  vi.stubGlobal('Notification', class {
    static permission = 'granted'
    constructor(title) { delivered(title) }
  })
  let ids = [1, 2]
  let uid = 1
  apiFetch.mockImplementation(async (path) => {
    if (path.includes('/auth/accounts')) return Response.json({ accounts: ids.map((account_id) => ({ account_id })) })
    if (path.includes('/status')) return Response.json({ last_sync_at: '2026-12-01', sync_state: 'idle' })
    return Response.json({ mails: [{ id: uid, name: path.includes('/2/') ? 'two' : 'one' }] })
  })
  setMailMuteUntil('2', Date.now() + 3_600_000)
  await render(<OfflineSyncProvider><div /></OfflineSyncProvider>)
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  uid++
  await poll()
  expect(delivered.mock.calls).toEqual([['one']])
  ids = [1]
  await poll()
  expect(localStorage.getItem('mail_mute_until_2')).toBeNull()
})
