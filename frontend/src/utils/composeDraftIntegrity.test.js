import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

globalThis.window = new JSDOM('<!doctype html><html><body></body></html>').window

const {
  COMPOSE_WINDOW_ACK_EVENT,
  applyDraftMessageContext,
  bindDetachedComposeAccount,
  buildDraftSavePayload,
  createComposeWindowLabel,
  detachedComposeRecoveryKey,
  extractDraftMessageContext,
  listenForComposeWindowAck,
  normalizeComposeDraft,
  recallDraftMessageContext,
  rememberDraftMessageContext,
} = await import('./compose.js')
const { queueComposeSend } = await import('./composeSend.js')

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    keys: () => Array.from(map.keys()),
  }
}

const replyDraft = {
  source: 'reply',
  to: 'alice@example.com',
  subject: 'Re: Plans',
  plainBody: 'Sounds good.\n\n> original text',
  extraHeaders: [
    { name: 'In-Reply-To', value: '<m1@example.com>' },
    { name: 'References', value: '<m0@example.com> <m1@example.com>' },
  ],
  replyContext: {
    uid: '42', uidValidity: 7, mailbox: 'INBOX',
    messageId: '<m1@example.com>', references: '<m0@example.com>',
  },
}

const forwardDraft = {
  source: 'forward',
  to: 'bob@example.com',
  plainBody: 'FYI',
  forwardTargets: [{ uid: '99', uidValidity: 3, mailbox: 'Archive', from: 'Carol <c@example.com>', subject: 'Report', date: 'Mon' }],
  forwardOptions: { subjectPrefix: 'Fwd:', forwardStyle: 'eml' },
}

// What the server hands back for a saved draft: only the visible fields.
function reopenedFromServer(draft, draftId) {
  const normalized = normalizeComposeDraft(draft)
  return {
    draftId,
    draftMailbox: 'Drafts',
    source: 'draft',
    toRecipients: normalized.toRecipients,
    subject: normalized.subject,
    plainBody: normalized.plainBody,
  }
}

test('reply draft round-trips its threading headers and answered target', async () => {
  const storage = memoryStorage()
  assert.ok(rememberDraftMessageContext({ accountId: 5, draftId: '1001', draft: replyDraft, storage }))

  const context = recallDraftMessageContext({ accountId: 5, draftId: '1001', storage })
  const restored = applyDraftMessageContext(reopenedFromServer(replyDraft, '1001'), context)
  assert.deepEqual(restored.extraHeaders, normalizeComposeDraft(replyDraft).extraHeaders)
  assert.deepEqual(restored.replyContext, {
    uid: '42', uidValidity: 7, mailbox: 'INBOX',
    messageId: '<m1@example.com>', references: '<m0@example.com>',
  })
  assert.equal(restored.draftId, '1001')
  assert.equal(restored.plainBody, replyDraft.plainBody)

  const queued = []
  await queueComposeSend({ draft: restored, queueAction: async (...args) => queued.push(args) })
  const [, , payload, , uidValidity] = queued[0]
  assert.deepEqual(payload.headers.map((h) => h.name), ['In-Reply-To', 'References'])
  assert.deepEqual(payload.post_send, { mark_answered: { uid: '42', mailbox: 'INBOX' } })
  assert.equal(uidValidity, 7)
})

test('reply context alone rebuilds In-Reply-To/References on send', async () => {
  const draft = applyDraftMessageContext(
    { to: 'alice@example.com', plainBody: 'hi' },
    { replyContext: replyDraft.replyContext },
  )
  const queued = []
  await queueComposeSend({ draft, queueAction: async (...args) => queued.push(args) })
  assert.deepEqual(queued[0][2].headers, [
    { name: 'In-Reply-To', value: '<m1@example.com>' },
    { name: 'References', value: '<m0@example.com> <m1@example.com>' },
  ])
})

test('forward draft round-trips the original message reference and options', async () => {
  const storage = memoryStorage()
  rememberDraftMessageContext({ accountId: 5, draftId: '2001', draft: forwardDraft, storage })
  const restored = applyDraftMessageContext(
    reopenedFromServer(forwardDraft, '2001'),
    recallDraftMessageContext({ accountId: 5, draftId: '2001', storage }),
  )
  assert.equal(restored.forwardTargets.length, 1)
  assert.equal(restored.forwardTargets[0].uid, '99')
  assert.equal(restored.forwardTargets[0].mailbox, 'Archive')
  assert.equal(restored.forwardTargets[0].uidValidity, 3)
  assert.deepEqual(restored.forwardOptions, { subjectPrefix: 'Fwd:', forwardStyle: 'eml' })

  const queued = []
  await queueComposeSend({ draft: restored, queueAction: async (...args) => queued.push(args) })
  const [action, uid, payload, mailbox] = queued[0]
  assert.equal(action, 'forward')
  assert.equal(uid, '99')
  assert.equal(mailbox, 'Archive')
  assert.equal(payload.forward_style, 'eml')
  assert.equal(payload.body_text, 'FYI')
})

test('re-saving moves the context to the new draft id and plain drafts store nothing', () => {
  const storage = memoryStorage()
  rememberDraftMessageContext({ accountId: 5, draftId: '1001', draft: replyDraft, storage })
  rememberDraftMessageContext({ accountId: 5, draftId: '1002', previousDraftId: '1001', draft: replyDraft, storage })
  assert.equal(recallDraftMessageContext({ accountId: 5, draftId: '1001', storage }), null)
  assert.ok(recallDraftMessageContext({ accountId: 5, draftId: '1002', storage }))
  // Contexts are per account.
  assert.equal(recallDraftMessageContext({ accountId: 6, draftId: '1002', storage }), null)

  rememberDraftMessageContext({ accountId: 5, draftId: '3001', draft: { to: 'x@example.com', plainBody: 'plain' }, storage })
  assert.equal(recallDraftMessageContext({ accountId: 5, draftId: '3001', storage }), null)
  assert.equal(extractDraftMessageContext({ to: 'x@example.com' }), null)
})

test('fields already on the reopened draft win over the stored context', () => {
  const restored = applyDraftMessageContext(
    { extraHeaders: [{ name: 'In-Reply-To', value: '<newer@example.com>' }] },
    { extraHeaders: [{ name: 'In-Reply-To', value: '<older@example.com>' }] },
  )
  assert.equal(restored.extraHeaders[0].value, '<newer@example.com>')
})

test('draft save payload carries the message context', () => {
  const payload = buildDraftSavePayload(forwardDraft, 'me@example.com')
  assert.equal(payload.message_context.kind, 'forward')
  assert.equal(payload.message_context.forwardTargets[0].uid, '99')
  assert.equal(buildDraftSavePayload({ to: 'a@example.com' }).message_context, undefined)
})

test('detached compose binds the payload account at open time', () => {
  const fromPayload = bindDetachedComposeAccount(
    { accountId: 3, accountEmail: 'three@example.com', draft: {} },
    { id: '9', email: 'nine@example.com' },
  )
  assert.equal(fromPayload.accountId, 3)
  assert.equal(fromPayload.accountEmail, 'three@example.com')
  assert.equal(fromPayload.accountBound, true)

  // File-manager attach flow: no account in the payload, take the active one once.
  const attach = bindDetachedComposeAccount({ attachments: [{ name: 'a.pdf' }] }, { id: '9', email: 'nine@example.com' })
  assert.equal(attach.accountId, '9')
  assert.equal(attach.accountEmail, 'nine@example.com')
  assert.equal(attach.attachments.length, 1)

  // A payload account is never mixed with another account's address.
  const noEmail = bindDetachedComposeAccount({ accountId: 3 }, { id: '9', email: 'nine@example.com' })
  assert.equal(noEmail.accountEmail, '')

  const unbound = bindDetachedComposeAccount({ draft: {} }, { id: null, email: '' })
  assert.equal(unbound.accountId, null)
  assert.equal(unbound.accountBound, false)
  assert.equal(detachedComposeRecoveryKey(unbound.accountId), 'compose_recovery_default_detached')
  assert.equal(detachedComposeRecoveryKey(3), 'compose_recovery_3_detached')
})

test('compose window labels are unique', () => {
  const labels = new Set(Array.from({ length: 50 }, () => createComposeWindowLabel()))
  assert.equal(labels.size, 50)
  for (const label of labels) assert.match(label, /^compose-[A-Za-z0-9-]+$/)
})

test('window ack waits for the matching label, including acks that arrive early', async () => {
  let handler = null
  let unlistened = false
  const listen = async (event, cb) => {
    assert.equal(event, COMPOSE_WINDOW_ACK_EVENT)
    handler = cb
    return () => { unlistened = true }
  }
  const acks = await listenForComposeWindowAck(listen, { timeoutMs: 50 })
  handler({ payload: { label: 'compose-early' } })
  assert.equal(await acks.waitFor('compose-early'), true)

  const pending = acks.waitFor('compose-late')
  handler({ payload: { label: 'compose-other' } })
  handler({ payload: { label: 'compose-late' } })
  assert.equal(await pending, true)

  assert.equal(await acks.waitFor('compose-never'), false)
  acks.stop()
  assert.equal(unlistened, true)
})
