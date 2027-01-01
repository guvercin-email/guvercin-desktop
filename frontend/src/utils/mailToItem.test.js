import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { mailToEvent, mailToTask, suggestionToEvent, suggestionToTask } from './mailToItem.js'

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

const source = 'From: Jane <jane@example.test>\nDate: 2026-12-12T11:15:00+03:00\nMessage ID: <release@example.test>\n\n'

test('keeps the hints and quote of a suggested task without inferring a due date', () => {
  const task = suggestionToTask(email, {
    title: 'Send the update', assignee_hint: 'Jane', due_hint: 'by Friday', quote_snippet: 'Send the update.',
  })
  assert.equal(task.title, 'Send the update')
  assert.equal(task.notes, `${source}Assignee: Jane\nDue date: by Friday\nSend the update.`)
  assert.equal(task.due, '')
  const bare = suggestionToTask(email, { title: 'A', assignee_hint: null, due_hint: null, quote_snippet: 'Q' })
  assert.equal(bare.notes, `${source}Q`)
})

test('uses only the stated duration of a suggested meeting and keeps its time as text', () => {
  const now = new Date(2026, 11, 31, 22, 42)
  const meeting = { title: 'Review', date_hint: 'Thursday at 10:00 CET', duration_minutes: 90, participants: ['Ada', 'Jin'] }
  const event = suggestionToEvent(email, meeting, { now })
  assert.equal(event.title, 'Review')
  assert.equal(event.description, `${source}Thursday at 10:00 CET\nAttendees: Ada, Jin`)
  assert.equal(event.start, '2026-12-31T23:00')
  assert.equal(event.end, '2027-01-01T00:30')
  assert.deepEqual(event.attendees, [])
  const open = suggestionToEvent(email, { ...meeting, date_hint: null, duration_minutes: null, participants: [] }, { now })
  assert.equal(open.description, `${source}Time not specified`)
  assert.equal(open.end, '2027-01-01T00:00')
})
