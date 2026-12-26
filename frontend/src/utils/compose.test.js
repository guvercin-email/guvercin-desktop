import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

globalThis.window = new JSDOM('<!doctype html><html><body></body></html>').window

const {
  buildDraftSavePayload,
  composeRecipientsToString,
  ensureHtmlDraftSeed,
  getComposeTitle,
  isComposeDraftDirty,
  isComposeDraftModified,
  normalizeComposeDraft,
  normalizeComposeRecipients,
  parseComposeBody,
  sendLaterPresets,
  shouldCommitRecipientDraft,
  splitRecipientList,
} = await import('./compose.js')

const { bulkSendConfirmMessage, queueComposeSend } = await import('./composeSend.js')

test('scheduled sending and receipts are retained as draft changes', () => {
  const baseline = { plainBody: 'Message' }
  for (const option of [
    { scheduledSendAt: '2099-01-01T12:00:00Z' },
    { requestReadReceipt: true },
    { requestDeliveryReceipt: true },
  ]) {
    assert.equal(isComposeDraftDirty(option), true)
    assert.equal(isComposeDraftModified(normalizeComposeDraft({ ...baseline, ...option }), baseline), true)
  }
})

test('queueComposeSend accepts a Bcc-only message with delivery options', async () => {
  const actions = []
  const scheduledSendAt = '2099-01-01T12:00:00Z'
  const sent = await queueComposeSend({
    draft: { bcc: 'recipient@example.com', scheduledSendAt, requestDeliveryReceipt: true },
    accountEmail: 'sender@example.com',
    queueAction: async (...action) => actions.push(action),
  })
  assert.equal(sent, true)
  assert.equal(actions.length, 1)
  assert.equal(actions[0][0], 'send')
  const payload = actions[0][2]
  assert.deepEqual(payload.to, [])
  assert.deepEqual(payload.bcc, ['recipient@example.com'])
  assert.equal(payload.scheduled_send_at, scheduledSendAt)
  assert.equal(payload.request_delivery_receipt, true)
})

test('normalizeComposeDraft hydrates recipient arrays from legacy strings', () => {
  const draft = normalizeComposeDraft({
    to: 'a@example.com; b@example.com',
    cc: 'Name <c@example.com>',
    body: 'legacy',
  })

  assert.deepEqual(draft.toRecipients, ['a@example.com', 'b@example.com'])
  assert.deepEqual(draft.ccRecipients, ['c@example.com'])
  assert.equal(draft.to, 'a@example.com, b@example.com')
  assert.equal(draft.plainBody, 'legacy')
})

test('normalizeComposeDraft preserves forward metadata', () => {
  const draft = normalizeComposeDraft({
    to: 'a@example.com',
    forwardTargets: [{ uid: '123', mailbox: 'INBOX' }],
    forwardOptions: { subjectPrefix: 'Fwd:' },
  })

  assert.deepEqual(draft.forwardTargets, [{ uid: '123', mailbox: 'INBOX', from: '', subject: '', date: '' }])
  assert.deepEqual(draft.forwardOptions, { subjectPrefix: 'Fwd:', forwardStyle: 'copy' })
})

test('normalizeComposeDraft coerces numeric uids for forward/bulk reply', () => {
  const draft = normalizeComposeDraft({
    forwardTargets: [{ uid: 101, mailbox: 'INBOX' }, { uid: '102', mailbox: 'INBOX' }],
    bulkReplyTargets: [{ uid: 201, mailbox: 'INBOX', subject: 'Hello', address: 'a@example.com' }],
    replyContext: { uid: 301, mailbox: 'INBOX' },
  })

  assert.deepEqual(draft.forwardTargets, [
    { uid: '101', mailbox: 'INBOX', from: '', subject: '', date: '' },
    { uid: '102', mailbox: 'INBOX', from: '', subject: '', date: '' },
  ])
  assert.equal(draft.bulkReplyTargets[0].uid, '201')
  assert.equal(draft.replyContext.uid, '301')
})

test('normalizeComposeDraft preserves bulk reply metadata', () => {
  const draft = normalizeComposeDraft({
    bulkReplyTargets: [{ uid: '10', mailbox: 'INBOX', subject: 'Hello', address: 'a@example.com' }],
    bulkReplyOptions: { mode: 'reply_all', includeQuote: false },
  })

  assert.equal(draft.bulkReplyTargets.length, 1)
  assert.equal(draft.bulkReplyTargets[0].uid, '10')
  assert.equal(draft.bulkReplyOptions.mode, 'reply_all')
  assert.equal(draft.bulkReplyOptions.includeQuote, false)
})

test('recipient helpers dedupe and serialize values', () => {
  const recipients = normalizeComposeRecipients(['a@example.com', 'A@example.com', ' Name <b@example.com> '])
  assert.deepEqual(recipients, ['a@example.com', 'b@example.com'])
  assert.equal(composeRecipientsToString(recipients), 'a@example.com, b@example.com')
})

test('ensureHtmlDraftSeed seeds html only when html is empty', () => {
  const seeded = ensureHtmlDraftSeed({ plainBody: 'hello\nworld' })
  assert.equal(seeded.htmlBody, '<p>hello<br>world</p>')

  const preserved = ensureHtmlDraftSeed({ plainBody: 'ignored', htmlBody: '<p>kept</p>' })
  assert.equal(preserved.htmlBody, '<p>kept</p>')
})

test('parseComposeBody builds html payload with plain fallback and attachments', () => {
  const payload = parseComposeBody({
    from: 'sender@example.com',
    toRecipients: ['to@example.com'],
    ccRecipients: ['cc@example.com'],
    subject: 'Hello',
    format: 'html',
    htmlBody: '<p>Hello<script>alert(1)</script></p><img src="cid:test">',
    attachments: [
      {
        id: '1',
        name: 'image.png',
        mimeType: 'image/png',
        size: 10,
        base64: 'SGVsbG8=',
        disposition: 'inline',
        contentId: 'test',
        source: 'html-inline',
      },
    ],
  })

  assert.equal(payload.format, 'html')
  assert.equal(payload.from, 'sender@example.com')
  assert.deepEqual(payload.to, ['to@example.com'])
  assert.deepEqual(payload.cc, ['cc@example.com'])
  assert.equal(payload.body_html, '<p>Hello</p><img src="cid:test">')
  assert.equal(payload.attachments[0].content_id, 'test')
})

test('parseComposeBody rejects malformed recipients with precise message', () => {
  assert.throws(
    () => parseComposeBody({ toRecipients: ['foo@'], plainBody: 'x' }),
    /Invalid email address: "foo@"/,
  )
})

test('buildDraftSavePayload preserves draft id and serializes recipients', () => {
  const payload = buildDraftSavePayload({
    draftId: 'draft-1',
    toRecipients: ['a@example.com'],
    ccRecipients: ['cc@example.com'],
    plainBody: 'hello',
    scheduledSendAt: '2099-01-01T12:00:00Z',
    requestReadReceipt: true,
    requestDeliveryReceipt: true,
  }, 'from@example.com')

  assert.equal(payload.draft_id, 'draft-1')
  assert.deepEqual(payload.to, ['a@example.com'])
  assert.deepEqual(payload.cc, ['cc@example.com'])
  assert.equal(payload.from, 'from@example.com')
  assert.deepEqual(payload.draft_send_options, {
    scheduled_send_at: '2099-01-01T12:00:00Z',
    request_read_receipt: true,
    request_delivery_receipt: true,
  })
})

test('isComposeDraftDirty ignores empty mode-only changes and detects content', () => {
  assert.equal(isComposeDraftDirty({ format: 'html', htmlMode: 'preview' }), false)
  assert.equal(isComposeDraftDirty({ subject: 'Hello' }), true)
  assert.equal(isComposeDraftDirty({ attachments: [{ filename: 'a.txt', data_base64: 'QQ==' }] }), true)
})

test('isComposeDraftModified only prompts when draft differs from baseline', () => {
  const baseline = normalizeComposeDraft({
    draftId: 'draft-1',
    toRecipients: ['a@example.com'],
    subject: 'Hello',
    plainBody: 'Body',
    attachments: [{ filename: 'a.txt', data_base64: 'QQ==' }],
  })

  assert.equal(isComposeDraftModified(baseline, baseline), false)
  assert.equal(isComposeDraftModified({ ...baseline, htmlMode: 'preview' }, baseline), false)
  assert.equal(isComposeDraftModified({ ...baseline, subject: 'Changed' }, baseline), true)
})

test('isComposeDraftModified detects forward target changes', () => {
  const baseline = normalizeComposeDraft({
    forwardTargets: [{ uid: '101', mailbox: 'INBOX' }],
    forwardOptions: { subjectPrefix: 'Fwd:' },
  })

  assert.equal(isComposeDraftModified(baseline, baseline), false)
  assert.equal(
    isComposeDraftModified({ ...baseline, forwardTargets: [{ uid: '202', mailbox: 'INBOX' }] }, baseline),
    true,
  )
})

test('queueComposeSend queues bulk replies as separate send actions', async () => {
  const calls = []
  const ok = await queueComposeSend({
    draft: {
      format: 'plain',
      plainBody: 'Hello',
      bulkReplyTargets: [
        { uid: '1', mailbox: 'INBOX', subject: 'A', address: 'a@example.com', messageId: '<m1>' },
        { uid: '2', mailbox: 'INBOX', subject: 'B', address: 'b@example.com', messageId: '<m2>' },
      ],
      bulkReplyOptions: { mode: 'reply', includeQuote: false },
    },
    accountEmail: 'me@example.com',
    queueAction: async (...args) => { calls.push(args) },
    confirm: async () => true,
  })

  assert.equal(ok, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0][0], 'send')
})

test('queueComposeSend parses reply_all recipient strings for bulk replies', async () => {
  const calls = []
  const ok = await queueComposeSend({
    draft: {
      format: 'plain',
      plainBody: 'Hello',
      bulkReplyTargets: [
        {
          uid: '1',
          mailbox: 'INBOX',
          subject: 'A',
          address: 'sender@example.com',
          recipientTo: 'me@example.com; other@example.com',
          cc: 'Name <cc@example.com>\nCC2 <cc2@example.com>',
          messageId: '<m1>',
        },
      ],
      bulkReplyOptions: { mode: 'reply_all', includeQuote: false },
    },
    accountEmail: 'me@example.com',
    queueAction: async (...args) => { calls.push(args) },
    confirm: async () => true,
  })

  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  const payload = calls[0][2]
  assert.deepEqual(payload.to, ['sender@example.com', 'other@example.com'])
  assert.deepEqual(payload.cc, ['cc@example.com', 'cc2@example.com'])
})

test('normalizeComposeDraft preserves multiple forward targets', () => {
  const draft = normalizeComposeDraft({
    forwardTargets: [
      { uid: '1', mailbox: 'INBOX' },
      { uid: '2', mailbox: 'INBOX' },
    ],
  })

  assert.equal(draft.forwardTargets.length, 2)
  assert.equal(draft.forwardTargets[0].uid, '1')
  assert.equal(draft.forwardTargets[0].mailbox, 'INBOX')
})

test('recipient lists keep commas inside quoted display names and angle addresses', () => {
  assert.deepEqual(
    splitRecipientList('"Doe, Jr." <john@example.com>, jane@example.com; "Smith; Ann" <ann@example.com>'),
    ['"Doe, Jr." <john@example.com>', 'jane@example.com', '"Smith; Ann" <ann@example.com>'],
  )
  assert.deepEqual(splitRecipientList('"Esc \\"aped, name" <e@example.com>'), ['"Esc \\"aped, name" <e@example.com>'])
  // Unbalanced quotes must not swallow the rest of the list.
  assert.deepEqual(splitRecipientList('"Broken a@example.com, b@example.com'), ['"Broken a@example.com', 'b@example.com'])
  assert.deepEqual(
    normalizeComposeRecipients('"Doe, John" <john@example.com>, other@example.com, "DOE, JOHN" <John@Example.com>'),
    ['john@example.com', 'other@example.com'],
  )
})

test('reply-all to a header with a comma in a display name yields valid recipients', () => {
  const draft = normalizeComposeDraft({ to: '"Doe, John" <john@example.com>', cc: '"Roe, Rick" <rick@example.com>' })
  const payload = parseComposeBody({ ...draft, format: 'plain', plainBody: 'Hi', subject: 'Re: x' }, 'me@example.com')
  assert.deepEqual(payload.to, ['john@example.com'])
  assert.deepEqual(payload.cc, ['rick@example.com'])
})

test('recipient input waits for the address after a quoted display name', () => {
  assert.equal(shouldCommitRecipientDraft('a@example.com '), true)
  assert.equal(shouldCommitRecipientDraft('a@example.com,'), true)
  assert.equal(shouldCommitRecipientDraft('"Doe,'), false)
  assert.equal(shouldCommitRecipientDraft('"Doe, Jr." '), false)
  assert.equal(shouldCommitRecipientDraft('"Doe, Jr." <john@'), false)
  assert.equal(shouldCommitRecipientDraft('"Doe, Jr." <john@example.com> '), true)
  assert.equal(shouldCommitRecipientDraft('"Doe, Jr." <john@example.com>,'), true)
  assert.equal(shouldCommitRecipientDraft('a@example.com'), false)
})

test('bulk send confirmations are translated and preview the targets', async () => {
  const { createInstance } = await import('i18next')
  const { readFile } = await import('node:fs/promises')
  const tr = JSON.parse(await readFile(new URL('../locales/tr/translation.json', import.meta.url), 'utf8'))
  const i18n = createInstance()
  await i18n.init({ lng: 'tr', resources: { tr: { translation: tr } }, interpolation: { escapeValue: false } })
  const t = i18n.t.bind(i18n)

  const replies = Array.from({ length: 10 }, (_, index) => ({ address: index ? `p${index}@example.com` : '', subject: index === 1 ? '' : `S${index}` }))
  const reply = bulkSendConfirmMessage(t, { bulkReplyTargets: replies })
  const lines = reply.split('\n')
  assert.equal(lines[0], t('Send {{count}} separate replies?', { count: 10 }))
  assert.notEqual(lines[0], 'Send 10 separate replies?')
  assert.equal(lines[2], `- ${tr['Unknown sender']} :: S0`)
  assert.equal(lines[3], `- p1@example.com :: ${tr['(No Subject)']}`)
  assert.equal(lines.at(-1), t('…and {{count}} more', { count: 2 }))
  assert.equal(lines.length, 2 + 8 + 1)

  const forward = bulkSendConfirmMessage(t, { forwardTargets: [{ from: 'a@example.com', subject: 'A' }] }, { type: 'forward_many', count: 3 })
  assert.match(forward, new RegExp(`^${t('Send {{count}} separate forwards?', { count: 3 }).replace(/[?]/g, '\\?')}`))
  assert.match(forward, /- a@example\.com :: A$/)

  assert.equal(bulkSendConfirmMessage(t, {}, { type: 'forward_many', count: 1 }), '')
  assert.equal(bulkSendConfirmMessage(t, { bulkReplyTargets: [] }), '')
})

test('send-later presets offer tomorrow and next Monday at 08:00', () => {
  const wednesday = new Date(2026, 11, 23, 15, 30)
  const [tomorrow, monday] = sendLaterPresets(wednesday)
  assert.equal(tomorrow.key, 'tomorrow')
  assert.deepEqual([tomorrow.date.getDate(), tomorrow.date.getHours(), tomorrow.date.getMinutes()], [24, 8, 0])
  assert.equal(monday.key, 'monday')
  assert.deepEqual([monday.date.getDay(), monday.date.getDate(), monday.date.getHours()], [1, 28, 8])

  // On a Sunday, Monday morning is tomorrow morning: one choice, not two.
  const sunday = sendLaterPresets(new Date(2026, 11, 27, 20, 0))
  assert.deepEqual(sunday.map((preset) => preset.key), ['tomorrow'])
  // On a Monday, "Monday" means a week later.
  const [, nextMonday] = sendLaterPresets(new Date(2026, 11, 28, 9, 0))
  assert.equal(nextMonday.date.getDate(), 4)
})

test('compose titles translate their fallback labels but never the subject', () => {
  const tr = { 'New message': 'Yeni e-posta', Reply: 'Yanıtla', Forward: 'İlet' }
  const t = (label) => tr[label] ?? label
  assert.equal(getComposeTitle({}, t), 'Yeni e-posta')
  assert.equal(getComposeTitle({ subject: '  Reply  ' }, t), 'Reply')
  assert.equal(getComposeTitle({ bulkReplyTargets: [{}, {}] }, t), 'Yanıtla (2)')
  assert.equal(getComposeTitle({ forwardTargets: [{}] }, t), 'İlet')
  assert.equal(getComposeTitle({}), 'New message')
})
