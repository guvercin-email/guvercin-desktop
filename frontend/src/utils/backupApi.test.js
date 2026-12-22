import assert from 'node:assert/strict'
import test from 'node:test'
import { exportBackup, inspectBackup, restoreBackup, snapshotBackupSettings } from './backupApi.js'

function mockFetch(t, respond) {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const path = new URL(url).pathname
        calls.push([path, JSON.parse(options.body)])
        assert.equal(options.method, 'POST')
        assert.equal(options.cache, 'no-store')
        assert.equal(new Headers(options.headers).get('Content-Type'), 'application/json')
        return respond(path)
    })
    return calls
}

test('exports encrypted bytes and inspects the same backup file', async (t) => {
    const summary = {
        mode: 'full', version: 2, created_at: '2026-12-17T00:00:00Z',
        account_count: 1, rules_count: 2, message_count: 18, calendar_count: 3,
        contact_count: 5, task_count: 9, payload_bytes: 1234, uncompressed_bytes: 64000,
    }
    const bytes = Uint8Array.from({ length: 0x12000 + 5 }, (_, i) => i % 256)
    const backup_base64 = Buffer.from(bytes).toString('base64')
    const filename = 'Guvercin.guvercin-backup'
    const calls = mockFetch(t, path => Response.json(
        path.endsWith('/export') ? { filename, backup_base64, summary } : summary,
    ))
    const snapshot = { theme: 'dark' }
    const exported = await exportBackup('a passphrase', snapshot, 'full')
    assert.equal(exported.filename, filename)
    assert.deepEqual(exported.summary, summary)
    assert.deepEqual(new Uint8Array(await exported.blob.arrayBuffer()), bytes)
    assert.deepEqual(await inspectBackup('a passphrase', exported.blob), summary)
    assert.deepEqual(calls, [
        ['/api/backup/export', { passphrase: 'a passphrase', client_settings: snapshot, mode: 'full' }],
        ['/api/backup/inspect', { passphrase: 'a passphrase', backup_base64 }],
    ])
})

test('restores supported client settings using the destination account ID', async (t) => {
    const values = new Map([
        ['ui_preferences_7', '{"messageListDensity":"compact"}'],
        ['general_settings_41', '{"language":"tr"}'],
        ['oauth_token_41', 'existing-secret'],
    ])
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
    })
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
        else delete globalThis.localStorage
    })

    const email = 'user@example.test'
    const client_settings = snapshotBackupSettings([{ account_id: 7, email_address: email }])
    assert.equal(client_settings.account_preferences[0].ui.messageListDensity, 'compact')
    client_settings.account_preferences[0].general = { autoCheckUpdates: false }
    client_settings.account_preferences.push({ email: 'missing@example.test', ui: { messageListDensity: 'compact' } })
    const result = {
        restored_accounts: [{ account_id: 41, email }],
        missing_accounts: ['missing@example.test'],
        client_settings,
    }
    const calls = mockFetch(t, () => Response.json(result))
    assert.deepEqual(await restoreBackup('phrase', new Uint8Array([0, 255])), result)
    assert.deepEqual(calls, [['/api/backup/restore', { passphrase: 'phrase', backup_base64: 'AP8=' }]])
    assert.equal(JSON.parse(values.get('ui_preferences_41')).messageListDensity, 'compact')
    assert.equal(JSON.parse(values.get('general_settings_41')).language, 'tr')
    assert.equal(JSON.parse(values.get('general_settings_41')).autoCheckUpdates, false)
    assert.equal(values.get('oauth_token_41'), 'existing-secret')
})

test('reports backend errors and rejects oversized files before upload', async (t) => {
    let response = () => Response.json({ message: 'Could not authenticate the backup.' }, { status: 400 })
    const calls = mockFetch(t, () => response())
    await assert.rejects(inspectBackup('wrong', 'AP8='), /authenticate/)
    response = () => new Response('oops', { status: 500 })
    await assert.rejects(exportBackup('phrase'), /\(500\)/)
    await assert.rejects(restoreBackup('phrase', new Uint8Array(64 * 1024 * 1024 + 1)), /too large/)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], ['/api/backup/export', { passphrase: 'phrase', mode: 'lightweight' }])
})

test('schedule helpers clamp retention and only send a passphrase when one is entered', async (t) => {
    const { clampBackupRetention, getBackupSchedule, runScheduledBackupNow, saveBackupSchedule } = await import('./backupApi.js')
    assert.equal(clampBackupRetention(0), 1)
    assert.equal(clampBackupRetention('7'), 7)
    assert.equal(clampBackupRetention(99), 30)
    assert.equal(clampBackupRetention('abc'), 5)

    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push([options.method, new URL(url).pathname, options.body ? JSON.parse(options.body) : undefined])
        assert.equal(options.cache, 'no-store')
        if (options.method === 'POST') {
            return Response.json({ message: 'A backup is already running.' }, { status: 409 })
        }
        return Response.json({ enabled: options.method === 'PUT' })
    })
    assert.deepEqual(await getBackupSchedule(), { enabled: false })
    await saveBackupSchedule({ enabled: true, interval: 'weekly', retentionCount: 50, backupDir: '  ', mode: 'full', passphrase: 'secret' })
    await saveBackupSchedule({ enabled: false, interval: 'daily', retentionCount: 3, backupDir: '/backups', mode: 'lightweight', passphrase: 'discard me', clientSettings: { theme: 'dark' } })
    await assert.rejects(runScheduledBackupNow(), { message: 'A backup is already running.' })
    assert.deepEqual(calls, [
        ['GET', '/api/backup/schedule', undefined],
        ['PUT', '/api/backup/schedule', {
            enabled: true, interval: 'weekly', retention_count: 30, backup_dir: null, mode: 'full', passphrase: 'secret',
        }],
        ['PUT', '/api/backup/schedule', {
            enabled: false, interval: 'daily', retention_count: 3, backup_dir: '/backups', mode: 'lightweight',
            client_settings: { theme: 'dark' },
        }],
        ['POST', '/api/backup/schedule/run-now', undefined],
    ])
})

test('schedule API does not expose a reflected passphrase in unexpected response errors', async (t) => {
    const { saveBackupSchedule } = await import('./backupApi.js')
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const { passphrase } = JSON.parse(options.body)
        return Response.json({ message: `Rejected value: ${passphrase}` }, { status: 400 })
    })
    await assert.rejects(saveBackupSchedule({ enabled: true, passphrase: 'write-only' }), { message: '' })
})

test('a reopened settings panel reads the schedule after the outstanding save', async (t) => {
    const { getBackupSchedule, saveBackupSchedule } = await import('./backupApi.js')
    let finishSave
    const pending = new Promise((resolve) => { finishSave = resolve })
    const requests = []
    let enabled = false
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        requests.push(options.method)
        if (options.method === 'PUT') {
            await pending
            enabled = true
        }
        return Response.json({ enabled })
    })
    const save = saveBackupSchedule({ enabled: true, passphrase: 'fixture' })
    const reload = getBackupSchedule()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(requests, ['PUT'])
    finishSave()
    await save
    assert.deepEqual(await reload, { enabled: true })
    assert.deepEqual(requests, ['PUT', 'GET'])
})
