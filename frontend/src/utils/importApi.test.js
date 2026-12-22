import assert from 'node:assert/strict'
import test from 'node:test'
import { importMailFile } from './importApi.js'

const summary = { imported: 1, skipped_duplicates: 0, failed: 0, mailbox: 'Imported', errors: [] }

function mockFetch(t, response) {
  const previous = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url: new URL(url), ...options })
    return response()
  }
  t.after(() => { globalThis.fetch = previous })
  return calls
}

test('uploads raw MBOX and EML files to the account and encodes the target folder', async (t) => {
  const calls = mockFetch(t, () => Response.json(summary))
  const archive = new File([Uint8Array.of(255, 10)], 'Mail.MBOX')
  const message = new File(['Subject: Hi\r\n\r\nBody'], 'message.eml')
  const packageFile = new File(['From sender\nSubject: Mail\n\nBody'], 'mbox')

  assert.deepEqual(await importMailFile(7, archive, ' İş & Arşiv/2026 '), summary)
  await importMailFile(7, message)
  await importMailFile(7, packageFile, '  ')

  assert.deepEqual(calls.map(call => call.url.pathname), [
    '/api/offline/7/import/mbox',
    '/api/offline/7/import/eml',
    '/api/offline/7/import/mbox',
  ])
  assert.equal(calls[0].url.searchParams.get('mailbox'), 'İş & Arşiv/2026')
  assert.equal(calls[1].url.search, '')
  assert.equal(calls[2].url.search, '')
  for (const [index, file] of [archive, message, packageFile].entries()) {
    assert.equal(calls[index].method, 'POST')
    assert.equal(calls[index].headers['Content-Type'], 'application/octet-stream')
    assert.equal(calls[index].body, file)
  }
})

test('rejects a missing account and invalid, empty, or oversized files before upload', async (t) => {
  const calls = mockFetch(t, () => Response.json(summary))
  const tooLarge = new File(['x'], 'archive.mbox')
  Object.defineProperty(tooLarge, 'size', { value: 50 * 1024 * 1024 + 1 })

  await assert.rejects(importMailFile(null, tooLarge), { code: 'account_required', message: /Select an account/ })
  await assert.rejects(importMailFile(7, new File(['x'], 'archive.zip')), { code: 'unsupported_format', message: /Choose an MBOX/ })
  await assert.rejects(importMailFile(7, new File([], 'archive.eml')), { code: 'empty_file', message: /empty/ })
  await assert.rejects(importMailFile(7, tooLarge), { code: 'too_large', message: /50 MiB/ })
  assert.equal(calls.length, 0)
})

test('surfaces API, HTTP, and size errors', async (t) => {
  let respond = () => Response.json({ message: 'Invalid target mailbox name.' }, { status: 400 })
  mockFetch(t, () => respond())
  const file = new File(['Subject: Hi\n\nBody'], 'a.eml')

  await assert.rejects(importMailFile(7, file), /Invalid target mailbox/)
  respond = () => new Response('Too large', { status: 413 })
  await assert.rejects(importMailFile(7, file), { code: 'too_large', message: /50 MiB/ })
  respond = () => new Response('unavailable', { status: 503 })
  await assert.rejects(importMailFile(7, file), { code: 'import_failed', message: /\(503\)/ })
})
