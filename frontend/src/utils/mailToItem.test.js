import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { mailToEvent, mailToTask } from './mailToItem.js'

const email = {
  subject: ' Plan the release ',
  from: 'Jane <jane@example.test>',
  date: '2026-12-12T11:15:00+03:00',
  snippet: 'Short preview',
  body: 'Review the notes.\nSend the update.',
  messageId: '<release@example.test>',
}
const details = 'From: Jane <jane@example.test>\nDate: 2026-12-12T11:15:00+03:00\nMessage ID: <release@example.test>\n\nReview the notes.\nSend the update.'

test('creates an unscheduled task with the message body and source details', () => {
  assert.deepEqual(mailToTask(email), {
    uid: '', listId: null, title: 'Plan the release', notes: details,
    due: '', hasDueTime: false, priority: 'none', completed: false, starred: false, subtasks: [],
  })
})

test('creates a one-hour local event without adding the sender as an attendee', () => {
  const now = new Date(2026, 11, 31, 23, 42)
  const event = mailToEvent(email, { now })
  assert.equal(event.title, 'Plan the release')
  assert.equal(event.description, details)
  assert.equal(event.start, '2027-01-01T00:00')
  assert.equal(event.end, '2027-01-01T01:00')
  assert.equal(event.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  assert.equal(event.calendarId, null)
  assert.equal(event.allDay, false)
  assert.deepEqual(event.attendees, [])
  assert.equal(now.getMinutes(), 42)
})

test('uses the snippet when there is no body and supports a localized fallback title', () => {
  const task = mailToTask({ subject: ' ', snippet: ' Preview ' }, { t: () => 'Konu yok' })
  assert.equal(task.title, 'Konu yok')
  assert.equal(task.notes, 'Preview')
  assert.equal(mailToTask({}).notes, '')
})

test('uses inert HTML as a text fallback and omits scripts and styles', (t) => {
  const dom = new JSDOM()
  const previousDocument = globalThis.document
  globalThis.document = dom.window.document
  t.after(() => {
    globalThis.document = previousDocument
    dom.window.close()
  })
  const task = mailToTask({
    htmlBody: '<p>First &amp; second<br>Next line</p><script>ignore</script><style>ignore</style>',
    snippet: 'Preview',
  })
  assert.equal(task.notes, 'First & second\nNext line')
})
