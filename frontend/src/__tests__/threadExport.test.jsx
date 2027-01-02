// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import ThreadConversationView from '../components/ThreadConversationView.jsx'
import { saveBlobWithPicker } from '../utils/mailExport.js'
import { button, click, deferred, render } from './render.jsx'

vi.mock('react-i18next', () => ({
    useTranslation: () => ({ t: key => key, i18n: { language: 'en' } }),
}))
vi.mock('../utils/mailExport.js', () => ({ saveBlobWithPicker: vi.fn() }))

beforeEach(() => saveBlobWithPicker.mockReset().mockResolvedValue('saved'))

function message(id, extra = {}) {
    return {
        mailbox: 'INBOX', uid: String(id), uid_validity: 8, message_id: `<${id}@test>`, date_ms: id * 1000,
        is_anchor: id === 1, subject: '../Plan?:', from: { name: 'Alex' }, to: 'public@example.org',
        matched_by: id === 1 ? 'anchor' : 'references', private_note: 'secret-note', ...extra,
    }
}

function installCache(messages, read, generation = 8) {
    const fetch = vi.fn(async (path, options) => {
        const { pathname, searchParams } = new URL(path)
        if (pathname.endsWith('/messages')) {
            const id = searchParams.get('cursor_uid').slice(0, -1)
            const item = messages.find(item => item.uid === id)
            return Response.json({ rows: [{
                id, date_ms: item.date_ms, uid_validity: generation,
                message_id: item.message_id, references: item.references || '<1@test>',
            }] })
        }
        return read(pathname.split('/').at(-1), options.signal)
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
}

test.each(['md', 'html'])('exports only verified local messages in order as %s', async format => {
    const messages = [message(4, { references: '<3@test>' }), message(3, { matched_by: 'subject' }),
        message(2, { mailbox: 'Sent' }), message(1)]
    const read = vi.fn(async id => Response.json({
        id, bcc: 'secret-bcc', notes: 'secret-note', plain_body: 'body' + id, raw_rfc822: 'secret-raw',
    }))
    const fetch = installCache(messages, read)
    const onOpenMessage = vi.fn()
    await render(<ThreadConversationView thread={{ messages }} accountId={7} onOpenMessage={onOpenMessage} />)
    expect(fetch).not.toHaveBeenCalled()
    await click('Export thread')
    expect(read.mock.calls.map(([id]) => id)).toEqual(['1', '2'])
    expect(saveBlobWithPicker).not.toHaveBeenCalled()
    if (format === 'html') await act(async () => document.querySelectorAll('input[type=radio]')[1].click())
    await click('Save')
    const [blob, options] = saveBlobWithPicker.mock.calls[0]
    const text = await blob.text()
    expect(text).toMatch(/body1[\s\S]+body2/)
    expect(text).not.toMatch(/bcc|secret|body3|body4|partial export/i)
    expect(options.suggestedName).toBe('thread-Plan__.' + format)
    expect(blob.type).toContain(format === 'md' ? 'text/markdown' : 'text/html')
    expect(onOpenMessage).not.toHaveBeenCalled()
    for (const [path, options] of fetch.mock.calls) {
        expect(options.method ?? 'GET').toBe('GET')
        expect(new URL(path).pathname).toMatch(/^\/api\/(v2\/)?offline\/7\//)
        if (path.includes('local-content')) expect(path).toContain('uid_validity=8')
    }
    expect(button('Export thread').getAttribute('aria-expanded')).toBe('false')
})

test('reads at most three bodies concurrently and requires consent for a partial file, even after changing format', async () => {
    const messages = Array.from({ length: 8 }, (_, i) => message(i + 1))
    const wait = deferred()
    const read = vi.fn(async id => {
        await wait.promise
        if (id === '4') return new Response(null, { status: 404 })
        return Response.json({ id, plain_body: id === '8' ? ' ' : 'body' + id })
    })
    installCache(messages, read)
    await render(<ThreadConversationView accountId={7} thread={{ messages }} />)
    await click('Export thread')
    expect(read).toHaveBeenCalledTimes(3)
    await act(async () => wait.resolve())
    expect(read).toHaveBeenCalledTimes(8)
    expect(button('Save').disabled).toBe(true)
    const consent = document.querySelector('input[type=checkbox]')
    await act(async () => consent.click())
    expect(button('Save').disabled).toBe(false)
    await act(async () => document.querySelectorAll('input[type=radio]')[1].click())
    expect(button('Save').disabled).toBe(true)
    await act(async () => consent.click())
    saveBlobWithPicker.mockResolvedValueOnce('cancelled')
    await click('Save')
    expect(button('Save').disabled).toBe(false)
    const html = await saveBlobWithPicker.mock.calls[0][0].text()
    expect(html).toContain('Partial export')
    expect(html.match(/Body unavailable/g)).toHaveLength(2)
})

test('stops before reading bodies when the cached generation differs', async () => {
    const messages = [message(1)]
    const read = vi.fn()
    installCache(messages, read, 9)
    await render(<ThreadConversationView accountId={7} thread={{ messages }} />)
    await click('Export thread')
    expect(document.querySelector('[role=alert]')).toBeTruthy()
    expect(read).not.toHaveBeenCalled()
    expect(saveBlobWithPicker).not.toHaveBeenCalled()
})

test('switching accounts cancels pending work and prevents stale exports', async () => {
    const thread = { messages: [1, 2, 3, 4].map(id => message(id)) }
    const pending = deferred()
    const read = vi.fn(async id => { await pending.promise; return Response.json({ id, plain_body: 'old' }) })
    installCache(thread.messages, read)
    await render(<ThreadConversationView accountId={7} thread={thread} />)
    await click('Export thread')
    await render(<ThreadConversationView accountId={8} thread={thread} />)
    expect(read.mock.calls[0][1].aborted).toBe(true)
    await act(async () => pending.resolve())
    expect(read).toHaveBeenCalledTimes(3)
    expect(document.querySelector('.thread-view__export')).toBeNull()
})

test('checks a supplied anchor generation before looking up any headers', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await render(<ThreadConversationView accountId={7} thread={{ messages: [message(1)] }} uidValidity={9} />)
    await click('Export thread')
    expect(document.querySelector('[role=alert]')).toBeTruthy()
    expect(fetch).not.toHaveBeenCalled()
})

test('exports the real three-folder demo conversation using only the mock API', async () => {
    vi.useFakeTimers()
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const { installMockApi } = await import('../demo/server.js')
    const { store } = await import('../demo/store.js')
    installMockApi()
    const { preview } = store.mails.find(item => item.mailbox === 'INBOX' && item.preview.subject === 'Re: that IMAP idle bug')
    await render(<ThreadConversationView accountId={store.accountId} mailbox="INBOX" uid={preview.id} />)
    await act(async () => vi.runAllTimersAsync())
    await click('Export thread')
    await act(async () => vi.runAllTimersAsync())
    await click('Save')
    const markdown = await saveBlobWithPicker.mock.calls[0][0].text()
    expect(markdown.match(/^## /gm)).toHaveLength(3)
    expect(markdown).not.toMatch(/Partial export|Bcc:/i)
    expect(network).not.toHaveBeenCalled()
})
