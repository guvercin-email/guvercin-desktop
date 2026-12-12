import { emptyEvent, formatIsoLocalDateTime } from './calendarApi.js'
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
