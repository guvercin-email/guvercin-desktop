import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: FollowUpBanner, buildThreeDayReminderPayload, followUpMatchesMail } = await import('./FollowUpBanner.jsx')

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
        root.render(createElement(FollowUpBanner, props))
        await Promise.resolve()
    })
    return window.document.querySelector('#root')
}

test('FollowUpBanner renders pending reminders and handles Mark Done and Dismiss', async (t) => {
    const calls = []
    const api = {
        listFollowUps: async () => [
            { id: 'f1', subject: 'Contract review', recipient: 'alice@example.com', status: 'pending', due_at_ms: Date.now() - 1000 },
            { id: 'f2', subject: 'Already done', recipient: 'bob@example.com', status: 'completed', due_at_ms: Date.now() - 1000 },
            { id: 'f3', subject: 'Invoice follow-up', recipient: 'carol@example.com', status: 'pending', due_at_ms: Date.now() + 60000 },
        ],
        setFollowUpStatus: async (accountId, id, status) => { calls.push(['status', accountId, id, status]) },
        deleteFollowUp: async (accountId, id) => { calls.push(['delete', accountId, id]) },
        saveFollowUp: async () => {},
        muteThread: async () => {},
    }

    const root = await mount(t, { accountId: 'acc-1', api })
    assert.match(root.textContent, /Contract review/)
    assert.match(root.textContent, /Invoice follow-up/)
    assert.doesNotMatch(root.textContent, /Already done/)

    const markDoneBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Mark Done')

    await act(async () => {
        markDoneBtn.click()
        await Promise.resolve()
    })
    assert.deepEqual(calls[0], ['status', 'acc-1', 'f1', 'completed'])

    const dismissBtn = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Dismiss')
    await act(async () => {
        dismissBtn.click()
        await Promise.resolve()
    })
    assert.deepEqual(calls[1], ['delete', 'acc-1', 'f3'])
})

test('FollowUpBanner quick actions create a 3-day reminder and mute the thread', async (t) => {
    const calls = []
    const api = {
        listFollowUps: async () => [],
        setFollowUpStatus: async () => {},
        deleteFollowUp: async () => {},
        saveFollowUp: async (accountId, payload) => { calls.push(['save', accountId, payload]) },
        muteThread: async (accountId, threadKey) => { calls.push(['mute', accountId, threadKey]) },
    }

    const activeMail = { message_id: '<msg-1@example.com>', subject: 'Proposal', address: 'client@example.com' }
    const root = await mount(t, {
        accountId: 'acc-1',
        activeMail,
        threadKey: '<thread-1@example.com>',
        api,
    })

    const buttons = [...root.querySelectorAll('button')]
    const remindBtn = buttons.find((b) => b.textContent === 'Remind me in 3 days')
    const muteBtn = buttons.find((b) => b.textContent === 'Mute Thread')

    await act(async () => {
        remindBtn.click()
        await Promise.resolve()
    })
    assert.equal(calls[0][0], 'save')
    assert.equal(calls[0][1], 'acc-1')
    assert.equal(calls[0][2].messageId, '<msg-1@example.com>')
    assert.equal(calls[0][2].subject, 'Proposal')

    await act(async () => {
        muteBtn.click()
        await Promise.resolve()
    })
    assert.deepEqual(calls[1], ['mute', 'acc-1', '<thread-1@example.com>'])

    const payload = buildThreeDayReminderPayload(activeMail, 1_000_000)
    assert.equal(payload.dueAtMs, 1_000_000 + 3 * 24 * 60 * 60 * 1000)
})

test('FollowUpBanner only shows the reminders of the open message', async (t) => {
    const due = Date.now() - 1000
    const api = {
        listFollowUps: async () => [
            { id: 'f1', message_id: '<contract@example.com>', subject: 'Contract review', status: 'pending', due_at_ms: due },
            { id: 'f2', message_id: '<invoice@example.com>', subject: 'Invoice', status: 'pending', due_at_ms: due },
        ],
    }
    const activeMail = { id: '7', message_id: '<contract@example.com>', subject: 'Contract review' }
    const root = await mount(t, { accountId: 'acc-1', activeMail, showQuickActions: false, api })
    assert.match(root.textContent, /Contract review/)
    assert.doesNotMatch(root.textContent, /Invoice/)
})

test('FollowUpBanner renders nothing when no reminder belongs to the open message', async (t) => {
    const api = {
        listFollowUps: async () => [{ id: 'f1', message_id: '<other@example.com>', subject: 'Other', status: 'pending', due_at_ms: 1 }],
    }
    const root = await mount(t, { accountId: 'acc-1', activeMail: { id: '7', subject: 'Contract' }, showQuickActions: false, api })
    assert.equal(root.childElementCount, 0)
})

test('followUpMatchesMail needs the subject too when a reminder only has a mailbox uid', () => {
    const mail = { id: '7', message_id: '<a@example.com>', subject: 'Contract' }
    assert.equal(followUpMatchesMail({ message_id: '<a@example.com>' }, mail), true)
    assert.equal(followUpMatchesMail({ message_id: '7', subject: 'Contract' }, mail), true)
    assert.equal(followUpMatchesMail({ message_id: '7', subject: 'Same uid, other folder' }, mail), false)
    assert.equal(followUpMatchesMail({ message_id: '' }, mail), false)
    assert.equal(followUpMatchesMail({ message_id: '7' }, null), false)
})
