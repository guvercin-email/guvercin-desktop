import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  PRIVATE_NOTE_LIMIT,
  clearAccountPrivateNotes,
  deletePrivateNote,
  getPrivateNote,
  listOrphanedPrivateNotes,
  listPrivateNotes,
  privateNoteKey,
  purgeOrphanedPrivateNotes,
  savePrivateNote,
  searchPrivateNotes,
} from './privateNotes.js'

const source = Object.freeze({ accountId: 12, mailbox: 'INBOX', uid: '42', uidValidity: 8 })
const other = { ...source, accountId: 123 }
const replacement = { ...source, uidValidity: 9 }

afterEach(() => {
  clearAccountPrivateNotes(source.accountId)
  clearAccountPrivateNotes(other.accountId)
})

test('the only key is the canonical four-part message identity', () => {
  const mail = Object.freeze({ ...source, subject: 'Offer', message_id: '<thread>', references: ['<parent>'] })
  const note = savePrivateNote(mail, 'counteroffer')
  assert.equal(privateNoteKey(mail), '["12","INBOX","42",8]')
  assert.equal(getPrivateNote({ account_id: '12', mailbox: 'inbox', uid: 42, uid_validity: '8' }), note)
  assert.deepEqual(Object.keys(note), ['accountId', 'mailbox', 'uid', 'uidValidity'])
  assert.equal(note.text, 'counteroffer')
  assert.ok(Object.isFrozen(note))
  assert.ok(!JSON.stringify([mail, note, { ...note }]).includes('counteroffer'))
  for (const change of [other, replacement, { uid: '43' }, { mailbox: 'Archive' }]) {
    const different = { ...mail, ...change }
    assert.equal(getPrivateNote(different), null)
    assert.equal(deletePrivateNote(different), false)
  }
  assert.equal(getPrivateNote(source), note)
})

test('folder case, whitespace, punctuation and embedded separators remain distinct', () => {
  const boxes = ['Work', 'work', ' Work ', 'Work,"Çalışma"/a:b', 'Work,"Çalışma"/a']
  for (const mailbox of boxes) savePrivateNote({ ...source, mailbox }, mailbox)
  assert.deepEqual(listPrivateNotes(12).map(note => note.text), boxes)
  assert.notEqual(privateNoteKey({ ...source, accountId: 'x:y', mailbox: 'z' }),
    privateNoteKey({ ...source, accountId: 'x', mailbox: 'y:z' }))
})

test('missing, malformed or conflicting identities cannot read, overwrite or delete', () => {
  const note = savePrivateNote(source, 'preserved')
  const invalidNumbers = [undefined, null, '', ' ', '0', 0, -1, 1.5, '08', '8e0', true, [], {}, NaN, Infinity, 2 ** 32]
  const changes = [
    ...invalidNumbers.flatMap(value => [{ uid: value }, { uidValidity: value }]),
    ...[undefined, null, '', ' ', '0', 0, -1, true, {}, []].map(accountId => ({ accountId })),
    ...[undefined, null, '', ' ', 5, 'a\0b'].map(mailbox => ({ mailbox })),
    { uid: undefined, id: '42', message_id: '42' },
    { accountId: null, account_id: 12 }, { uidValidity: null, uid_validity: 8 },
    { account_id: 123 }, { uid_validity: 9 }, { currentUidValidity: null }, { currentUidValidity: 9 },
  ]
  for (const change of changes) {
    const invalid = { ...source, ...change }
    assert.equal(privateNoteKey(invalid), null)
    assert.equal(getPrivateNote(invalid), null)
    assert.throws(() => savePrivateNote(invalid, 'overwrite'), TypeError)
    assert.equal(deletePrivateNote(invalid), false)
  }
  assert.equal(getPrivateNote({ ...source, currentUidValidity: 8 }), note)
  assert.equal(listPrivateNotes(12).length, 1)
})

test('text limit counts Unicode code points and invalid updates keep the saved text', () => {
  const text = '🕊'.repeat(PRIVATE_NOTE_LIMIT)
  const note = savePrivateNote(source, text)
  for (const invalid of ['', ' \n\t', null, {}, 123, 'secret\0tail', text + '!', 'a'.repeat(4001)]) {
    assert.throws(() => savePrivateNote(source, invalid), RangeError)
    assert.equal(getPrivateNote(source), note)
  }
  const updated = savePrivateNote(source, '  keep\nspacing  ')
  assert.equal(updated.text, '  keep\nspacing  ')
  assert.equal(listPrivateNotes('12').length, 1)
  assert.equal(deletePrivateNote(source), true)
  assert.equal(deletePrivateNote(source), false)
  assert.equal(getPrivateNote(source), null)
})

test('concurrent creation, stale updates and deletes cannot clobber newer edits', () => {
  const first = savePrivateNote(source, 'original', null)
  assert.equal(savePrivateNote(source, 'second creation', null), null)
  const next = savePrivateNote(source, 'updated', first)
  assert.equal(savePrivateNote(source, 'old edit', first), null)
  assert.equal(deletePrivateNote(source, first), false)
  assert.equal(deletePrivateNote(source, next), true)
  const recreated = savePrivateNote(source, 'updated', null)
  assert.equal(deletePrivateNote(source, next), false)
  assert.equal(getPrivateNote(source), recreated)
})

test('local search and account deletion cover all generations and only that account', () => {
  const first = savePrivateNote(source, 'Kırmızı çizgi [20]')
  const second = savePrivateNote(replacement, 'Offer')
  const unrelated = savePrivateNote(other, 'Kırmızı çizgi')
  assert.deepEqual(searchPrivateNotes('12', ' KIRMIZI cizgi '), [first])
  assert.deepEqual(searchPrivateNotes(12, '[20]'), [first])
  assert.deepEqual(searchPrivateNotes(12, 'inbox'), [])
  assert.deepEqual(searchPrivateNotes(12, ''), [first, second])
  assert.deepEqual(listPrivateNotes(undefined), [])
  assert.equal(clearAccountPrivateNotes(null), 0)
  assert.equal(clearAccountPrivateNotes('12'), 2)
  assert.deepEqual(listPrivateNotes(12), [])
  assert.equal(getPrivateNote(other), unrelated)
})

test('lost messages and recycled UIDs are discoverable without reattaching or deleting notes', () => {
  const old = savePrivateNote(source, 'private')
  const current = savePrivateNote(replacement, 'new')
  const lost = savePrivateNote({ ...source, mailbox: 'Archive' }, 'lost')
  const separate = savePrivateNote(other, 'other account')
  const lookup = identity => {
    assert.deepEqual(Object.keys(identity), ['accountId', 'mailbox', 'uid'])
    assert.equal(identity.accountId, '12')
    assert.equal(identity.uid, '42')
    return identity.mailbox === 'Archive' ? null : '9'
  }
  assert.deepEqual(listOrphanedPrivateNotes(12, lookup), [old, lost])
  assert.equal(getPrivateNote(source), old)
  assert.equal(deletePrivateNote(lost, lost), true)
  assert.equal(purgeOrphanedPrivateNotes(12, lookup), 1)
  assert.equal(purgeOrphanedPrivateNotes(12, lookup), 0)
  assert.deepEqual(listPrivateNotes(12), [current])
  assert.equal(getPrivateNote(other), separate)
})

test('uncertain or failed source lookups and edits during a scan cannot cause data loss', () => {
  savePrivateNote(source, 'one')
  savePrivateNote({ ...source, uid: 43 }, 'two')
  for (const value of [0, undefined, 'unknown', false, Promise.resolve(null)]) {
    assert.equal(purgeOrphanedPrivateNotes(12, () => value), 0)
  }
  assert.throws(() => purgeOrphanedPrivateNotes(12, ({ uid }) => {
    if (uid === '42') return null
    throw new Error('Incomplete index')
  }), /Incomplete index/)
  assert.equal(listPrivateNotes(12).length, 2)
  assert.equal(purgeOrphanedPrivateNotes(12, ({ uid }) => {
    if (uid === '42') return null
    savePrivateNote(source, 'revised')
    return 8
  }), 0)
  assert.equal(getPrivateNote(source).text, 'revised')
})
