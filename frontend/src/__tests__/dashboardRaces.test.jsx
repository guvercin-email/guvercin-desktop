// @vitest-environment jsdom
import { act } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import DashboardPage from '../pages/DashboardPage.jsx'
import { setShortcut } from '../utils/keyboardShortcuts.js'
import { OPEN_MAIL_DEEPLINK } from '../utils/multiAccountNotifications.js'
import { click, deferred, render } from './render.jsx'

const { apiFetch, listOutboxItems, maximize, getCurrentWindow, mailView } = vi.hoisted(() => ({
    apiFetch: vi.fn(),
    listOutboxItems: vi.fn(),
    maximize: vi.fn(),
    getCurrentWindow: vi.fn(),
    mailView: { current: null },
}))

vi.mock('react-i18next', async (importOriginal) => {
    const t = (key) => key
    return { ...await importOriginal(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})
vi.mock('../utils/api.js', async (importOriginal) => ({ ...await importOriginal(), apiFetch }))
vi.mock('../utils/outboxApi.js', async (importOriginal) => ({ ...await importOriginal(), listOutboxItems }))
vi.mock('../utils/windowPreferences.js', async (importOriginal) => ({
    ...await importOriginal(), shouldUseFullscreen: () => true,
}))
vi.mock('@tauri-apps/api/window', async (importOriginal) => ({ ...await importOriginal(), getCurrentWindow }))
vi.mock('../context/OfflineSyncContext.jsx', () => {
    const status = { backendReachable: true, networkOnline: false, refreshStatus: vi.fn(), flushQueue: vi.fn() }
    return { useOfflineSync: () => status }
})
vi.mock('../components/CommandPaletteV2.jsx', () => ({
    default: ({ isOpen }) => isOpen && <div data-test-palette />,
}))
vi.mock('../components/OutboxPanel.jsx', () => ({
    default: ({ onChanged }) => <button onClick={onChanged}>Refresh badge</button>,
}))
vi.mock('../components/UpdateBanner.jsx', () => ({ default: () => null }))
vi.mock('../pages/dashboard/MailSection.jsx', () => ({
    MailSection: (props) => {
        mailView.current = props
        return (
            <>
                <button onClick={props.onOpenOutbox}>Open outbox</button>
                <button onClick={props.toggleMailFullscreen}>Toggle reading mode</button>
                <output data-test-outbox>{props.outboxCounts?.total}</output>
                <output data-test-reading>{props.isMailFullscreen ? 'full' : 'normal'}</output>
            </>
        )
    },
}))

function dashboard() {
    localStorage.setItem('current_account_id', '7')
    apiFetch.mockImplementation(async (path) => Response.json(path.includes('/auth/accounts')
        ? { accounts: [{ account_id: 7, email_address: 'mail@example.test' }, { account_id: 8, email_address: 'next@example.test' }] }
        : { mails: [], folders: [], items: [] }))
    return <MemoryRouter><DashboardPage /></MemoryRouter>
}

test('outbox action refresh supersedes a pending badge poll', async () => {
    const older = deferred()
    const latest = deferred()
    listOutboxItems.mockReset().mockReturnValueOnce(older.promise).mockReturnValueOnce(latest.promise)
    await render(dashboard())
    const prototype = HTMLDialogElement.prototype
    const original = Object.getOwnPropertyDescriptors(prototype)
    prototype.showModal = function () { this.open = true }
    prototype.close = function () { this.open = false }
    try {
        await click('Open outbox')
        await click('Refresh badge')
        const firstOptions = listOutboxItems.mock.calls[0][1]
        expect(firstOptions?.signal.aborted).toBe(true)
        await act(async () => latest.resolve([{ status: 'pending' }]))
        await act(async () => older.resolve([{ status: 'pending' }, { status: 'failed' }]))
        expect(document.querySelector('[data-test-outbox]').textContent).toBe('1')
    } finally {
        await render(<div>Left dashboard</div>)
        delete prototype.showModal
        delete prototype.close
        Object.defineProperties(prototype, original)
    }
})

test('a native dialog owns Escape and blocks dashboard keyboard commands', async () => {
    listOutboxItems.mockReset().mockResolvedValue([])
    await render(dashboard())
    await click('Toggle reading mode')
    const dialog = document.createElement('dialog')
    dialog.open = true
    document.body.append(dialog)
    const key = (key, mods = {}) => act(async () => window.dispatchEvent(new KeyboardEvent('keydown', {
        key, cancelable: true, ...mods,
    })))
    await key('Escape')
    expect(document.querySelector('[data-test-reading]').textContent).toBe('full')
    dialog.remove()
    await key('Escape')
    expect(document.querySelector('[data-test-reading]').textContent).toBe('normal')

    const primary = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
    await key('k', { ...primary, isComposing: true })
    expect(document.querySelector('[data-test-palette]')).toBeNull()
    await key('k', { ...primary, repeat: true })
    expect(document.querySelector('[data-test-palette]')).toBeNull()
    await key('k', primary)
    expect(document.querySelector('[data-test-palette]')).not.toBeNull()
})

test('a late native maximize cannot install a resize listener after dashboard unmount', async () => {
    const pending = deferred()
    maximize.mockReset().mockReturnValue(pending.promise)
    getCurrentWindow.mockReturnValue({ maximize })
    listOutboxItems.mockReset().mockResolvedValue([])
    const listen = vi.spyOn(window, 'addEventListener')
    window.__TAURI_INTERNALS__ = {}
    try {
        await render(dashboard())
        await act(async () => vi.waitFor(() => expect(maximize).toHaveBeenCalledOnce()))
        await render(<div>Left dashboard</div>)
        await act(async () => pending.resolve())
        expect(listen.mock.calls.some(([event]) => event === 'resize')).toBe(false)
    } finally {
        delete window.__TAURI_INTERNALS__
    }
})

test('a stale cache refresh cannot invalidate the current account’s same-folder list', async () => {
    listOutboxItems.mockReset().mockResolvedValue([])
    await render(dashboard())
    const previousLoader = mailView.current.loadMailsFromCache
    const nextList = deferred()
    const defaultFetch = apiFetch.getMockImplementation()
    apiFetch.mockImplementation((path, options) => path.startsWith('/api/offline/8/local-list')
        ? nextList.promise : defaultFetch(path, options))
    await act(async () => window.dispatchEvent(new CustomEvent(OPEN_MAIL_DEEPLINK, {
        detail: { accountId: 8, mailbox: 'INBOX', uid: '12' },
    })))
    expect(mailView.current.accountId).toBe('8')
    const countBefore = apiFetch.mock.calls.length
    await act(async () => previousLoader('INBOX'))
    expect(apiFetch.mock.calls.length).toBe(countBefore)
    await act(async () => nextList.resolve(Response.json({ mails: [{ id: '12', subject: 'Account 8' }] })))
    expect(mailView.current.mails).toEqual([{ id: '12', subject: 'Account 8', mailbox: 'INBOX' }])
})

test('custom command-palette and shortcut-help keys reach the configured mail action', async () => {
    listOutboxItems.mockReset().mockResolvedValue([])
    await render(dashboard())
    const primary = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
    for (const [combo, key, modifiers] of [['Ctrl+K', 'k', primary], ['Shift+?', '?', { shiftKey: true }]]) {
        await act(async () => setShortcut('advanced_search', { enabled: true, keys: combo }))
        await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...modifiers })))
        expect(mailView.current.shortcutsBlocked).toBe(true)
        expect(document.querySelector('[data-test-palette]')).toBeNull()
        expect(document.querySelector('.db-advanced-search-panel')).not.toBeNull()
        await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })))
        expect(mailView.current.shortcutsBlocked).toBe(false)
    }
})
