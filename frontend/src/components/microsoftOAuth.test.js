import assert from 'node:assert/strict'
import test from 'node:test'
import { getAccountProvider, isOAuthAccount, loadGoogleSyncAccess } from './accountProvider.js'
import { runMicrosoftOAuth } from './microsoftOAuth.js'

const authUrl = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=demo'
const flowId = 'opaque/flow id'
const account = { account_id: 42, oauth_provider: 'microsoft', email_address: 'outlook@example.com' }
const configured = { configured: true, provider: 'microsoft' }
const started = { flow_id: flowId, auth_url: authUrl }

function fixture(responses, options = {}) {
    const calls = []
    const opened = []
    const controller = new AbortController()
    const run = runMicrosoftOAuth({
        t: (key) => key,
        signal: controller.signal,
        onAuthUrl: (url) => opened.push(url),
        wait: async (_delay, signal) => !signal.aborted,
        fetch: async (path, init) => {
            calls.push([init.method || 'GET', path.replace('/api/oauth/microsoft/', ''), JSON.parse(init.body || 'null')])
            assert.ok(responses.length, 'unexpected request')
            const response = responses.shift()
            return typeof response === 'function' ? response(init.signal) : Response.json(response)
        },
        ...options,
    })
    return { run, calls, opened, controller }
}

test('Microsoft sign-in checks configuration, polls, and completes a new account', async () => {
    const { run, opened, calls } = fixture(
        [configured, started, { status: 'pending' }, { status: 'ready' }, account], { language: 'tr' },
    )
    assert.deepEqual(await run, account)
    assert.deepEqual(opened, [authUrl])
    assert.deepEqual(calls, [
        ['GET', 'status', null],
        ['POST', 'start', {}],
        ['GET', 'poll/opaque%2Fflow%20id', null],
        ['GET', 'poll/opaque%2Fflow%20id', null],
        ['POST', 'complete', { flow_id: flowId, language: 'tr' }],
    ])
})

const reconnectAccount = { ...account, language: 'tr', theme: 'DARK', font: 'Inter' }
const existingAccounts = { accounts: [reconnectAccount] }
const existingOffline = {
    enabled: false,
    initial_sync_policy: { mode: 'count', value: 25 },
    cache_raw_rfc822: false,
    download_rules: [{ node_path: 'Sent', node_type: 'folder', rule_type: 'include_prefix', source: 'user' }],
}
const ready = { status: 'ready', email: account.email_address }

test('Microsoft reconnect preserves preferences and completes the same account', async () => {
    const { run, calls } = fixture([configured, started, ready, existingAccounts, existingOffline, account], { accountId: 42 })
    await run
    assert.deepEqual(calls[1], ['POST', 'start', {}])
    assert.deepEqual(calls.slice(3), [
        ['GET', '/api/auth/accounts', null],
        ['GET', '/api/offline/42/config', null],
        ['POST', 'complete', { flow_id: flowId, account_id: 42, language: 'tr', theme: 'DARK', font: 'Inter', offline: existingOffline }],
    ])
})

test('Microsoft reconnect stops before completing consent for a different or differently cased address', async () => {
    for (const email of ['other@example.com', 'Outlook@example.com', undefined]) {
        const { run, calls } = fixture([configured, started, { ...ready, email }, existingAccounts], { accountId: 42 })
        await assert.rejects(run, /Microsoft sign-in failed/)
        assert.equal(calls.at(-1)[1], '/api/auth/accounts')
    }
})

test('Microsoft reconnect stops when offline preferences cannot be loaded', async () => {
    const { run, calls } = fixture([configured, started, ready, existingAccounts, {}], { accountId: 42 })
    await assert.rejects(run, /Microsoft sign-in failed/)
    assert.equal(calls.at(-1)[1], '/api/offline/42/config')
})

test('Microsoft reconnect rejects a completion for an unexpected account', async () => {
    const { run } = fixture([configured, started, ready, existingAccounts, existingOffline, { account_id: 99 }], { accountId: 42 })
    await assert.rejects(run, /Microsoft sign-in failed/)
})

test('Microsoft sign-in stops when the provider is unavailable', async () => {
    const { run, calls, opened } = fixture([{ configured: false, provider: 'microsoft' }])
    await assert.rejects(run, /Microsoft sign-in is not available/)
    assert.equal(calls.length, 1)
    assert.deepEqual(opened, [])
})

test('Microsoft sign-in displays a poll error without completing', async () => {
    const { run, calls } = fixture([configured, started, { status: 'error', error: 'Consent denied' }])
    await assert.rejects(run, /Consent denied/)
    assert.equal(calls.length, 3)
})

test('Microsoft sign-in ignores a ready response after cancellation', async () => {
    let beginPoll
    const polling = new Promise((resolve) => { beginPoll = resolve })
    let finishPoll
    const { run, calls, controller } = fixture([configured, started, () => {
        beginPoll()
        return new Promise((resolve) => { finishPoll = resolve })
    }])
    await polling
    controller.abort()
    finishPoll(Response.json({ status: 'ready' }))
    await assert.rejects(run, { name: 'AbortError' })
    assert.equal(calls.length, 3)
})

test('Microsoft sign-in times out and aborts an in-flight poll', async () => {
    const { run } = fixture([configured, started, (signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })], { timeout: 25 })
    await assert.rejects(run, /Microsoft sign-in timed out/)
})

test('Microsoft sign-in rejects a non-HTTPS consent URL', async () => {
    const { run, opened } = fixture([configured, { ...started, auth_url: 'javascript:alert(1)' }])
    await assert.rejects(run, /Microsoft sign-in failed/)
    assert.deepEqual(opened, [])
})

test('Microsoft and legacy Gmail accounts are recognized as OAuth accounts', () => {
    assert.equal(getAccountProvider({ oauth_provider: 'microsoft', provider_type: 'imap' }), 'microsoft')
    assert.equal(isOAuthAccount({ oauth_provider: 'microsoft' }), true)
    assert.equal(isOAuthAccount({ provider_type: 'microsoft' }), true)
    assert.equal(isOAuthAccount({ provider_type: 'gmail' }), true)
    assert.equal(isOAuthAccount({ provider_type: 'imap' }), false)
    assert.equal(getAccountProvider({ oauth_provider: '  ', provider_type: ' GMAIL ' }), 'gmail')
})

test('Google sync probes run only for Gmail OAuth accounts', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        accounts: [
            { account_id: 1, oauth_provider: 'microsoft', provider_type: 'gmail' },
            { account_id: 2, provider_type: 'imap' },
            { account_id: 3, provider_type: 'gmail' },
        ],
    }))
    const access = { gmail: true, granted: true }
    const probe = t.mock.fn(async () => access)
    assert.deepEqual(await loadGoogleSyncAccess(1, probe), { gmail: false, granted: false })
    assert.deepEqual(await loadGoogleSyncAccess(2, probe), { gmail: false, granted: false })
    assert.deepEqual(await loadGoogleSyncAccess(3, probe), access)
    assert.equal(probe.mock.callCount(), 1)
    assert.deepEqual(probe.mock.calls[0].arguments, [3])
})

test('Gmail remains eligible for reconnect when the Google token probe fails', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        accounts: [{ account_id: 1, provider_type: 'gmail' }],
    }))
    assert.deepEqual(await loadGoogleSyncAccess(1, async () => ({ gmail: false, granted: false })),
        { gmail: true, granted: false })
})
