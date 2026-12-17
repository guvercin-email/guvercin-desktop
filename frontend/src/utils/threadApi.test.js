import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
    fetchThreadByMessage,
    folderBadges,
    folderKind,
    initialExpandedKeys,
    normalizeThread,
    threadByMessagePath,
    threadMessageKey,
} from './threadApi.js'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: ThreadConversationView } = await import('../components/ThreadConversationView.jsx')

const RAW_THREAD = {
    anchor: { mailbox: 'INBOX', uid: '10' },
    subject: 'Quote request',
    truncated: false,
    folders: ['INBOX', 'Sent'],
    messages: [
        {
            mailbox: 'INBOX', uid: '11', uid_validity: 7, message_id: '<q2@c>', subject: 'Re: Re: Quote request',
            from: { name: 'Ali', address: 'ali@client.org' }, to: 'me@example.com', date: '', date_ms: 3000,
            snippet: 'Thanks!', is_sent: false, is_unread: true, has_attachments: true, is_anchor: false,
            folders: ['INBOX'], matched_by: 'references',
        },
        {
            mailbox: 'INBOX', uid: '10', uid_validity: 7, message_id: '<q1@c>', subject: 'Quote request',
            from: { name: 'Ali', address: 'ali@client.org' }, to: 'me@example.com', date: '', date_ms: 1000,
            snippet: 'Can you send a quote?', is_sent: false, is_unread: false, has_attachments: false,
            is_anchor: true, folders: ['INBOX'], matched_by: 'anchor',
        },
        {
            mailbox: 'Sent', uid: '3', uid_validity: 7, message_id: '<r1@e>', subject: 'Re: Quote request',
            from: { name: '', address: 'me@example.com' }, to: 'ali@client.org', date: '', date_ms: 2000,
            snippet: 'Here it is.', is_sent: true, is_unread: false, has_attachments: false, is_anchor: false,
            folders: ['Sent'], matched_by: 'references',
        },
    ],
}

test('builds the by-message URL and normalizes the response', async (t) => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { pathname, search } = new URL(url)
        calls.push([pathname + search, options.cache])
        return new Response(JSON.stringify(RAW_THREAD))
    })

    const thread = await fetchThreadByMessage(5, { mailbox: 'Projects/Ünal & Co', uid: 42 })
    assert.deepEqual(calls, [[
        '/api/offline/5/threads/by-message?mailbox=Projects%2F%C3%9Cnal+%26+Co&uid=42',
        'no-store',
    ]])
    assert.equal(
        threadByMessagePath(1, { mailbox: 'INBOX', uid: '7' }),
        '/api/offline/1/threads/by-message?mailbox=INBOX&uid=7',
    )
    assert.deepEqual(thread.messages.map((m) => m.uid), ['10', '3', '11'])
    assert.equal(thread.messages[1].isSent, true)
    assert.equal(thread.messages[1].uidValidity, 7)
    assert.equal(thread.messages[2].hasAttachments, true)
    assert.equal(thread.subject, 'Quote request')
})

test('surfaces backend errors and rejects incomplete requests', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
        new Response(JSON.stringify({ message: 'Message not found' }), { status: 400 }))
    await assert.rejects(fetchThreadByMessage(1, { mailbox: 'INBOX', uid: '1' }), /Message not found/)
    await assert.rejects(fetchThreadByMessage(1, { mailbox: '', uid: '1' }), /mailbox and uid/)
    await assert.rejects(fetchThreadByMessage(null, { mailbox: 'INBOX', uid: '1' }), /account/)
})

test('classifies folders for badges by role then name', () => {
    assert.equal(folderKind('INBOX'), 'inbox')
    assert.equal(folderKind('[Gmail]/Sent Mail'), 'sent')
    assert.equal(folderKind('Gönderilmiş Öğeler'), 'sent')
    assert.equal(folderKind('INBOX.Archive'), 'archive')
    assert.equal(folderKind('Çöp Kutusu'), 'trash')
    assert.equal(folderKind('Posteingang/Gesendet', { 'Posteingang/Gesendet': 'sent' }), 'sent')
    assert.equal(folderKind('Projects/Acme'), 'folder')

    assert.deepEqual(
        folderBadges({ mailbox: 'Archive', folders: ['Archive', 'Labels/Work'], isSent: true }),
        [
            { kind: 'sent', label: 'Sent', mailbox: '' },
            { kind: 'archive', label: 'Archive', mailbox: 'Archive' },
            { kind: 'folder', label: 'Work', mailbox: 'Labels/Work' },
        ],
    )
    assert.deepEqual(
        folderBadges({ mailbox: 'Sent', folders: ['Sent'], isSent: true }).map((b) => b.kind),
        ['sent'],
    )
})

test('expands the anchor, unread and newest messages by default', () => {
    const { messages } = normalizeThread({
        messages: [
            { mailbox: 'INBOX', uid: '1', date_ms: 1, is_anchor: true },
            { mailbox: 'Sent', uid: '2', date_ms: 2 },
            { mailbox: 'INBOX', uid: '3', date_ms: 3, is_unread: true },
            { mailbox: 'INBOX', uid: '4', date_ms: 4 },
        ],
    })
    assert.deepEqual(
        [...initialExpandedKeys(messages)],
        ['INBOX\u00001', 'INBOX\u00003', 'INBOX\u00004'],
    )
    assert.equal(threadMessageKey({ mailbox: 'Sent', uid: '2' }), 'Sent\u00002')
})

async function mount(t, props) {
    const { window } = new JSDOM('<div id="root"></div>')
    const oldGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    }
    Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
    const root = createRoot(window.document.querySelector('#root'))
    t.after(() => {
        act(() => root.unmount())
        window.close()
        Object.assign(globalThis, oldGlobals)
    })
    await act(async () => {
        root.render(createElement(ThreadConversationView, props))
        await Promise.resolve()
        await Promise.resolve()
    })
    return window.document.querySelector('#root')
}

const buttonNamed = (root, label) => [...root.querySelectorAll('button')].find((b) => b.textContent === label)

test('ThreadConversationView loads, badges, toggles and calls back', async (t) => {
    const requests = []
    const opened = []
    const replied = []
    const api = {
        fetchThreadByMessage: async (accountId, ref) => {
            requests.push([accountId, ref])
            return RAW_THREAD
        },
    }
    const root = await mount(t, {
        accountId: 9,
        mailbox: 'INBOX',
        uid: '10',
        api,
        formatDate: (m) => `t${m.dateMs}`,
        onOpenMessage: (m) => opened.push([m.mailbox, m.uid]),
        onReply: (m) => replied.push([m.mailbox, m.uid]),
    })

    assert.deepEqual(requests, [[9, { mailbox: 'INBOX', uid: '10' }]])
    assert.equal(root.querySelector('h2').textContent, 'Quote request')

    const items = [...root.querySelectorAll('.thread-view__message')]
    assert.equal(items.length, 3)
    assert.deepEqual(
        items.map((item) => [...item.querySelectorAll('.thread-view__badge')].map((b) => b.textContent)),
        [['Inbox'], ['Sent'], ['Inbox']],
    )
    assert.ok(items[1].classList.contains('is-sent'))
    assert.equal(items[0].getAttribute('aria-current'), 'true')

    const toggles = [...root.querySelectorAll('.thread-view__toggle')]
    // Anchor and the unread newest message start open; the Sent reply is collapsed.
    assert.deepEqual(toggles.map((b) => b.getAttribute('aria-expanded')), ['true', 'false', 'true'])
    const panel = root.ownerDocument.getElementById(toggles[1].getAttribute('aria-controls'))
    assert.equal(panel.hidden, true)

    await act(async () => toggles[1].click())
    assert.equal(toggles[1].getAttribute('aria-expanded'), 'true')
    assert.equal(panel.hidden, false)

    await act(async () => buttonNamed(root, 'Collapse all').click())
    assert.deepEqual(toggles.map((b) => b.getAttribute('aria-expanded')), ['false', 'false', 'false'])
    await act(async () => buttonNamed(root, 'Expand all').click())
    assert.deepEqual(toggles.map((b) => b.getAttribute('aria-expanded')), ['true', 'true', 'true'])

    const sentPanel = items[1].querySelector('.thread-view__panel')
    await act(async () => buttonNamed(sentPanel, 'Open').click())
    await act(async () => buttonNamed(sentPanel, 'Reply').click())
    assert.deepEqual(opened, [['Sent', '3']])
    assert.deepEqual(replied, [['Sent', '3']])
})

test('ThreadConversationView reports load failures accessibly', async (t) => {
    t.mock.method(console, 'warn', () => {})
    const api = { fetchThreadByMessage: async () => { throw new Error('boom') } }
    const root = await mount(t, { accountId: 1, mailbox: 'INBOX', uid: '1', api })
    assert.ok(root.querySelector('[role="alert"]'))
})

