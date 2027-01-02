import assert from 'node:assert/strict'
import test from 'node:test'
import * as api from './v010Api.js'

function desktop(t, fetch) {
    globalThis.window = { __TAURI_INTERNALS__: {} }
    t.after(() => { delete globalThis.window })
    return t.mock.method(globalThis, 'fetch', fetch)
}

test('demo keeps sensitive requests local', async t => {
    const fetch = t.mock.method(globalThis, 'fetch')
    assert.deepEqual(await api.syncGraphDelta({ accessToken: 'private' }), { ok: false, reason: 'demo' })
    assert.equal(fetch.mock.callCount(), 0)
})

test('desktop forwards payloads, cancellation signal and JSON for each operation', async t => {
    const routes = {
        validateJmapUrl: 'jmap/validate-url',
        discoverJmap: 'jmap/discover',
        listJmapMailboxes: 'jmap/mailboxes',
        syncJmapChanges: 'jmap/sync/changes',
        previewJmapMessages: 'jmap/messages/preview',
        buildJmapRequest: 'jmap/requests/build',
        validateJmapResponse: 'jmap/responses/validate',
        validateGraph: 'ms-graph/validate',
        listGraphFolders: 'ms-graph/folders',
        parseGraphFolders: 'ms-graph/folders/parse',
        syncGraphDelta: 'ms-graph/delta',
        parseGraphDelta: 'ms-graph/delta/parse',
        fetchGraphMessage: 'ms-graph/messages/fetch',
        parseGraphMessage: 'ms-graph/messages/parse',
        findSlots: 'calendar/slots/find',
        checkSlotConflicts: 'calendar/slots/conflicts',
        summarizeSlots: 'calendar/slots/summary',
        parseIcs: 'calendar/ics/parse',
        replyIcs: 'calendar/ics/reply',
        scanContactDuplicates: 'contacts/dedupe/scan',
        previewContactMerge: 'contacts/dedupe/merge-preview',
        validateRule: 'rules/v2/validate',
        dryRunRule: 'rules/v2/dry-run',
        summarizeAttachments: 'attachments/index/summarize',
        findDuplicateAttachments: 'attachments/index/duplicates',
        analyzeHeaders: 'security/headers/analyze',
        verifyManifest: 'backup/verify-manifest',
        evaluatePgpKey: 'pgp/health/evaluate',
        summarizeKeyring: 'pgp/health/keyring-summary',
        renderSignature: 'signatures/render',
        selectSignature: 'signatures/select',
        validateSchedule: 'compose/schedule/validate',
        groupSchedule: 'compose/schedule/group',
        summarizePrivacyReport: 'privacy/report/summarize',
        buildThreadTimeline: 'mail/thread/timeline',
        buildPrintView: 'mail/print/build',
        expandSnippet: 'snippets/expand',
        matchSnippets: 'snippets/match',
        planMigration: 'import/migration/plan',
        validateShortcuts: 'shortcuts/validate',
    }
    assert.deepEqual(Object.keys(api), Object.keys(routes).sort())
    const { signal } = new AbortController()
    const input = { text: 'İstanbul', cursorPos: 8 }
    const fetch = desktop(t, async () => Response.json({ valid: false }))
    for (const [name, route] of Object.entries(routes)) {
        assert.deepEqual(await api[name](input, { signal }), { ok: true, data: { valid: false } })
        const [url, options] = fetch.mock.calls.at(-1).arguments
        assert.equal(new URL(url).pathname, '/api/' + route)
        assert.equal(options.method, 'POST')
        assert.equal(options.headers['Content-Type'], 'application/json')
        assert.equal(options.signal, signal)
        assert.deepEqual(JSON.parse(options.body), input)
    }
})

test('offline never implies verification success', async t => {
    desktop(t, async () => { throw new TypeError('unreachable') })
    assert.deepEqual(await api.verifyManifest({ manifest: {}, actualChecksums: {} }),
        { ok: false, reason: 'offline' })
})

test('preserves HTTP errors, malformed JSON and cancellation', async t => {
    const fetch = desktop(t, async () => Response.json({ message: 'invalid' }, { status: 422 }))
    const parse = () => api.parseIcs({ ics: '' })
    await assert.rejects(parse(), { status: 422, message: 'invalid' })
    fetch.mock.mockImplementation(async () => new Response('bad'))
    await assert.rejects(parse(), SyntaxError)
    fetch.mock.mockImplementation(async () => { throw new DOMException('cancel', 'AbortError') })
    await assert.rejects(parse(), { name: 'AbortError' })
})
