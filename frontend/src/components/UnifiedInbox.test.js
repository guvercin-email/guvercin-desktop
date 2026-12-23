import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

register('../../scripts/jsx-loader.mjs', import.meta.url)

const {
  buildUnifiedActionRequest,
  normalizeUnifiedMailRow,
  unifiedRowCounterparty,
} = await import('./UnifiedInbox.jsx')
const {
  buildDetachedActionPayload,
  buildDetachedContentPaths,
  resolveDetachedMailIdentity,
} = await import('../pages/DetachedMailWindow.jsx')

test('UnifiedInbox preserves real account_id, mailbox, uid, and uid_validity for non-INBOX messages', () => {
  const row = normalizeUnifiedMailRow({
    accountId: 3,
    accountEmail: 'work@example.test',
    id: '108',
    mailbox: 'Sent',
    uid_validity: 19,
    subject: 'Quarterly report',
  })

  assert.equal(row.accountId, 3)
  assert.equal(row.account_id, 3)
  assert.equal(row.mailbox, 'Sent')
  assert.equal(row.folder, 'Sent')
  assert.equal(row.id, '108')
  assert.equal(row.uid, '108')
  assert.equal(row.uid_validity, 19)

  const starAction = buildUnifiedActionRequest(row, 'star')
  assert.deepEqual(starAction, {
    action_type: 'star',
    target_uid: '108',
    target_folder: 'Sent',
    uid_validity: 19,
    payload: {},
  })

  const moveAction = buildUnifiedActionRequest(row, 'trash', 'Trash')
  assert.deepEqual(moveAction, {
    action_type: 'move',
    target_uid: '108',
    target_folder: 'Sent',
    uid_validity: 19,
    payload: { destination: 'Trash' },
  })
})

test('UnifiedInbox rejects action requests missing real mailbox or uid_validity instead of defaulting to INBOX', () => {
  assert.equal(buildUnifiedActionRequest({ id: '108', uid_validity: 19 }, 'mark_read'), null)
  assert.equal(buildUnifiedActionRequest({ id: '108', mailbox: 'Sent', uid_validity: 0 }, 'mark_read'), null)
})

test('DetachedMailWindow preserves UnifiedInbox real folder even when window payload hardcodes mailbox INBOX', () => {
  const unifiedMail = normalizeUnifiedMailRow({
    accountId: 2,
    accountEmail: 'second@example.test',
    id: '42',
    mailbox: '[Gmail]/Sent Mail',
    uid_validity: 7,
    subject: 'Sent from second account',
  })

  // Mirrors DashboardPage.openUnifiedMessage passing mailbox: 'INBOX' alongside mail
  const identity = resolveDetachedMailIdentity({
    mail: unifiedMail,
    accountId: unifiedMail.accountId,
    accountEmail: unifiedMail.accountEmail,
    mailbox: 'INBOX',
    preferOffline: true,
  })

  assert.equal(identity.accountId, 2)
  assert.equal(identity.mailbox, '[Gmail]/Sent Mail')
  assert.equal(identity.uid, '42')
  assert.equal(identity.uidValidity, 7)

  const paths = buildDetachedContentPaths(identity, true)
  assert.deepEqual(paths, {
    primaryPath: '/api/offline/2/local-content/42?mailbox=%5BGmail%5D%2FSent+Mail&uid_validity=7',
    fallbackPath: '/api/mail/2/content/42?mailbox=%5BGmail%5D%2FSent+Mail&uid_validity=7',
  })

  const deletePayload = buildDetachedActionPayload(identity, 'delete')
  assert.deepEqual(deletePayload, {
    action_type: 'delete',
    target_uid: '42',
    target_folder: '[Gmail]/Sent Mail',
    uid_validity: 7,
    payload: {},
  })

  const movePayload = buildDetachedActionPayload(identity, 'move', { destination: 'Archive' })
  assert.deepEqual(movePayload, {
    action_type: 'move',
    target_uid: '42',
    target_folder: '[Gmail]/Sent Mail',
    uid_validity: 7,
    payload: { destination: 'Archive' },
  })
})

test('DetachedMailWindow falls back to data.mailbox for regular folder detaches and refuses empty mailbox mutations', () => {
  const regularIdentity = resolveDetachedMailIdentity({
    mail: { id: '15', uid_validity: 3 },
    accountId: 1,
    mailbox: 'Archive',
    preferOffline: false,
  })
  assert.equal(regularIdentity.mailbox, 'Archive')
  assert.equal(regularIdentity.uid, '15')
  assert.equal(regularIdentity.uidValidity, 3)

  const missingMailboxIdentity = resolveDetachedMailIdentity({
    mail: { id: '15', uid_validity: 3 },
    accountId: 1,
  })
  assert.equal(missingMailboxIdentity.mailbox, '')
  assert.equal(buildDetachedActionPayload(missingMailboxIdentity, 'delete'), null)
  assert.equal(buildDetachedContentPaths(missingMailboxIdentity, true), null)
})

test('UnifiedInbox clears refreshing state when going offline mid-refresh', async (t) => {
  const { JSDOM } = await import('jsdom')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { default: UnifiedInbox } = await import('./UnifiedInbox.jsx')

  const { window } = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const oldGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url, options = {}) => {
      if (String(url).includes('/api/auth/accounts')) {
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      }
      return new Response(JSON.stringify({ mails: [], nextCursor: null, unavailable: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })

  const rootEl = window.document.querySelector('#root')
  const root = createRoot(rootEl)
  t.after(() => {
    act(() => root.unmount())
    window.close()
    Object.assign(globalThis, oldGlobals)
  })

  await act(async () => {
    root.render(createElement(UnifiedInbox, { onOpen: () => {}, online: true }))
    await new Promise((r) => setTimeout(r, 10))
  })
  assert.match(rootEl.textContent, /Refreshing account mailboxes/)

  await act(async () => {
    root.render(createElement(UnifiedInbox, { onOpen: () => {}, online: false }))
    await new Promise((r) => setTimeout(r, 10))
  })
  assert.doesNotMatch(rootEl.textContent, /Refreshing account mailboxes/)
})

test('unified rows show the recipient for sent and drafts, the sender elsewhere', () => {
  const mail = {
    name: 'Me',
    address: 'me@example.com',
    recipient_to: '"Priya Raman" <priya@example.com>, bob@example.com',
  }
  assert.deepEqual(unifiedRowCounterparty(mail, 'inbox'), {
    name: 'Me', address: 'me@example.com', outgoing: false, others: 0,
  })
  assert.deepEqual(unifiedRowCounterparty(mail, 'sent'), {
    name: 'Priya Raman', address: 'priya@example.com', outgoing: true, others: 1,
  })
  assert.deepEqual(unifiedRowCounterparty({ recipient_to: 'bob@example.com' }, 'drafts'), {
    name: 'bob@example.com', address: 'bob@example.com', outgoing: true, others: 0,
  })
  assert.equal(unifiedRowCounterparty({ name: 'Me', recipient_to: '' }, 'drafts').outgoing, false)
})
