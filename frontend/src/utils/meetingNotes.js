import { emptyTask } from './todoApi.js'

const MAX_ITEMS = 200
const MAX_BYTES = 64 * 1024

function validId(value) {
  return (typeof value === 'string' && value.trim() !== '') || Number.isSafeInteger(value)
}

// Accept a calendar card or CalendarSection's EventInstance. Moving one
// occurrence changes card.start and startMs, but leaves instanceKey intact.
function eventReference(event) {
  const card = event?.card ?? event
  const calendarId = event?.calendarId ?? card?.calendarId
  const uid = card?.uid
  if (!validId(calendarId) || typeof uid !== 'string' || !uid.trim()) return null

  let occurrenceStart = event.occurrenceStart ?? null
  if (occurrenceStart == null && event.isRecurring) {
    const original = /@(-?\d+)$/.exec(event.instanceKey)?.[1]
    if (!original) return null
    occurrenceStart = Number(original)
  }
  if (occurrenceStart != null && !validId(occurrenceStart)) return null
  return { calendarId, uid, occurrenceStart }
}

export function meetingNoteKey(accountId, event) {
  const ref = eventReference(event)
  if (!validId(accountId) || Number(accountId) <= 0 || !ref) return null
  const { calendarId, uid, occurrenceStart } = ref
  // Tuple encoding keeps separators inside opaque UIDs unambiguous.
  return 'guvercin.meetingNote.v1.' + JSON.stringify([
    String(accountId), String(calendarId), uid, occurrenceStart == null ? null : String(occurrenceStart),
  ])
}

// Project only note fields in both directions. Never attach a note to the
// calendar card, which is also used to construct invitations.
function cleanNote({ agenda = '', decisions = '', actionItems = [] }) {
  if (typeof agenda !== 'string' || typeof decisions !== 'string' || !Array.isArray(actionItems)) {
    throw new TypeError('Invalid meeting note')
  }
  if (actionItems.length > MAX_ITEMS) throw new RangeError('Too many action items')
  const ids = new Set()
  const items = actionItems.map(({ id, text, done = false, linkedTaskId = null }) => {
    if (!validId(id) || ids.has(String(id)) || typeof text !== 'string' || !text.trim()
      || typeof done !== 'boolean' || (linkedTaskId != null && !validId(linkedTaskId))) {
      throw new TypeError('Invalid action item')
    }
    ids.add(String(id))
    return { id, text: text.trim(), done, linkedTaskId }
  })
  const content = agenda + decisions + items.map(item => item.text).join('')
  if (new TextEncoder().encode(content).length > MAX_BYTES) throw new RangeError('Meeting note too large')
  return { agenda, decisions, actionItems: items }
}

// A missing record is editable. An unidentified event, unreadable record or
// blocked storage is not, so a failed read cannot silently erase task links.
export function loadMeetingNote(accountId, event, storage) {
  const key = meetingNoteKey(accountId, event)
  if (!key) return null
  try {
    const raw = (storage ?? localStorage).getItem(key)
    if (raw === null) return cleanNote({})
    const note = JSON.parse(raw)
    if (!note || typeof note !== 'object' || Array.isArray(note)) return null
    return cleanNote(note)
  } catch {
    return null
  }
}

export function saveMeetingNote(accountId, event, note, storage = localStorage) {
  const key = meetingNoteKey(accountId, event)
  if (!key) throw new TypeError('Missing meeting identity')
  const clean = cleanNote(note)
  if (!clean.agenda && !clean.decisions && !clean.actionItems.length) storage.removeItem(key)
  else storage.setItem(key, JSON.stringify(clean))
  return clean
}

function meetingDay(event) {
  const start = (event?.card ?? event)?.start || (event?.startMs ?? event?.occurrenceStart)
  // Calendar and Todo use the same local wall clock. Avoid UTC conversions.
  if (Number.isSafeInteger(start)) {
    const date = new Date(start)
    return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : ''
  }
  const day = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(start)?.[1]
  if (!day || !Number.isFinite(Date.parse(day))) return ''
  return new Date(day).toISOString().slice(0, 10) === day ? day : ''
}

export function buildTaskFromActionItem(event, item) {
  const sourceEvent = eventReference(event)
  if (!sourceEvent || item?.linkedTaskId != null || typeof item?.text !== 'string' || !item.text.trim()) return null
  return {
    ...emptyTask(),
    title: item.text.trim(),
    completed: item.done === true,
    due: meetingDay(event),
    sourceEvent,
  }
}

// Notes are plain text. Preserve line breaks without letting pasted markup
// inject links, images or extra headings into the exported checklist.
function markdownText(text) {
  return text.trim().replace(/\r\n?/g, '\n')
    .replace(/[\\`*_~[\]<>#|]/g, '\\$&')
    .replace(/^([ \t]*)([-+])(?=\s)/gm, '$1\\$2')
    .replace(/^([ \t]*\d+)([.)])(?=\s)/gm, '$1\\$2')
}

export function exportMeetingNoteMarkdown(event, note, t = key => key) {
  const title = (event?.card ?? event)?.title || ''
  const heading = markdownText(title).replace(/\n/g, ' ') || t('Meeting notes')
  const sections = ['# ' + heading, meetingDay(event)]
  if (note.agenda?.trim()) sections.push('## ' + t('Agenda', { context: 'meeting' }), markdownText(note.agenda))
  if (note.decisions?.trim()) sections.push('## ' + t('Decisions'), markdownText(note.decisions))
  if (note.actionItems?.length) {
    sections.push('## ' + t('Action Items'), note.actionItems.map(item =>
      '- [' + (item.done ? 'x' : ' ') + '] ' + markdownText(item.text).replace(/\n/g, ' '),
    ).join('\n'))
  }
  return sections.filter(Boolean).join('\n\n')
}
