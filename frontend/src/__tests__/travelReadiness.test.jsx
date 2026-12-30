// @vitest-environment jsdom
import { act } from 'react'
import { expect, test, vi } from 'vitest'
import TravelReadinessCard from '../components/TravelReadinessCard.jsx'
import { naiveMsLocal } from '../utils/calendarApi.js'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: key => key, i18n: { language: 'en' } }),
}))

const DAY = 86400000
const now = new Date(2026, 11, 30, 14, 15, 0).getTime()
const row = (id, age = 0) => ({ id: String(id), uid_validity: 12, date_ms: now - age, preview_snippet: 'Cached snippet' })
const counts = () => Array.from(document.querySelectorAll('dd'), node => node.textContent)
const status = () => document.querySelector('[role=status]').textContent

function cache({ folders = { mailboxes: ['INBOX'] }, page = () => ({}), events = [], content } = {}) {
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const fetch = vi.fn(async path => {
        const url = new URL(path)
        const { pathname, searchParams } = url
        if (pathname.endsWith('/events')) return events instanceof Response ? events : Response.json(events)
        if (pathname.endsWith('/local-mailboxes')) return Response.json(folders)
        if (pathname.endsWith('/messages')) return Response.json(await page(searchParams, pathname))
        if (pathname.includes('/local-content/')) {
            const id = pathname.split('/').at(-1)
            return content ? content(id, searchParams) : Response.json({ id, plain_body: 'body' })
        }
        throw new Error('Unexpected request')
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
}

test('counts local bodies across pages and folders, with exact date boundaries and only read-only account requests', async () => {
    const from = naiveMsLocal(new Date(now))
    const to = from + 14 * DAY
    const fetch = cache({
        folders: { mailboxes: ['INBOX', 'inbox', 'Drafts', 'Archive', 'Virtual', 'Starred'], noselect: ['Virtual'] },
        page: params => {
            const folder = params.get('mailbox')
            if (folder === 'Starred') return { rows: [{ ...row(1), mailbox: 'INBOX' }] }
            if (folder === 'Archive') return { rows: [row(5, DAY), row('local-import-3')] }
            if (!params.has('cursor_uid')) return {
                rows: [row(9, -1), row(1), row(2, DAY)],
                has_more: true, next_cursor: { cursor_ts: now - DAY, cursor_uid: '2' },
            }
            return {
                rows: [row(3, 30 * DAY), row(4, 30 * DAY + 1), { ...row(6), date_ms: 0 }],
                has_more: true, next_cursor: { cursor_ts: 0, cursor_uid: '6' },
            }
        },
        events: [{ startMs: from - 1 }, { startMs: from }, { startMs: to - 1 }, { startMs: to },
            { startMs: from + DAY, card: { status: 'cancelled' } }],
        content: id => {
            if (id === '3') return new Response(null, { status: 404 })
            if (id === '2') return Response.json({ id, plain_body: '   ' })
            return Response.json({ id, html_body: '<p>available</p>' })
        },
    })
    await render(<TravelReadinessCard accountId={42} />)
    expect(status()).toBe('Some messages still need bodies')
    expect(counts()).toEqual(['4', '2', '2', '2'])
    const calls = fetch.mock.calls
    expect(calls.filter(([path]) => path.includes('/messages'))).toHaveLength(4)
    expect(calls.filter(([path]) => path.includes('/local-content/'))).toHaveLength(4)
    for (const [path, options = {}] of calls) {
        const url = new URL(path)
        expect(options.method ?? 'GET').toBe('GET')
        expect(url.pathname).toMatch(/^\/api\/(v2\/offline\/42\/messages|offline\/42\/(local-mailboxes|local-content\/[1235])|calendar\/42\/events)$/)
        expect(url.searchParams.get('mailbox') ?? '').not.toMatch(/Virtual|Drafts/)
        if (path.includes('/local-content/')) expect(url.searchParams.get('uid_validity')).toBe('12')
        if (path.includes('/events')) expect(url.search).toBe(`?from=${from}&to=${to}`)
    }
})

test('no account triggers no requests, an empty cache does not imply readiness, refresh recalculates counts', async () => {
    const rows = []
    const fetch = cache({ page: () => ({ rows }) })
    await render(<TravelReadinessCard />)
    expect(fetch).not.toHaveBeenCalled()
    await render(<TravelReadinessCard accountId={1} />)
    expect(counts()).toEqual(['0', '0', '0', '0'])
    expect(status()).toBe('No recent messages cached')
    rows.push(row(1))
    await click('Refresh')
    expect(status()).toBe('Ready for offline travel')
    expect(counts()).toEqual(['1', '1', '0', '0'])
    expect(document.body.textContent).toContain('Attachments and sync status are not verified')
})

test('calendar failure preserves mail counts without claiming readiness or showing a false zero', async () => {
    cache({ events: new Response(null, { status: 503 }), page: () => ({ rows: [row(1)] }) })
    await render(<TravelReadinessCard accountId={2} />)
    expect(counts()).toEqual(['1', '1', '0', 'Unknown'])
    expect(status()).toBe('Could not check all local data.')
    expect(button('Try again').disabled).toBe(false)
})

test('local read failures are not headers-only and can be retried', async () => {
    const content = vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 }))
        .mockResolvedValueOnce(Response.json({ id: '1', plain_body: 'cached' }))
    cache({ page: () => ({ rows: [row(1)] }), content })
    await render(<TravelReadinessCard accountId={2} />)
    expect(counts()).toEqual(['Unknown', 'Unknown', 'Unknown', '0'])
    expect(status()).toBe('Could not check all local data.')
    await click('Try again')
    expect(status()).toBe('Ready for offline travel')
})

test('a new account stops the previous scan after the current batch and ignores late counts', async () => {
    const pending = deferred()
    const fetch = cache({
        page: (_, path) => ({ rows: path.includes('/7/') ? [1, 2, 3, 4].map(id => row(id)) : [] }),
        content: async id => { await pending.promise; return Response.json({ id, plain_body: 'old' }) },
    })
    const bodies = () => fetch.mock.calls.filter(([path]) => path.includes('local-content'))
    await render(<TravelReadinessCard accountId={7} />)
    expect(bodies()).toHaveLength(3)
    expect(button('Refresh').disabled).toBe(true)
    await render(<TravelReadinessCard accountId={9} />)
    expect(bodies().every(([, options]) => options.signal.aborted)).toBe(true)
    await act(async () => pending.resolve())
    expect(bodies()).toHaveLength(3)
    expect(counts()).toEqual(['0', '0', '0', '0'])
})

test('runs against demo routes without counting the Starred view twice or leaving the mock API', async () => {
    vi.useFakeTimers()
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const { installMockApi } = await import('../demo/server.js')
    const { store } = await import('../demo/store.js')
    installMockApi()
    const fetch = vi.fn(window.fetch)
    vi.stubGlobal('fetch', fetch)
    await render(<TravelReadinessCard accountId={store.accountId} />)
    await act(async () => vi.runAllTimersAsync())
    const expected = store.mails.filter(({ mailbox, preview }) => mailbox !== 'Drafts'
        && Date.parse(preview.date) >= Date.now() - 30 * DAY && Date.parse(preview.date) <= Date.now())
    expect(Number(counts()[0])).toBe(expected.length)
    expect(Number(counts()[1])).toBe(expected.length)
    expect(Number(counts()[3])).toBeGreaterThan(0)
    expect(network).not.toHaveBeenCalled()
    expect(fetch.mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true)
})
