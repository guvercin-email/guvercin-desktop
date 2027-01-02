// @vitest-environment jsdom
import { act } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import LoginPage from '../pages/LoginPage.jsx'
import SettingsPage from '../pages/SettingsPage.jsx'
import { clearTempAccountForm, getTempAccountForm } from '../utils/setupSession.js'
import { button, click, changeValue, deferred, render } from './render.jsx'

vi.mock('react-i18next', async (importOriginal) => {
    const t = (key) => key
    return { ...await importOriginal(), useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})

afterEach(clearTempAccountForm)

vi.mock('../context/ThemeContext.jsx', () => ({
    useTheme: () => ({ themeMode: 'system', themeName: 'light', availableThemes: [] }),
}))

function login(formData) {
    return (
        <MemoryRouter initialEntries={[{ pathname: '/login', state: formData && { formData } }]}>
            <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/theme" element={<h1>Theme step</h1>} />
            </Routes>
        </MemoryRouter>
    )
}

test('cancelling an in-flight Google poll cannot finish a replacement sign-in', async () => {
    vi.useFakeTimers()
    const firstStatus = deferred()
    let beginCalls = 0
    let firstSignal
    const fetch = vi.fn(async (url, options) => {
        const path = new URL(url).pathname
        if (path.endsWith('/accounts')) return Response.json({ accounts: [] })
        if (path.endsWith('/begin')) {
            beginCalls += 1
            return Response.json({ flow_id: beginCalls, auth_url: `https://example.test/consent/${beginCalls}` })
        }
        if (path.endsWith('/status/1')) {
            firstSignal = options.signal
            return firstStatus.promise
        }
        return Response.json({ status: 'ready', email: 'second@example.test' })
    })
    vi.stubGlobal('fetch', fetch)
    await render(login())
    await click('Continue with Google')
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    await click('Cancel')
    expect(firstSignal.aborted).toBe(true)
    await click('Continue with Google')
    await act(async () => firstStatus.resolve(Response.json({ status: 'ready', email: 'first@example.test' })))
    expect(document.body.textContent).toContain('https://example.test/consent/2')
    expect(getTempAccountForm()).toEqual({})
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    expect(getTempAccountForm().email).toBe('second@example.test')
    expect(document.body.textContent).toContain('Theme step')
})

test('leaving login cancels account discovery and the outstanding Google poll timer', async () => {
    vi.useFakeTimers()
    const accounts = deferred()
    const fetch = vi.fn(async (url) => {
        const path = new URL(url).pathname
        if (path.endsWith('/accounts')) return accounts.promise
        return Response.json({ flow_id: 1, auth_url: 'https://example.test/consent' })
    })
    vi.stubGlobal('fetch', fetch)
    await render(login())
    await click('Continue with Google')
    await render(<div>Left login</div>)
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    expect(fetch.mock.calls.some(([url]) => url.includes('/status/'))).toBe(false)
    await act(async () => accounts.resolve(Response.json({ accounts: [] })))
})

test('manual setup focuses the revealed password and does not complete after leaving login', async () => {
    const setup = deferred()
    const fetch = vi.fn(async (url) => new URL(url).pathname.endsWith('/setup')
        ? setup.promise : Response.json({ accounts: [] }))
    vi.stubGlobal('fetch', fetch)
    await render(login({
        email: 'me@example.test', displayName: 'Test user', imapServer: 'imap.example.test', imapPort: '993',
        smtpServer: 'smtp.example.test', smtpPort: '587',
    }))
    await click('Continue')
    const password = document.querySelector('input[type=password]')
    expect(document.activeElement).toBe(password)
    await act(async () => changeValue(password, 'test-password'))
    await click('Save Settings and Test')
    const request = fetch.mock.calls.find(([url]) => url.endsWith('/setup'))
    expect(request).toBeDefined()
    await render(<div>Left login</div>)
    expect(request[1].signal.aborted).toBe(true)
    await act(async () => setup.resolve(Response.json({ status: 'success' })))
    expect(getTempAccountForm()).toEqual({})
})

test('launch-at-login toggle waits for the native write and displays failures', async () => {
    const firstWrite = deferred()
    const write = vi.fn()
        .mockReturnValueOnce(firstWrite.promise)
        .mockRejectedValueOnce(new Error('Native write failed'))
    const invoke = vi.fn((command, payload) => {
        if (command === 'get_launch_at_login') return Promise.resolve(false)
        if (command === 'set_launch_at_login') return write(payload)
        return Promise.resolve(null)
    })
    // What the Tauri shell injects: @tauri-apps/api/core reads `isTauri` and
    // routes `invoke` through `__TAURI_INTERNALS__` (not the optional `__TAURI__`).
    // The trailing IPC options argument is dropped so the assertions read naturally.
    window.__TAURI_INTERNALS__ = { invoke: (command, payload) => invoke(command, payload) }
    globalThis.isTauri = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
        await render(<MemoryRouter><SettingsPage onClose={() => {}} /></MemoryRouter>)
        await click('General')
        const behavior = [...document.querySelectorAll('.sp-tree__child')]
            .find((node) => node.textContent.trim() === 'Behavior & Startup')
        await act(async () => behavior.click())
        const toggle = [...document.querySelectorAll('[role=switch]')]
            .find((node) => node.closest('.sp-toggle-row').textContent.includes('Launch at login'))
        expect(toggle, document.querySelector('.sp-content').textContent).toBeDefined()
        expect(toggle.getAttribute('aria-checked')).toBe('false')
        await act(async () => toggle.click())
        expect(invoke).toHaveBeenLastCalledWith('set_launch_at_login', { enabled: true })
        expect(toggle.disabled).toBe(true)
        await act(async () => firstWrite.resolve())
        expect(toggle.getAttribute('aria-checked')).toBe('true')
        await act(async () => toggle.click())
        expect(toggle.getAttribute('aria-checked')).toBe('true')
        expect(document.body.textContent).toContain('Could not change launch at login setting.')
    } finally {
        delete window.__TAURI_INTERNALS__
        delete globalThis.isTauri
    }
})

test('login rejects a successful HTTP handshake that has no Google flow', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
    await render(login())
    await click('Continue with Google')
    expect(document.body.textContent).toContain('Google sign-in is not available. Please try again.')
    expect(button('Continue with Google').disabled).toBe(false)
})

test('failed Google consent link copy keeps the dialog open and reports the error', async () => {
    const prior = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockRejectedValue(new Error('Clipboard unavailable')) },
    })
    vi.stubGlobal('fetch', vi.fn(async (url) => url.endsWith('/accounts')
        ? Response.json({ accounts: [] })
        : Response.json({ flow_id: 1, auth_url: 'https://example.test/consent' })))
    try {
        await render(login())
        await click('Continue with Google')
        await click('Copy')
        expect(document.querySelector('.oauth-link-dialog [role=alert]').textContent)
            .toBe('Google sign-in failed. Please try again.')
        expect(button('Copy')).toBeDefined()
    } finally {
        if (prior) Object.defineProperty(navigator, 'clipboard', prior)
        else delete navigator.clipboard
    }
})

test('notification settings save the grouping window and the VIP quiet-hours exception', async () => {
    const option = (label) => [...document.querySelectorAll('.sp-section label')]
        .find((node) => node.textContent.trim() === label)?.querySelector('input')
    await render(<MemoryRouter><SettingsPage onClose={() => {}} /></MemoryRouter>)
    await click('Email')
    const panel = [...document.querySelectorAll('.sp-tree__child')]
        .find((node) => node.textContent.trim() === 'Notifications')
    await act(async () => panel.click())

    const select = document.getElementById('sp-digest-window')
    expect(select.value).toBe('60')
    expect([...select.options].map((node) => node.value)).toEqual(['0', '60', '300', '900'])
    await act(async () => {
        select.value = '300'
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })

    const allowVip = 'Allow VIP senders during quiet hours'
    expect(option(allowVip).disabled).toBe(true)
    await act(async () => option('Silence notifications during quiet hours').click())
    expect(document.querySelector('input[placeholder="name@example.com"]')).toBeNull()
    await act(async () => option(allowVip).click())
    // The VIP list must be reachable even when every sender notifies.
    expect(document.querySelector('input[placeholder="name@example.com"]')).not.toBeNull()

    await click('Save')
    const key = Object.keys(localStorage).find((name) => name.startsWith('notification_settings_'))
    expect(JSON.parse(localStorage.getItem(key))).toMatchObject({
        digestSeconds: 300, dndEnabled: true, vipBypassQuietHours: true, senderMode: 'all',
    })
})
