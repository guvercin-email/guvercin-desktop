// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import WorkspaceSwitcherModal from '../components/WorkspaceSwitcherModal.jsx'
import {
  addWorkspace, createWorkspaceState, gateNotification, readWorkspaceState,
  saveWorkspaceState, visibleWorkspaceAccounts, WORKSPACE_STORAGE_KEY,
} from '../utils/workspaces.js'
import { button, changeValue, click, render } from './render.jsx'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, args) => key.replace(/{{(\w+)}}/g, (_, name) => args[name]),
    i18n: { language: 'en' },
  }),
}))

const accounts = [
  { account_id: 7, email_address: 'office@example.org' },
  { id: 'p', email: 'home@example.org' },
]
const picker = () => document.querySelector('input[type="datetime-local"]')
const setReturn = (value) => act(async () => changeValue(picker(), value))
const key = (name, shiftKey = false) => act(async () => {
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: name, bubbles: true, cancelable: true, shiftKey,
  }))
})
const toggle = (node) => act(async () => node.click())

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2027, 0, 4, 19, 30))
})

test('named modal traps Tab both ways, uses the latest Escape callback and restores focus', async () => {
  const opener = document.createElement('button')
  document.body.append(opener)
  opener.focus()
  const onClose = vi.fn()
  await render(<WorkspaceSwitcherModal open={false} />)
  expect(document.querySelector('dialog')).toBeNull()
  await render(<WorkspaceSwitcherModal open accounts={accounts} />)
  const dialog = document.querySelector('dialog')
  expect(dialog.open).toBe(true)
  expect(dialog.getAttribute('aria-modal')).toBe('true')
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent).toBe('Workspaces')
  expect(document.activeElement).toBe(button('All'))
  await key('Tab', true)
  const close = dialog.querySelector('button[aria-label="Close"]')
  expect(document.activeElement).toBe(close)
  await key('Tab', true)
  expect(document.activeElement).toBe(button('Start Gatekeeper'))
  await key('Tab')
  expect(document.activeElement).toBe(close)
  await render(<WorkspaceSwitcherModal open accounts={accounts} onClose={onClose} />)
  await key('Escape')
  expect(onClose).toHaveBeenCalledTimes(1)
  await render(<WorkspaceSwitcherModal open={false} />)
  expect(document.activeElement).toBe(opener)
  await key('Escape')
  expect(onClose).toHaveBeenCalledTimes(1)
})

test('account legends label independent memberships, including custom workspaces, across reopen', async () => {
  const onChange = vi.fn()
  saveWorkspaceState(addWorkspace(createWorkspaceState(), 'team', 'فريق'))
  const modal = <WorkspaceSwitcherModal open accounts={accounts} onChange={onChange} />
  await render(modal)
  const rows = document.querySelectorAll('fieldset')
  expect([...rows].map((row) => row.querySelector('legend bdi').textContent)).toEqual(accounts.map(
    (account) => account.email_address || account.email))
  const [work, personal, team] = rows[0].querySelectorAll('input')
  expect(work.labels[0].textContent).toBe('Work')
  expect(team.labels[0].textContent).toBe('فريق')
  await toggle(work)
  await toggle(personal)
  await toggle(team)
  await toggle(personal)
  await click('فريق')
  expect(button('فريق').getAttribute('aria-pressed')).toBe('true')
  expect(button('All').getAttribute('aria-pressed')).toBe('false')
  expect(onChange).toHaveBeenLastCalledWith(readWorkspaceState())
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual([accounts[0]])
  await render(null)
  await render(modal)
  expect(document.activeElement).toBe(button('فريق'))
  expect([...document.querySelectorAll('fieldset input')].map((input) => input.checked))
    .toEqual([true, false, true, false, false, false])
  await click('Personal')
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual([])
  await click('All')
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual(accounts)
})

test('Work quiet hours hide immediately, can be overridden for an hour and disabled', async () => {
  await render(<WorkspaceSwitcherModal open accounts={accounts} />)
  await toggle(document.querySelector('fieldset input'))
  const quiet = document.querySelector('section > label input')
  expect(quiet.labels[0].textContent).toContain('09:00–18:00')
  await toggle(quiet)
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual([accounts[1]])
  await click('Show Work for one hour')
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual(accounts)
  await click('Resume Work schedule')
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual([accounts[1]])
  await click('Show Work for one hour')
  await act(async () => {
    vi.setSystemTime(new Date(2027, 0, 4, 20, 30))
    window.dispatchEvent(new Event('focus'))
  })
  expect(button('Show Work for one hour')).toBeTruthy()
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual([accounts[1]])
  await toggle(quiet)
  expect(visibleWorkspaceAccounts(readWorkspaceState(), accounts)).toEqual(accounts)
})

test('invalid or past returns focus the picker and never activate the gate', async () => {
  await render(<WorkspaceSwitcherModal open />)
  for (const value of ['', '2027-01-04T19:30', '2027-01-03T10:00']) {
    await setReturn(value)
    await click('Start Gatekeeper')
    const alert = document.querySelector('[role="alert"]')
    expect(alert.textContent).toContain('future')
    expect(picker().getAttribute('aria-describedby')).toBe(alert.id)
    expect(picker().getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(picker())
    expect(localStorage.getItem(WORKSPACE_STORAGE_KEY)).toBeNull()
  }
})

test('local return time activates a banner, preserves concurrent holds and expires into a calm digest', async () => {
  await render(<WorkspaceSwitcherModal open accounts={accounts} />)
  await setReturn('2027-01-04T19:31')
  await click('Start Gatekeeper')
  expect(picker()).toBeNull()
  expect(readWorkspaceState().gatekeeper.until).toBe(new Date(2027, 0, 4, 19, 31).getTime())
  expect(document.querySelector('[role="status"]').textContent).toContain('Gatekeeper active until')
  const mail = { address: 'sender@example.org', category: 'Bills', subject: 'Private' }
  saveWorkspaceState(gateNotification(readWorkspaceState(), mail).state)
  await click('Work')
  saveWorkspaceState(gateNotification(readWorkspaceState(), mail).state)
  await act(async () => vi.advanceTimersByTime(59999))
  expect(document.body.textContent).not.toContain('sender@example.org')
  await act(async () => vi.advanceTimersByTime(1))
  expect(picker()).toBeTruthy()
  const status = document.querySelector('[role="status"]')
  expect(status.textContent).toContain('Notifications held while you were away — 2')
  expect(status.textContent).not.toContain('Private')
  expect([...status.querySelectorAll('dt')].map((node) => node.textContent)).toEqual(['sender@example.org', 'Bills'])
  expect([...status.querySelectorAll('dd')].map((node) => node.textContent)).toEqual(['2', '2'])
  await click('Dismiss')
  expect(status.textContent).toBe('')
  expect(readWorkspaceState().gatekeeper.bySender).toEqual({})
  expect(document.activeElement).toBe(picker())
})

test('early return and native cancel are separate actions', async () => {
  const onClose = vi.fn()
  await render(<WorkspaceSwitcherModal open onClose={onClose} />)
  await setReturn('2027-01-06T08:00')
  await click('Start Gatekeeper')
  await act(async () => document.querySelector('dialog').dispatchEvent(new Event('cancel', { cancelable: true })))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(readWorkspaceState().gatekeeper.until).toBeGreaterThan(Date.now())
  await click('End Gatekeeper')
  expect(readWorkspaceState().gatekeeper.until).toBe(0)
  expect(document.querySelector('[role="status"]').textContent).toBe('')
  expect(picker()).toBeTruthy()
})

test('a failed write announces the error and does not claim that notifications are held', async () => {
  const onChange = vi.fn()
  const storage = { getItem: () => null, setItem() { throw new Error('quota') } }
  await render(<WorkspaceSwitcherModal open storage={storage} onChange={onChange} />)
  await setReturn('2027-01-06T08:00')
  await click('Start Gatekeeper')
  expect(document.querySelector('[role="alert"]').textContent).toContain('Could not save')
  expect(document.querySelector('[role="status"]').textContent).toBe('')
  expect(picker().value).toBe('2027-01-06T08:00')
  expect(onChange).not.toHaveBeenCalled()
})
