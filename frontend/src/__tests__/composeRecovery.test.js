// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { apiFetch } from '../utils/api.js'
import {
    clearComposeRecovery, loadComposeRecovery, resetComposeRecoveryStateForTests, saveComposeRecovery,
} from '../utils/composeRecovery.js'

vi.mock('../utils/api.js', () => ({ apiFetch: vi.fn() }))

const draft = {
    subject: 'Recover me',
    to: 'to@example.test',
    bcc: 'blind@example.test',
    bccRecipients: [{ email: 'blind@example.test' }],
    plainBody: 'Body',
    attachments: [{ name: 'a.txt', base64: 'cGF5bG9hZA==' }],
}

// A stand-in for the encrypted backend store.
let server
beforeEach(() => {
    server = new Map()
    apiFetch.mockReset().mockImplementation(async (path, options = {}) => {
        const method = options.method || 'GET'
        if (method === 'PUT') {
            server.set(path, { ...JSON.parse(options.body), savedAt: Date.now() })
            return new Response(null, { status: 204 })
        }
        if (method === 'DELETE') {
            server.delete(path)
            return new Response(null, { status: 204 })
        }
        const stored = server.get(path)
        return stored ? Response.json(stored) : new Response(null, { status: 404 })
    })
})

afterEach(() => {
    vi.unstubAllEnvs()
    localStorage.clear()
    sessionStorage.clear()
    resetComposeRecoveryStateForTests()
})

const PATH = '/api/offline/7/draft-recovery/inline'

test('desktop recovery goes to the encrypted backend, never to localStorage', async () => {
    expect(await saveComposeRecovery({ accountId: 7, slot: 'inline', draft })).toMatchObject({ ok: true, storage: 'encrypted' })
    const [path, options] = apiFetch.mock.calls[0]
    expect(path).toBe(PATH)
    expect(options.method).toBe('PUT')
    expect(options.body).not.toContain('blind@example.test')
    expect(options.body).not.toContain('cGF5bG9hZA==')
    expect(Object.keys(localStorage)).toEqual([])
    expect(Object.keys(sessionStorage)).toEqual([])

    // An unchanged draft is not written again.
    await saveComposeRecovery({ accountId: 7, slot: 'inline', draft })
    expect(apiFetch).toHaveBeenCalledTimes(1)

    resetComposeRecoveryStateForTests()
    expect((await loadComposeRecovery({ accountId: 7, slot: 'inline' })).draft).toMatchObject({ subject: 'Recover me', bccRecipients: [] })

    await clearComposeRecovery({ accountId: 7, slot: 'inline' })
    expect(apiFetch).toHaveBeenLastCalledWith(PATH, expect.objectContaining({ method: 'DELETE' }))
    expect(await loadComposeRecovery({ accountId: 7, slot: 'inline' })).toBeNull()
})

test('a legacy plaintext copy is migrated into the encrypted store and then removed', async () => {
    const legacy = JSON.stringify({ savedAt: Date.now() - 1000, draft: { subject: 'Old build', plainBody: 'Hi' } })
    localStorage.setItem('compose_recovery_7_inline', legacy)
    const recovered = await loadComposeRecovery({ accountId: 7, slot: 'inline' })
    expect(recovered.draft.subject).toBe('Old build')
    expect(server.get(PATH).draft.subject).toBe('Old build')
    expect(localStorage.getItem('compose_recovery_7_inline')).toBeNull()
})

test('a legacy copy stays until the backend can take it, and expired ones are dropped', async () => {
    localStorage.setItem('compose_recovery_7_tab', JSON.stringify({ savedAt: Date.now(), draft: { subject: 'Keep' } }))
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect((await loadComposeRecovery({ accountId: 7, slot: 'tab' })).draft.subject).toBe('Keep')
    expect(localStorage.getItem('compose_recovery_7_tab')).not.toBeNull()

    localStorage.setItem('compose_recovery_7_detached', JSON.stringify({ savedAt: Date.now() - 8 * 86_400_000, draft: { subject: 'Expired' } }))
    expect(await loadComposeRecovery({ accountId: 7, slot: 'detached' })).toBeNull()
    expect(localStorage.getItem('compose_recovery_7_detached')).toBeNull()
})

test('when the backend cannot store a copy it is kept in memory and the caller is told', async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 503 }))
    expect(await saveComposeRecovery({ accountId: 7, slot: 'inline', draft })).toMatchObject({ ok: false, storage: 'memory' })
    expect(Object.keys(localStorage)).toEqual([])
    expect((await loadComposeRecovery({ accountId: 7, slot: 'inline' })).draft.subject).toBe('Recover me')
    await clearComposeRecovery({ accountId: 7, slot: 'inline' })
    apiFetch.mockResolvedValue(new Response(null, { status: 404 }))
    expect(await loadComposeRecovery({ accountId: 7, slot: 'inline' })).toBeNull()
})

test('a clear queued behind a slow save wins', async () => {
    let release
    apiFetch.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(new Response(null, { status: 503 })) }))
    const saving = saveComposeRecovery({ accountId: 7, slot: 'inline', draft })
    const clearing = clearComposeRecovery({ accountId: 7, slot: 'inline' })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release()
    await saving
    await clearing
    apiFetch.mockResolvedValue(new Response(null, { status: 404 }))
    expect(await loadComposeRecovery({ accountId: 7, slot: 'inline' })).toBeNull()
})

test('the browser demo keeps recovery in the session only', async () => {
    vi.stubEnv('MODE', 'demo')
    expect(await saveComposeRecovery({ accountId: 7, slot: 'tab', draft })).toMatchObject({ ok: true, storage: 'session' })
    expect(apiFetch).not.toHaveBeenCalled()
    expect(Object.keys(localStorage)).toEqual([])
    const stored = sessionStorage.getItem('compose_recovery_7_tab')
    expect(stored).not.toContain('blind@example.test')
    resetComposeRecoveryStateForTests()
    expect((await loadComposeRecovery({ accountId: 7, slot: 'tab' })).draft.subject).toBe('Recover me')
    await clearComposeRecovery({ accountId: 7, slot: 'tab' })
    expect(sessionStorage.getItem('compose_recovery_7_tab')).toBeNull()
})
