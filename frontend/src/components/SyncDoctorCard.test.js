import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { createInstance } from 'i18next'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: SyncDoctorCard, buildSyncDoctorReport, readSyncDoctorChecks } = await import('./SyncDoctorCard.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } }, keySeparator: false, nsSeparator: false })

const privateData = 'alice@example.test /Users/alice/mail Password=not-for-export'
const bundle = {
    schema_version: 2,
    generated_at: '2026-12-24T18:00:00Z',
    account: { name: privateData },
    sync_doctor: {
        sqlite_integrity: { passed: 2, failed: 0, blocked: 0, skipped: 0, path: privateData },
        fts5_consistency: { passed: 1, failed: 1, blocked: 0, skipped: 0, error: privateData },
        stranded_missing_bodies: { count: 12, checked_accounts: 1, blocked_accounts: 0, skipped_accounts: 0 },
        stuck_outbox: { count: 0, checked_accounts: 0, blocked_accounts: 1, skipped_accounts: 0 },
        [privateData]: { count: 1 },
    },
}

const expectedReport = {
    schema_version: 2,
    scope: 'local_only',
    checks: [
        { check: 'sqlite_integrity', status: 'ok' },
        { check: 'fts5_consistency', status: 'error' },
        { check: 'stranded_missing_bodies', status: 'warning', count: '10–99' },
        { check: 'stuck_outbox', status: 'unavailable', count: 'unknown' },
    ],
}

function deferredResponse() {
    let resolve
    const promise = new Promise((done) => { resolve = done })
    return { promise, resolve }
}

test('projects diagnostics into a closed report with bucketed counts', () => {
    assert.deepEqual(buildSyncDoctorReport(readSyncDoctorChecks(bundle)), expectedReport)
    assert.equal(readSyncDoctorChecks({ schema_version: 1 }), null)
    assert.equal(readSyncDoctorChecks({ sync_doctor: { sqlite_integrity: privateData } }), null)
})

test('shows partial coverage as a warning and never reports malformed checks as healthy', () => {
    const checks = readSyncDoctorChecks({
        sync_doctor: {
            sqlite_integrity: { passed: 2, failed: 0, blocked: 1, skipped: 0 },
            fts5_consistency: { passed: 0, failed: 0, blocked: 0, skipped: 1 },
            stranded_missing_bodies: { count: 0, checked_accounts: 1, blocked_accounts: 0, skipped_accounts: 1 },
            stuck_outbox: { count: -1, checked_accounts: 1, blocked_accounts: 0, skipped_accounts: 0 },
        },
    })
    assert.deepEqual(checks.map(({ status }) => status), ['warning', 'unavailable', 'warning', 'unavailable'])
    assert.deepEqual(checks.map(({ count }) => count), [null, null, 0, null])
})

async function mountCard(t, fetch) {
    const { window } = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost' })
    const globals = {
        window,
        document: window.document,
        IS_REACT_ACT_ENVIRONMENT: true,
    }
    const restore = Object.fromEntries(Object.keys(globals).map((key) => [key, globalThis[key]]))
    Object.assign(globalThis, globals)
    t.mock.method(globalThis, 'fetch', fetch)

    const container = document.getElementById('root')
    const root = createRoot(container)
    let mounted = true
    const unmount = async () => {
        if (!mounted) return
        mounted = false
        await act(async () => root.unmount())
    }
    t.after(async () => {
        await unmount()
        window.close()
        Object.assign(globalThis, restore)
    })

    await act(async () => root.render(
        createElement(I18nextProvider, { i18n }, createElement(SyncDoctorCard)),
    ))
    const button = (label) => [...container.querySelectorAll('button')].find((item) => item.textContent === label)
    return { window, container, button, unmount }
}

test('runs once, displays textual statuses, and copies and downloads the same redacted report', async (t) => {
    let calls = 0
    const response = deferredResponse()
    const { window, container, button } = await mountCard(t, (url, options) => {
        calls += 1
        assert.equal(new URL(url).pathname, '/api/security/diagnostics')
        assert.equal(options.method, 'GET')
        assert.equal(options.cache, 'no-store')
        assert.ok(options.signal instanceof AbortSignal)
        return response.promise
    })
    let copied
    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { copied = text } },
    })
    t.after(() => { delete navigator.clipboard })

    let downloaded
    let filename
    t.mock.method(URL, 'createObjectURL', (blob) => {
        downloaded = blob
        return 'blob:diagnostics'
    })
    t.mock.method(window.HTMLAnchorElement.prototype, 'click', function () {
        filename = this.download
    })

    assert.equal(button('Copy redacted report'), undefined)
    assert.equal(calls, 0)
    await act(async () => {
        button('Check now').click()
        button('Check now').click()
    })
    assert.equal(calls, 1)
    assert.equal(button('Check now').disabled, true)
    assert.equal(container.querySelector('[role="status"]').textContent, 'Running health checks…')
    await act(async () => response.resolve(Response.json(bundle)))

    assert.deepEqual(
        [...container.querySelectorAll('.sync-doctor__badge')].map((badge) => badge.textContent),
        ['OK', 'Error', 'Warning', 'Not checked'],
    )
    assert.equal(container.textContent.includes(privateData), false)
    await act(async () => button('Copy redacted report').click())
    await act(async () => button('Download redacted report').click())
    assert.equal(filename, 'guvercin-diagnostics.json')
    assert.equal(await downloaded.text(), copied)
    assert.deepEqual(JSON.parse(copied), expectedReport)
})

test('reports failures without exposing backend details and aborts a rerun on unmount', async (t) => {
    let signal
    const response = deferredResponse()
    const { container, button, unmount } = await mountCard(t, (_url, options) => {
        if (!signal) {
            signal = options.signal
            return Response.json({ message: privateData }, { status: 500 })
        }
        signal = options.signal
        return response.promise
    })
    await act(async () => button('Check now').click())
    assert.equal(container.querySelector('[role="alert"]').textContent, 'Could not run health checks.')
    assert.equal(button('Download redacted report'), undefined)
    await act(async () => button('Check now').click())
    await unmount()
    assert.equal(signal.aborted, true)
    response.resolve(Response.json(bundle))
})
