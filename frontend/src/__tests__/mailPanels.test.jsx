// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import PgpKeyManager from '../components/PgpKeyManager.jsx'
import ThreadConversationView from '../components/ThreadConversationView.jsx'
import WaitingForPanel from '../components/WaitingForPanel.jsx'
import { fetchThreadByMessage } from '../utils/threadApi.js'
import { click, changeValue, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => {
    const t = (key) => key
    return { useTranslation: () => ({ t, i18n: { language: 'en' } }) }
})

vi.mock('../utils/notify.js', () => ({ notify: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))

const waitingItem = (subject) => ({ id: 1, subject, status: 'waiting', sent_at: '2026-12-17T00:00:00Z' })

test('waiting list ignores a superseded refresh and results from a previous account', async () => {
    const first = deferred()
    const second = deferred()
    const listWaiting = vi.fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValueOnce([waitingItem('Account B')])
    const api = { listWaiting }
    await render(<WaitingForPanel accountId={1} api={api} />)
    await render(<WaitingForPanel accountId={1} api={api} refreshKey={1} />)
    expect(listWaiting.mock.calls[0][2].signal.aborted).toBe(true)
    await act(async () => second.resolve([waitingItem('Latest account A')]))
    await act(async () => first.resolve([waitingItem('Stale account A')]))
    expect(document.body.textContent).toContain('Latest account A')
    expect(document.body.textContent).not.toContain('Stale account A')

    const old = deferred()
    listWaiting.mockReset().mockReturnValueOnce(old.promise).mockResolvedValueOnce([waitingItem('Account B')])
    await render(<WaitingForPanel accountId={1} api={api} refreshKey={2} />)
    await render(<WaitingForPanel accountId={2} api={api} />)
    await act(async () => old.resolve([waitingItem('Late account A')]))
    expect(document.body.textContent).toContain('Account B')
    expect(document.body.textContent).not.toContain('Late account A')
})

test('a refresh started before a waiting action cannot bring the resolved row back', async () => {
    const refresh = deferred()
    const action = deferred()
    const api = {
        listWaiting: vi.fn().mockResolvedValueOnce([waitingItem('Waiting message')]).mockReturnValueOnce(refresh.promise),
        resolveWaiting: vi.fn(() => action.promise),
    }
    const onChanged = vi.fn()
    await render(<WaitingForPanel accountId={1} api={api} onChanged={onChanged} />)
    await click('Refresh')
    await click('Mark Resolved')
    await act(async () => action.resolve({ id: 1, status: 'resolved' }))
    await act(async () => refresh.resolve([waitingItem('Waiting message')]))
    expect(document.body.textContent).not.toContain('Waiting message')
    expect(onChanged).toHaveBeenCalledTimes(1)
})

test('a waiting action from an unmounted account does not notify the new view', async () => {
    const action = deferred()
    const api = {
        listWaiting: vi.fn().mockResolvedValue([waitingItem('Waiting message')]),
        resolveWaiting: vi.fn(() => action.promise),
    }
    const onChanged = vi.fn()
    await render(<WaitingForPanel accountId={1} api={api} onChanged={onChanged} />)
    await click('Mark Resolved')
    await render(<WaitingForPanel accountId={2} api={api} onChanged={onChanged} />)
    await act(async () => action.resolve({ id: 1, status: 'resolved' }))
    expect(onChanged).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Waiting message')
})

test('conversation fetch preserves normalized flags, date and UID validity through to Open', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
        anchor: { uid: '42', mailbox: 'INBOX' },
        messages: [{
            mailbox: 'INBOX', uid: '42', uid_validity: 873, message_id: 'm@example.test',
            date_ms: Date.UTC(2026, 11, 17), is_anchor: true, has_attachments: true, is_unread: true,
        }],
    })))
    const onOpenMessage = vi.fn()
    await render(<ThreadConversationView accountId={7} mailbox="INBOX" uid="42"
        api={{ fetchThreadByMessage }} onOpenMessage={onOpenMessage} />)
    expect(document.querySelector('time').dateTime).toBe('2026-12-17T00:00:00.000Z')
    expect(document.querySelector('[aria-current="true"]')).not.toBeNull()
    await click('Open')
    expect(onOpenMessage).toHaveBeenCalledWith(expect.objectContaining({
        uidValidity: 873, messageId: 'm@example.test', hasAttachments: true, isUnread: true,
    }))
})

test('conversation expansion is scoped to account and anchor, and legacy dates remain readable', async () => {
    const data = {
        anchor: { uid: '42', mailbox: 'INBOX' },
        messages: [{ mailbox: 'INBOX', uid: '42', date_ms: 1e28, date: 'Legacy date', is_anchor: true }],
    }
    await render(<ThreadConversationView accountId={1} thread={data} />)
    expect(document.querySelector('time').textContent).toBe('Legacy date')
    await click('Collapse all')
    expect(document.querySelector('[role=region]').hidden).toBe(true)
    await render(<ThreadConversationView accountId={2} thread={data} />)
    expect(document.querySelector('[role=region]').hidden).toBe(false)
})

test('OpenPGP import refresh wins over an older outstanding key list', async () => {
    const old = deferred()
    let lists = 0
    const key = { fingerprint: 'AB', key_id: 'AB', display_name: 'Imported correspondent' }
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        const path = new URL(url).pathname
        if (path.endsWith('/status')) return Response.json({ gpg_available: true })
        if (options?.method === 'POST') return Response.json({ imported: 1, keys: [key] })
        return ++lists === 1 ? old.promise : Response.json({ keys: [key] })
    }))
    await render(<PgpKeyManager accountId={1} />)
    await act(async () => changeValue(document.querySelector('textarea'), '-----BEGIN PGP PUBLIC KEY BLOCK-----\nAB\n-----END PGP PUBLIC KEY BLOCK-----'))
    // The key-discovery form now comes first; submit the paste form that owns the textarea.
    const pasteForm = document.querySelector('textarea').closest('form')
    await act(async () => pasteForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(document.body.textContent).toContain('Imported correspondent')
    await act(async () => old.resolve(Response.json({ keys: [] })))
    expect(document.body.textContent).toContain('Imported correspondent')
})
