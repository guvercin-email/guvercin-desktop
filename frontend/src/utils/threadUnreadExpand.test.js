import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeThread, threadStateKey, unreadMessageKeys } from './threadApi.js'

const thread = (uidValidity = 11) => normalizeThread({
  anchor: { mailbox: 'INBOX', uid: '2' },
  messages: [
    { mailbox: 'INBOX', uid: '1', uid_validity: uidValidity, date_ms: 1, is_unread: false },
    { mailbox: 'INBOX', uid: '2', uid_validity: uidValidity, date_ms: 2, is_unread: true, is_anchor: true },
    { mailbox: 'Sent', uid: '3', uid_validity: 5, date_ms: 3, is_unread: false },
  ],
})

test('Q07 unread keys leave read, anchor-less and newest messages closed', () => {
  assert.deepEqual([...unreadMessageKeys(thread().messages)], ['INBOX\u00002'])
  assert.equal(unreadMessageKeys([]).size, 0)
})

test('Q07 the expansion state key changes with the UIDVALIDITY generation', () => {
  const a = thread(11)
  const b = thread(12)
  assert.equal(threadStateKey(1, a), threadStateKey(1, thread(11)))
  assert.notEqual(threadStateKey(1, a), threadStateKey(1, b))
  assert.notEqual(threadStateKey(1, a), threadStateKey(2, a))
  assert.doesNotThrow(() => threadStateKey(null, null))
})
