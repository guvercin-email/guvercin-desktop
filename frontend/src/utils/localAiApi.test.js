import assert from 'node:assert/strict'
import test from 'node:test'
import {
    assistWithLocalAi,
    getLocalAiPreferences,
    loadLocalAiModels,
    saveLocalAiPreferences,
} from './localAiApi.js'

const email = {
    task: 'draft_reply',
    tone: 'friendly',
    subject: 'Project update',
    sender: 'Ada <ada@example.test>',
    body: 'Can you send the report?',
    language: 'tr',
}

function mockStorage(t) {
    const entries = new Map()
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (key) => entries.get(key) ?? null,
            setItem: (key, value) => entries.set(key, value),
        },
    })
    t.after(() => {
        if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
        else delete globalThis.localStorage
    })
    return entries
}

test('defaults to disabled and neither endpoint makes a request while disabled', async (t) => {
    const storage = mockStorage(t)
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected request'))

    assert.deepEqual(getLocalAiPreferences(), {
        enabled: false,
        endpoint_url: 'http://127.0.0.1:11434',
        provider: 'ollama',
        model: '',
    })
    await assert.rejects(loadLocalAiModels(), { code: 'disabled' })
    await assert.rejects(assistWithLocalAi(email), { code: 'disabled' })

    saveLocalAiPreferences({ enabled: true })
    const request = assistWithLocalAi(email)
    saveLocalAiPreferences({ enabled: false })
    await assert.rejects(request, { code: 'disabled' })
    assert.equal(fetch.mock.callCount(), 0)

    const [key] = storage.keys()
    storage.set(key, '{"enabled":"true"}')
    assert.equal(getLocalAiPreferences().enabled, false)
    storage.set(key, 'invalid JSON')
    assert.equal(getLocalAiPreferences().enabled, false)
})

test('saves opt-in locally and clears the model when the server changes', (t) => {
    mockStorage(t)
    saveLocalAiPreferences({ enabled: true })
    saveLocalAiPreferences({ model: 'local-model' })
    assert.equal(getLocalAiPreferences().model, 'local-model')
    saveLocalAiPreferences({ endpoint_url: 'http://localhost:8080' })
    assert.equal(getLocalAiPreferences().model, '')
    saveLocalAiPreferences({ model: 'different-model' })
    saveLocalAiPreferences({ provider: 'openai_compat' })
    assert.deepEqual(getLocalAiPreferences(), {
        enabled: true,
        endpoint_url: 'http://localhost:8080',
        provider: 'openai_compat',
        model: '',
    })
})

test('posts model and assist requests to the local Guvercin backend', async (t) => {
    mockStorage(t)
    saveLocalAiPreferences({ enabled: true, endpoint_url: 'http://[::1]:8080', provider: 'openai_compat' })
    saveLocalAiPreferences({ model: 'test-model' })
    const calls = []
    const { signal } = new AbortController()
    const result = { result: 'Merhaba Ada', model: 'test-model', task: 'draft_reply' }

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const parsed = new URL(url)
        assert.equal(parsed.hostname, '127.0.0.1')
        assert.equal(options.method, 'POST')
        assert.equal(options.redirect, 'error')
        assert.equal(options.cache, 'no-store')
        assert.equal(new Headers(options.headers).get('Content-Type'), 'application/json')
        assert.equal(options.signal, signal)
        calls.push([parsed.pathname, JSON.parse(options.body)])
        return Response.json(parsed.pathname.endsWith('/models') ? { models: ['test-model'] } : result)
    })

    assert.deepEqual(await loadLocalAiModels({ signal }), ['test-model'])
    assert.deepEqual(await assistWithLocalAi({ ...email, attachments: ['not included'] }, { signal }), result)
    const connection = { endpoint_url: 'http://[::1]:8080', provider: 'openai_compat' }
    assert.deepEqual(calls, [
        ['/api/local-ai/models', connection],
        ['/api/local-ai/assist', { ...connection, ...email, model: 'test-model' }],
    ])
})

test('exposes server errors and handles an oversized request without a JSON response', async (t) => {
    mockStorage(t)
    saveLocalAiPreferences({ enabled: true })
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        return JSON.parse(options.body).task
            ? new Response('request body too large', { status: 413 })
            : Response.json({ code: 'invalid_endpoint' }, { status: 400 })
    })

    await assert.rejects(loadLocalAiModels(), { code: 'invalid_endpoint' })
    await assert.rejects(assistWithLocalAi(email), { code: 'input_too_long' })
})
