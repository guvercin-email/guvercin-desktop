import assert from 'node:assert/strict'
import test from 'node:test'
import { mailKey } from './mailIdentity.js'
import {
  attachmentPath,
  downloadAuthorizedFile,
  intersectVisibleSelection,
  partitionDeleteKeys,
  planMailDelete,
  resolveTrashMailbox,
} from './mailSafety.js'

const folders = ['INBOX', 'Archive', '[Gmail]/Çöp kutusu', '[Gmail]/Spam']
const roles = { '[Gmail]/Çöp kutusu': 'trash', '[Gmail]/Spam': 'junk' }

test('normal delete moves to the Trash folder resolved by role or name', () => {
  assert.equal(resolveTrashMailbox(folders, roles), '[Gmail]/Çöp kutusu')
  assert.equal(resolveTrashMailbox(['INBOX', 'Deleted Items'], {}), 'Deleted Items')
  assert.equal(resolveTrashMailbox(['INBOX'], {}), null)
  assert.deepEqual(
    planMailDelete({ sourceMailbox: 'INBOX', folders, roles }),
    { type: 'move', destination: '[Gmail]/Çöp kutusu' },
  )
})

test('delete is permanent only from Trash/Spam or without a Trash folder', () => {
  assert.equal(planMailDelete({ sourceMailbox: '[Gmail]/Çöp kutusu', folders, roles }).type, 'permanent')
  assert.equal(planMailDelete({ sourceMailbox: '[Gmail]/Spam', folders, roles }).type, 'permanent')
  assert.equal(planMailDelete({ sourceMailbox: 'Junk', folders: ['INBOX', 'Trash', 'Junk'] }).type, 'permanent')
  assert.deepEqual(planMailDelete({ sourceMailbox: 'INBOX', folders: ['INBOX'] }), { type: 'permanent', reason: 'no-trash' })
})

test('delete keys are partitioned into Trash moves and confirm-required purges', () => {
  const inbox = mailKey({ id: '1', mailbox: 'INBOX' })
  const archive = mailKey({ id: '2', mailbox: 'Archive' })
  const trashed = mailKey({ id: '3', mailbox: '[Gmail]/Çöp kutusu' })
  const { moves, permanent } = partitionDeleteKeys([inbox, archive, trashed, 'not-json'], { folders, roles })
  assert.deepEqual([...moves.entries()], [['[Gmail]/Çöp kutusu', [inbox, archive]]])
  assert.deepEqual(permanent, [trashed])
})

test('bulk actions only target selected messages that are still visible', () => {
  const visible = [mailKey({ id: '1' }), mailKey({ id: '2' })]
  const hiddenByFilter = mailKey({ id: '3' })
  const selected = new Set([visible[1], hiddenByFilter, visible[0], visible[1]])
  assert.deepEqual(intersectVisibleSelection(selected, visible), [visible[1], visible[0]])
  assert.deepEqual(intersectVisibleSelection(selected, new Set()), [])
  assert.deepEqual(intersectVisibleSelection([hiddenByFilter], new Set(visible)), [])
})

test('attachment path is relative so apiFetch can authorize it', () => {
  assert.equal(
    attachmentPath(7, 'a/b', 2, 'Projects, 2026', true, 9),
    '/api/mail/7/content/a%2Fb/attachments/2?mailbox=Projects%2C+2026&uid_validity=9',
  )
  assert.equal(
    attachmentPath(7, '5', 0, '', false),
    '/api/offline/7/local-content/5/attachments/0?mailbox=INBOX&uid_validity=0',
  )
})

function fakeDom() {
  const clicks = []
  const revoked = []
  return {
    clicks,
    revoked,
    doc: { createElement: () => ({ click() { clicks.push({ href: this.href, download: this.download }) } }) },
    urlApi: { createObjectURL: () => 'blob:1', revokeObjectURL: (href) => revoked.push(href) },
    schedule: (fn) => fn(),
  }
}

test('attachment download goes through the authorized fetcher and saves on HTTP ok', async () => {
  const dom = fakeDom()
  const calls = []
  const fetcher = async (path, options) => {
    calls.push([path, options])
    return { ok: true, status: 200, blob: async () => 'bytes' }
  }
  const saved = await downloadAuthorizedFile(fetcher, '/api/mail/1/content/5/attachments/0?mailbox=INBOX', 'a.pdf', dom)
  assert.equal(saved, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/api/mail/1/content/5/attachments/0?mailbox=INBOX')
  assert.deepEqual(dom.clicks, [{ href: 'blob:1', download: 'a.pdf' }])
  assert.deepEqual(dom.revoked, ['blob:1'])
})

test('attachment download never saves an error response', async () => {
  const dom = fakeDom()
  const fetcher = async () => ({ ok: false, status: 401, blob: async () => 'Unauthorized' })
  await assert.rejects(downloadAuthorizedFile(fetcher, '/x', 'a.pdf', dom), /401/)
  assert.deepEqual(dom.clicks, [])
})

test('cancelled attachment download resolves quietly without saving', async () => {
  const dom = fakeDom()
  const controller = new AbortController()
  const fetcher = async (_path, { signal }) => {
    controller.abort()
    if (signal.aborted) {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
  }
  assert.equal(await downloadAuthorizedFile(fetcher, '/x', 'a.pdf', { ...dom, signal: controller.signal }), false)
  assert.deepEqual(dom.clicks, [])
})
