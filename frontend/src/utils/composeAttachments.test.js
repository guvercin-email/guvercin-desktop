import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTACHMENT_LIMIT,
  attachmentBytes,
  attachmentSize,
  checkAttachmentTotal,
  createAttachmentReservations,
  dragHasFiles,
  formatAttachmentSize,
  isComposeSendShortcut,
} from './composeAttachments.js'

const MiB = 1024 * 1024

test('the attachment limit is the common 20 MiB SMTP cap', () => {
  assert.equal(ATTACHMENT_LIMIT, 20 * MiB)
})

test('attachmentSize uses the larger of the stated size and the decoded base64', () => {
  assert.equal(attachmentSize({ size: 10 }), 10)
  assert.equal(attachmentSize({ base64: 'aGVsbG8=' }), 5)
  assert.equal(attachmentSize({ base64: 'aGk=' , size: 1 }), 2)
  assert.equal(attachmentSize({ base64: 'aGVsbG8gd29ybGQ=', size: 999 }), 999)
  assert.equal(attachmentSize(null), 0)
  assert.equal(attachmentSize({ size: -4 }), 0)
})

test('attachmentBytes sums every attachment and tolerates bad input', () => {
  assert.equal(attachmentBytes([{ size: 3 }, { base64: 'aGVsbG8=' }]), 8)
  assert.equal(attachmentBytes([]), 0)
  assert.equal(attachmentBytes(undefined), 0)
  assert.equal(attachmentBytes('nope'), 0)
})

test('checkAttachmentTotal warns only once the total passes 20 MiB', () => {
  const under = checkAttachmentTotal(10 * MiB, 10 * MiB)
  assert.equal(under.total, 20 * MiB)
  assert.equal(under.exceeds, false, 'exactly at the limit is still allowed')
  assert.equal(under.nearLimit, true)

  const over = checkAttachmentTotal(20 * MiB, 1)
  assert.equal(over.exceeds, true)
  assert.equal(over.nearLimit, false)

  const small = checkAttachmentTotal(MiB)
  assert.equal(small.exceeds, false)
  assert.equal(small.nearLimit, false)
  assert.ok(Math.abs(small.ratio - 0.05) < 1e-9)
})

test('checkAttachmentTotal treats junk numbers as zero and honours a custom limit', () => {
  assert.equal(checkAttachmentTotal(undefined, NaN).total, 0)
  assert.equal(checkAttachmentTotal(-5, -5).total, 0)
  assert.equal(checkAttachmentTotal(6, 0, 5).exceeds, true)
})

test('formatAttachmentSize renders binary units', () => {
  assert.equal(formatAttachmentSize(0), '0 B')
  assert.equal(formatAttachmentSize(512), '512 B')
  assert.equal(formatAttachmentSize(1536), '1.5 KB')
  assert.equal(formatAttachmentSize(20 * MiB), '20 MB')
  assert.equal(formatAttachmentSize(250 * MiB), '250 MB')
  assert.equal(formatAttachmentSize(3 * 1024 * MiB), '3 GB')
  assert.equal(formatAttachmentSize(1536, 'tr'), '1,5 KB')
})

test('dragHasFiles only reacts to OS file drags', () => {
  assert.equal(dragHasFiles({ types: ['Files'] }), true)
  assert.equal(dragHasFiles({ types: ['text/plain'] }), false)
  assert.equal(dragHasFiles({ types: { contains: (type) => type === 'Files' } }), true)
  assert.equal(dragHasFiles(null), false)
  assert.equal(dragHasFiles({}), false)
})

test('isComposeSendShortcut accepts Cmd+Enter and Ctrl+Enter only', () => {
  assert.equal(isComposeSendShortcut({ key: 'Enter', metaKey: true }), true)
  assert.equal(isComposeSendShortcut({ key: 'Enter', ctrlKey: true }), true)
  assert.equal(isComposeSendShortcut({ key: 'Enter' }), false)
  assert.equal(isComposeSendShortcut({ key: 'Enter', ctrlKey: true, shiftKey: true }), false)
  assert.equal(isComposeSendShortcut({ key: 'Enter', metaKey: true, altKey: true }), false)
  assert.equal(isComposeSendShortcut({ key: 'Enter', metaKey: true, isComposing: true }), false, 'IME confirm')
  assert.equal(isComposeSendShortcut({ key: 'Enter', ctrlKey: true, repeat: true }), false)
  assert.equal(isComposeSendShortcut({ key: 'a', ctrlKey: true }), false)
  assert.equal(isComposeSendShortcut(null), false)
})

test('files still being read count against the attachment limit', () => {
  const MiB = 1024 * 1024
  const reservations = createAttachmentReservations()
  // Two quick picks of 12 MiB each: each fits on its own, not together.
  const first = reservations.reserve(0, 12 * MiB)
  assert.equal(typeof first, 'function')
  assert.equal(reservations.pendingBytes, 12 * MiB)
  assert.equal(reservations.reserve(0, 12 * MiB), null)
  assert.equal(typeof reservations.reserve(0, 8 * MiB), 'function')
  assert.equal(reservations.pendingBytes, 20 * MiB)

  first()
  first()
  assert.equal(reservations.pendingBytes, 8 * MiB)
  // Once the first file is in the draft its bytes are counted there instead.
  assert.equal(reservations.reserve(12 * MiB, 1), null)
  assert.equal(typeof reservations.reserve(4 * MiB, 8 * MiB), 'function')
})
