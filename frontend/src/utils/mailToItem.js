import { emptyEvent, formatIsoLocalDateTime, parseIsoLocal } from './calendarApi.js'
import { emptyTask } from './todoApi.js'

const text = (value) => typeof value === 'string' ? value.trim() : ''
const identity = (value) => value

function messageText(html) {
  if (!html || typeof document === 'undefined') return ''
  // Template contents stay inert while extracting text from the message.
  const template = document.createElement('template')
  template.innerHTML = html
  template.content.querySelectorAll('script, style').forEach((node) => node.remove())
  template.content.querySelectorAll('br').forEach((node) => node.replaceWith('\n'))
  template.content.querySelectorAll('p, div, li, tr, blockquote').forEach((node) => node.append('\n'))
  return text(template.content.textContent).replace(/\n{3,}/g, '\n\n')
}

function mailDetails(email, t) {
  const metadata = [
    [t('From:'), email.from],
    [t('Date:'), email.date],
    [t('Message ID:'), email.messageId],
  ].flatMap(([label, value]) => text(value) ? [`${label} ${text(value)}`] : [])
  const body = text(email.body) || messageText(email.htmlBody) || text(email.snippet)
  return {
    title: text(email.subject) || t('(No Subject)'),
    details: [metadata.join('\n'), body].filter(Boolean).join('\n\n'),
  }
}

export function mailToTask(email, { t = identity } = {}) {
  const { title, details } = mailDetails(email, t)
  return { ...emptyTask(), title, notes: details }
}

export function mailToEvent(email, { now = new Date(), t = identity } = {}) {
  const { title, details } = mailDetails(email, t)
  const start = new Date(now)
  start.setMinutes(0, 0, 0)
  start.setHours(start.getHours() + 1)
  const end = new Date(start)
  end.setHours(end.getHours() + 1)

  return {
    ...emptyEvent(),
    title,
    description: details,
    start: formatIsoLocalDateTime(start),
    end: formatIsoLocalDateTime(end),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  }
}

// Local AI suggestions keep the mail's own wording. A hint such as "by Friday"
// goes into the notes and is never turned into a date.
export function suggestionToTask(email, task, { t = identity } = {}) {
  const body = [
    task.assignee_hint && `${t('Assignee')}: ${task.assignee_hint}`,
    task.due_hint && `${t('Due date')}: ${task.due_hint}`,
    task.quote_snippet,
  ].filter(Boolean).join('\n')
  return mailToTask({ ...email, subject: task.title, body }, { t })
}

// The start is the editor's usual placeholder, so the result needs a review.
export function suggestionToEvent(email, event, { now = new Date(), t = identity } = {}) {
  const body = [
    event.date_hint || t('Time not specified'),
    event.participants.length > 0 && `${t('Attendees')}: ${event.participants.join(', ')}`,
  ].filter(Boolean).join('\n')
  const card = mailToEvent({ ...email, subject: event.title, body }, { now, t })
  if (event.duration_minutes) {
    const end = parseIsoLocal(card.start)
    end.setMinutes(end.getMinutes() + event.duration_minutes)
    card.end = formatIsoLocalDateTime(end)
  }
  return card
}
