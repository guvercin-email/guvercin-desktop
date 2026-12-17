import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import {
  buildDiagnosticsFilename,
  downloadDiagnosticsBundle,
  exportDiagnosticsBundle,
  fetchDiagnosticsBundle,
  formatDiagnosticsBundle,
  redactErrorDetails,
  redactSensitiveText,
} from './diagnosticsApi.js'

function sampleBundle() {
  return {
    schema_version: 1,
    generated_at: '2026-12-17T09:15:00Z',
    app_version: '0.3.0',
    platform: { os: 'macos', arch: 'aarch64' },
    encryption: {
      enabled: true,
      data_encrypted: true,
      pending_migration_count: 0,
    },
    accounts: {
      total: 3,
      by_provider: { gmail: 1, imap: 2 },
    },
  }
}

function mockDomDownload(t) {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const prevRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  const clicked = []
  const blobs = []

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: window.document,
  })
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: (blob) => {
      blobs.push(blob)
      return `blob:diag-${blobs.length}`
    },
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: () => {},
  })

  const origCreateElement = window.document.createElement.bind(window.document)
  window.document.createElement = (tagName) => {
    const el = origCreateElement(tagName)
    if (String(tagName).toLowerCase() === 'a') {
      el.click = () => {
        clicked.push({ href: el.href, download: el.download })
      }
    }
    return el
  }

  t.after(() => {
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument)
    else delete globalThis.document
    if (prevCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', prevCreateObjectURL)
    else delete URL.createObjectURL
    if (prevRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', prevRevokeObjectURL)
    else delete URL.revokeObjectURL
  })

  return { clicked, blobs }
}

test('fetchDiagnosticsBundle requests GET /api/security/diagnostics with no-store', async (t) => {
  const bundle = sampleBundle()
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ path: new URL(url).pathname, method: options.method, cache: options.cache })
    return Response.json(bundle)
  })

  const result = await fetchDiagnosticsBundle()
  assert.deepEqual(result, bundle)
  assert.deepEqual(calls, [{ path: '/api/security/diagnostics', method: 'GET', cache: 'no-store' }])
})

test('fetchDiagnosticsBundle redacts sensitive details in error responses', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { message: 'Auth failed for alice@example.com with Bearer secret-token-123' },
    { status: 500 },
  ))

  await assert.rejects(
    fetchDiagnosticsBundle(),
    (error) => {
      assert.ok(error instanceof Error)
      assert.ok(!error.message.includes('alice@example.com'))
      assert.ok(!error.message.includes('secret-token-123'))
      assert.ok(error.message.includes('[REDACTED_EMAIL]'))
      assert.ok(error.message.includes('Bearer [REDACTED]'))
      return true
    },
  )
})

test('exportDiagnosticsBundle formats pretty JSON, redacts client errors, and downloads file', async (t) => {
  const bundle = sampleBundle()
  t.mock.method(globalThis, 'fetch', async () => Response.json(bundle))
  const { clicked, blobs } = mockDomDownload(t)

  const exported = await exportDiagnosticsBundle({
    clientErrors: [
      'IMAP connect failed for bob@corp.test with password=hunter2',
      { code: 401, detail: 'Authorization: Basic dXNlcjpwYXNz' },
    ],
  })

  assert.equal(exported.filename, 'guvercin-diagnostics-2026-12-17.json')
  assert.equal(exported.status, 'started')
  assert.deepEqual(clicked, [
    { href: 'blob:diag-1', download: 'guvercin-diagnostics-2026-12-17.json' },
  ])
  assert.equal(blobs.length, 1)

  const text = await blobs[0].text()
  assert.equal(text, formatDiagnosticsBundle(exported.bundle))
  assert.ok(!text.includes('bob@corp.test'))
  assert.ok(!text.includes('hunter2'))
  assert.ok(!text.includes('dXNlcjpwYXNz'))

  const parsed = JSON.parse(text)
  assert.deepEqual(parsed.accounts, { total: 3, by_provider: { gmail: 1, imap: 2 } })
  assert.equal(parsed.client_errors.length, 2)
  assert.ok(parsed.client_errors[0].message.includes('[REDACTED_EMAIL]'))
  assert.ok(parsed.client_errors[0].message.includes('password=[REDACTED]'))
  assert.equal(parsed.client_errors[1].code, 401)
  assert.equal(parsed.client_errors[1].detail, 'Authorization: Basic [REDACTED]')
})

test('downloadDiagnosticsBundle sanitizes custom filenames', async (t) => {
  const { clicked } = mockDomDownload(t)
  const result = await downloadDiagnosticsBundle(sampleBundle(), '../evil\u202ediag.json')
  assert.equal(result.filename, 'evildiag.json')
  assert.equal(clicked[0].download, 'evildiag.json')
})

test('redactSensitiveText scrubs emails, Bearer/OAuth tokens, Basic auth, PRAGMA key, and passwords', () => {
  const raw = [
    'user: alice+work@example.com',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Authorization: Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
    'Basic auth failed',
    "PRAGMA key = \"x'0123456789abcdef0123456789abcdef'\";",
    "pragma rekey = 'topsecret';",
    '{"password": "s3cr3t!", "refresh_token": "ref_abc"}',
    'google ya29.a0AfB_byC1234567890_secret',
    'imaps://alice:secretpw@imap.example.com:993',
  ].join('\n')

  const cleaned = redactSensitiveText(raw)
  for (const secret of [
    'alice+work@example.com',
    'eyJhbGciOiJIUzI1NiJ9',
    'QWxhZGRpbjpvcGVuIHNlc2FtZQ==',
    '0123456789abcdef',
    'topsecret',
    's3cr3t!',
    'ref_abc',
    'ya29.a0AfB_byC1234567890_secret',
    'secretpw',
  ]) {
    assert.ok(!cleaned.includes(secret), `expected "${secret}" to be redacted in:\n${cleaned}`)
  }

  assert.ok(cleaned.includes('[REDACTED_EMAIL]'))
  assert.ok(cleaned.includes('Authorization: Bearer [REDACTED]'))
  assert.ok(cleaned.includes('Authorization: Basic [REDACTED]'))
  assert.ok(cleaned.includes('Basic auth failed'))
  assert.ok(cleaned.includes('PRAGMA key = [REDACTED];'))
  assert.ok(cleaned.includes('pragma rekey = [REDACTED];'))
  assert.ok(cleaned.includes('"password": "[REDACTED]"'))
  assert.ok(cleaned.includes('"refresh_token": "[REDACTED]"'))
  assert.ok(cleaned.includes('[REDACTED_TOKEN]'))
  assert.ok(cleaned.includes('imaps://[REDACTED]@imap.example.com:993'))
})

test('redactErrorDetails handles Error instances and buildDiagnosticsFilename formats dates', () => {
  const err = new Error('Failed for carol@example.org with Bearer tok123')
  const detail = redactErrorDetails(err)
  assert.ok(!detail.message.includes('carol@example.org'))
  assert.ok(!detail.message.includes('tok123'))
  assert.ok(detail.message.includes('[REDACTED_EMAIL]'))
  assert.equal(buildDiagnosticsFilename('2026-12-17T12:00:00Z'), 'guvercin-diagnostics-2026-12-17.json')
})
