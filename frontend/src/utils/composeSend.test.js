import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

globalThis.window = new JSDOM('<!doctype html><html><body></body></html>').window

const { normalizeComposeDraft } = await import('./compose.js')
const {
  newComposeSubmissionId,
  queueComposeSend,
  withComposeSubmissionId,
} = await import('./composeSend.js')

// A queue that, like the backend, stores each submission id once.
function idempotentServer({ failFirstResponse = false } = {}) {
  const queued = new Map()
  const calls = []
  let responses = 0
  return {
    queued,
    calls,
    queueAction: async (actionType, targetUid, payload) => {
      calls.push({ actionType, targetUid, payload })
      if (!queued.has(payload.submission_id)) {
        queued.set(payload.submission_id, { actionType, payload, id: queued.size + 1 })
      }
      responses += 1
      // The server committed, but the response never reached the client.
      if (failFirstResponse && responses === 1) throw new Error('Network connection lost')
      return { status: 'queued', queued_id: queued.get(payload.submission_id).id }
    },
  }
}

test('a retry after an ambiguous failure reuses the submission id and sends once', async () => {
  const server = idempotentServer({ failFirstResponse: true })
  // MailSection gives the draft its id before the first attempt and restores
  // that same draft into the editor when the send fails.
  const draft = withComposeSubmissionId({ toRecipients: ['to@example.test'], subject: 'Hi', plainBody: 'Body' })

  await assert.rejects(
    queueComposeSend({ draft, accountEmail: 'me@example.test', queueAction: server.queueAction }),
    /Network connection lost/,
  )
  const restored = normalizeComposeDraft(draft)
  const ok = await queueComposeSend({ draft: restored, accountEmail: 'me@example.test', queueAction: server.queueAction })

  assert.equal(ok, true)
  assert.equal(server.calls.length, 2)
  assert.match(server.calls[0].payload.submission_id, /^[0-9a-f-]{36}$/)
  assert.equal(server.calls[1].payload.submission_id, server.calls[0].payload.submission_id)
  assert.equal(server.queued.size, 1)
})

test('bulk reply children carry the session id with their index', async () => {
  const server = idempotentServer()
  const draft = withComposeSubmissionId({
    plainBody: 'Thanks',
    bulkReplyTargets: [
      { uid: '1', mailbox: 'INBOX', subject: 'A', address: 'a@example.test' },
      { uid: '2', mailbox: 'INBOX', subject: 'B', address: 'b@example.test' },
    ],
    bulkReplyOptions: { mode: 'reply', includeQuote: false },
  })
  const send = () => queueComposeSend({ draft, queueAction: server.queueAction, confirm: async () => true })

  await send()
  await send()

  assert.deepEqual(
    server.calls.map((call) => call.payload.submission_id),
    [`${draft.submissionId}:0`, `${draft.submissionId}:1`, `${draft.submissionId}:0`, `${draft.submissionId}:1`],
  )
  assert.equal(server.queued.size, 2)
})

test('forwards carry the submission id', async () => {
  const server = idempotentServer()
  const draft = withComposeSubmissionId({
    toRecipients: ['to@example.test'],
    forwardTargets: [{ uid: '9', mailbox: 'INBOX', uidValidity: 4 }],
  })

  await queueComposeSend({ draft, queueAction: server.queueAction })

  assert.equal(server.calls[0].actionType, 'forward')
  assert.equal(server.calls[0].payload.submission_id, draft.submissionId)
})

test('separate compose sessions get separate ids and a draft keeps its own', () => {
  const first = withComposeSubmissionId({ subject: 'One' })
  const second = withComposeSubmissionId({ subject: 'One' })

  assert.notEqual(first.submissionId, second.submissionId)
  assert.equal(withComposeSubmissionId(first), first)
  assert.equal(normalizeComposeDraft(first).submissionId, first.submissionId)
  assert.notEqual(newComposeSubmissionId(), newComposeSubmissionId())
})
