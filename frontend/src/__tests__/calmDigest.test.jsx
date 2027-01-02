// @vitest-environment jsdom
import { act } from 'react'
import i18n from 'i18next'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { OfflineSyncProvider, useOfflineSync } from '../context/OfflineSyncContext.jsx'
import DashboardPage from '../pages/DashboardPage.jsx'
import { apiFetch } from '../utils/api.js'
import { initNotifications, subscribeNotificationOpen } from '../utils/notifications.js'
import { saveNotificationSettings, setMailMuteUntil } from '../utils/notificationSettings.js'
import { click, render } from './render.jsx'

const native = vi.hoisted(() => ({ invoke: vi.fn(), send: vi.fn(), focused: false, onFocus: null }))

vi.mock('../utils/api.js', async (original) => ({ ...await original(), apiFetch: vi.fn() }))
vi.mock('@tauri-apps/api/core', async (original) => ({ ...await original(), invoke: native.invoke }))
vi.mock('@tauri-apps/api/window', async (original) => ({
  ...await original(),
  getCurrentWindow: () => ({
    isFocused: async () => native.focused,
    onFocusChanged: async (listener) => { native.onFocus = listener },
  }),
}))
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: async () => true,
  requestPermission: async () => 'granted',
  onAction: async () => ({ unregister: async () => {} }),
  removeActive: async () => {},
  sendNotification: native.send,
}))
vi.mock('../pages/dashboard/MailSection.jsx', () => ({ MailSection: ({ injectedMainBar }) => injectedMainBar }))
vi.mock('../components/UpdateBanner.jsx', () => ({ default: () => null }))

const inboxes = {}
let accountIds

const row = (uid, extra) => ({ id: String(uid), uid_validity: 5, seen: false, name: `Sender ${uid}`, subject: `Subject ${uid}`, ...extra })
const receive = (accountId, from, to = from) => {
  for (let uid = from; uid <= to; uid += 1) inboxes[accountId].unshift(row(uid))
}
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const badges = () => native.invoke.mock.calls.filter(([command]) => command === 'set_unread_badge').map(([, { count }]) => count)
const passive = () => native.invoke.mock.calls.filter(([command]) => command === 'plugin:notification|notify').map(([, { options }]) => options)
const active = () => native.send.mock.calls.map(([options]) => options)

// Reports counts the way the dashboard does after a mailbox action.
function ReportCounts({ accountId, counts }) {
  const { reportMailboxCounts } = useOfflineSync()
  return <button onClick={() => reportMailboxCounts(accountId, counts)}>Report {accountId}</button>
}

async function start(children = null) {
  await render(<OfflineSyncProvider>{children}</OfflineSyncProvider>)
  await advance(0)
}

beforeEach(async () => {
  if (!i18n.isInitialized) {
    await i18n.init({ lng: 'en', resources: {}, nsSeparator: false, keySeparator: false, interpolation: { escapeValue: false } })
  }
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 30, 12, 0))
  window.__TAURI_INTERNALS__ = {}
  native.focused = false
  native.invoke.mockReset().mockResolvedValue(null)
  native.send.mockReset()
  accountIds = [1, 2]
  Object.assign(inboxes, { 1: [row(1)], 2: [row(1)] })
  sessionStorage.setItem('guvercin_active_account_id', '1')
  localStorage.setItem('current_account_id', '1')
  apiFetch.mockImplementation(async (path) => {
    const id = path.match(/\/api\/offline\/(\d+)\//)?.[1]
    if (path.includes('/auth/accounts')) return Response.json({ accounts: accountIds.map((account_id) => ({ account_id, email_address: `${account_id}@example.test` })) })
    if (path.includes('/status')) return Response.json({ backend_reachable: true, last_sync_at: '2026-12-01', sync_state: 'idle' })
    if (path.includes('/mailbox-counts')) {
      const mails = inboxes[id]
      return Response.json({ counts: { INBOX: { unread: mails.filter((mail) => !mail.seen).length, total: mails.length }, Trash: { unread: 40, total: 40 } } })
    }
    if (path.includes('/local-list')) return Response.json({ mails: inboxes[id].slice(0, 50) })
    if (path.includes('/outbox')) return Response.json([])
    return Response.json({ mails: [], folders: [], items: [] })
  })
  await initNotifications()
})

afterEach(() => {
  delete window.__TAURI_INTERNALS__
})

test('twenty arrivals in the active account become one summary', async () => {
  await start()
  receive(1, 2, 21)
  await advance(10_000)
  expect(active()).toEqual([expect.objectContaining({ title: '20 new messages', body: 'Sender 21, Sender 20, Sender 19, …' })])
  expect(passive()).toEqual([])
  await advance(120_000)
  expect(active()).toHaveLength(1)
})

test('later arrivals wait for one digest that leaves out messages read meanwhile', async () => {
  await start()
  receive(1, 2)
  await advance(10_000)
  expect(active()).toEqual([expect.objectContaining({ title: 'Sender 2', body: 'Subject 2' })])
  receive(1, 3, 6)
  await advance(10_000)
  inboxes[1].find((mail) => mail.id === '4').seen = true
  await advance(39_000)
  expect(active()).toHaveLength(1)
  await advance(11_000)
  expect(active()).toHaveLength(2)
  expect(active()[1].title).toBe('3 new messages')
})

test('muting an account mid-window suppresses its pending digest, VIP senders included', async () => {
  saveNotificationSettings('2', { senderMode: 'vip', vipSenders: ['vip@example.test'], vipBypassQuietHours: true })
  inboxes[2] = [row(1)]
  await start()
  const vip = (uid) => inboxes[2].unshift(row(uid, { address: 'vip@example.test' }))
  vip(2)
  await advance(10_000)
  expect(passive()).toHaveLength(1)
  expect(passive()[0].extra.guvercinMail).toMatchObject({ accountId: '2', uid: '2' })
  vip(3)
  vip(4)
  await advance(10_000)
  setMailMuteUntil('2', Date.now() + 3_600_000)
  await advance(180_000)
  expect(passive()).toHaveLength(1)
})

test('a passive account digest carries no single-message link and hides senders without previews', async () => {
  saveNotificationSettings('2', { showPreview: false, soundMode: 'none' })
  await start()
  receive(2, 2, 4)
  await advance(10_000)
  expect(passive()).toEqual([{ title: 'guvercin', body: '3 new messages', sound: undefined }])
  expect(active()).toEqual([])
})

test('a focused window silences the active account only', async () => {
  native.focused = true
  await start()
  receive(1, 2)
  receive(2, 2)
  await advance(10_000)
  expect(active()).toEqual([])
  expect(passive()).toHaveLength(1)
  native.focused = false
  receive(1, 3)
  await advance(10_000)
  expect(active()).toHaveLength(1)
})

test('switching accounts neither repeats nor loses a notification', async () => {
  await start()
  receive(1, 2)
  await advance(10_000)
  await act(async () => window.dispatchEvent(new CustomEvent('guvercin-account-session-changed', { detail: { accountId: 2 } })))
  receive(2, 2)
  await advance(10_000)
  expect(active().map(({ title }) => title)).toEqual(['Sender 2', 'Sender 2'])
  expect(passive()).toEqual([])
})

test('sign-out and account removal cancel pending digests', async () => {
  await start()
  receive(1, 2)
  receive(2, 2)
  await advance(10_000)
  receive(1, 3)
  receive(2, 3)
  await advance(10_000)
  accountIds = [1]
  await advance(10_000)
  await act(async () => window.dispatchEvent(new CustomEvent('guvercin-account-session-changed', { detail: { accountId: null } })))
  await advance(180_000)
  expect(active()).toHaveLength(1)
  expect(passive()).toHaveLength(1)
  expect(badges().at(-1)).toBe(0)
})

test('clicking a digest does not open one of its messages', async () => {
  const opened = vi.fn()
  const unsubscribe = subscribeNotificationOpen(opened)
  await start()
  receive(1, 2, 3)
  await advance(10_000)
  native.onFocus({ payload: true })
  expect(opened.mock.calls).toEqual([[{ kind: 'digest' }]])
  unsubscribe()
})

test('the badge is the inbox total of all accounts and follows reported counts', async () => {
  receive(2, 2, 3)
  await start(<>
    <ReportCounts accountId={1} counts={{ INBOX: { unread: 0, total: 1 } }} />
    <ReportCounts accountId={2} counts={{ INBOX: { unread: 90 } }} />
  </>)
  expect(badges().at(-1)).toBe(4)
  await click('Report 1')
  expect(badges().at(-1)).toBe(3)
  await click('Report 2') // not the active account
  expect(badges().at(-1)).toBe(3)
  saveNotificationSettings('1', { badgeMode: 'total' })
  await advance(10_000)
  expect(badges().at(-1)).toBe(4)
  saveNotificationSettings('1', { badgeMode: 'off' })
  await advance(10_000)
  expect(badges().at(-1)).toBe(0)
})

test('a detached window writes no badge and sends no notifications', async () => {
  window.__GUV_DETACHED__ = true
  try {
    await start()
    receive(1, 2)
    await advance(60_000)
    expect(badges()).toEqual([])
    expect(active()).toEqual([])
  } finally {
    delete window.__GUV_DETACHED__
  }
})

test('the dashboard shares the badge and shows only the active account in the notification center', async () => {
  await start(<MemoryRouter><DashboardPage /></MemoryRouter>)
  await advance(5_000)
  receive(1, 2, 3)
  receive(2, 2)
  await advance(30_000)
  expect(active()).toHaveLength(1)
  expect(badges()).toEqual([0, 2, 5]) // no second writer reporting one account's count
  await act(async () => document.querySelector('.db-notif-wrapper > button').click())
  const items = () => [...document.querySelectorAll('.db-notif-popover button[role=menuitem]')]
    .map((node) => node.textContent).filter((text) => text.startsWith('Sender'))
  expect(items()).toEqual(['Sender 3Subject 3', 'Sender 2Subject 2'])
  await click('Clear all')
  expect(items()).toEqual([])
})
