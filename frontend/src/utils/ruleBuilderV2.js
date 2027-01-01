import { parseComposeRecipients } from './compose.js'

// A rule has { name, logic: 'AND' | 'OR', conditions, actions }. Text conditions
// use { field, operator, value }. Attachment values are booleans and size is a
// strict lower bound in MB. Actions use the editor's { type, folder? / label? }.
export const RULE_FIELDS = {
  from: 'From',
  to: 'To',
  subject: 'Subject',
  domain: 'Sender domain',
  has_attachment: 'Has attachment',
  larger_than_mb: 'Larger than (MB)',
}

export const TEXT_OPERATORS = {
  contains: 'contains',
  equals: 'equals',
  starts_with: 'starts with',
  ends_with: 'ends with',
  not_contains: 'does not contain',
}

export const RULE_ACTIONS = [
  { type: 'move_to_folder', label: 'Move to folder', field: 'folder' },
  { type: 'add_label', label: 'Add label', field: 'label' },
  { type: 'mark_read', label: 'Mark as read' },
  { type: 'star', label: 'Star' },
  { type: 'archive', label: 'Archive' },
  { type: 'skip_inbox', label: 'Skip inbox' },
]

const SAMPLE_LIMIT = 5
const MB = 1024 * 1024
const text = (value) => typeof value === 'string' ? value.trim() : ''

function sender(mail) {
  const from = mail.address || mail.sender_address || mail.from || mail.sender
  return text(from?.address ?? from)
}

function senderAddress(mail) {
  const from = sender(mail)
  return from.match(/<([^<>]+)>/)?.[1] ?? from
}

function textValues(mail, field) {
  switch (field) {
    case 'subject': return [text(mail.subject)]
    case 'to': {
      const to = mail.recipient_to ?? mail.to
      return parseComposeRecipients(Array.isArray(to) ? to.map((item) => text(item?.address ?? item)) : text(to))
    }
    case 'from': return [senderAddress(mail), text(mail.name ?? mail.from?.name ?? mail.sender_name)]
    case 'domain': return [senderAddress(mail).match(/^[^@\s]+@([^@\s]+)$/)?.[1] ?? '']
  }
}

function hasAttachment(mail) {
  // List previews may only have a MIME type. Use the dashboard's fallback
  // when the cache has neither an explicit flag nor the attachment list.
  return mail.has_attachments ?? mail.has_attachment ?? mail.hasAttachments
    ?? (Array.isArray(mail.attachments)
      ? mail.attachments.length > 0
      : text(mail.content_type).toLowerCase().startsWith('multipart/mixed'))
}

function isValidCondition(condition) {
  const { field, operator, value } = condition ?? {}
  if (field === 'has_attachment') {
    return (operator === undefined || operator === 'equals') && typeof value === 'boolean'
  }
  if (field === 'larger_than_mb') {
    return operator === undefined && (typeof value === 'number' || text(value) !== '')
      && Number.isFinite(Number(value) * MB) && Number(value) > 0
  }
  return typeof field === 'string' && typeof operator === 'string'
    && Object.hasOwn(RULE_FIELDS, field) && Object.hasOwn(TEXT_OPERATORS, operator)
    && text(value) !== ''
}

function isValidAction(action) {
  const info = RULE_ACTIONS.find(({ type }) => type === action?.type)
  return Boolean(info && (!info.field || text(action[info.field])))
}

function validGroup(rule) {
  const { logic = 'AND', conditions } = rule ?? {}
  return (logic === 'AND' || logic === 'OR') && Array.isArray(conditions)
    && conditions.length > 0 && Array.from(conditions).every(isValidCondition)
}

// Never silently drop an unfinished row, which could broaden an AND rule.
export function validateRule(rule) {
  const errors = []
  if (!text(rule?.name)) errors.push('Enter a rule name.')
  if (!validGroup(rule)) errors.push('Complete all conditions.')
  if (!Array.isArray(rule?.actions) || !rule.actions.length) {
    errors.push('Choose at least one action.')
  } else if (!Array.from(rule.actions).every(isValidAction)) {
    errors.push('Complete all actions.')
  }
  return { valid: errors.length === 0, errors }
}

function compileCondition({ field, operator, value }) {
  if (field === 'has_attachment') return (mail) => hasAttachment(mail) === value
  if (field === 'larger_than_mb') {
    const bytes = Number(value) * MB
    return (mail) => {
      const size = mail.size ?? mail.size_bytes ?? mail.estimated_bytes
      return Number.isFinite(size) && size > bytes
    }
  }

  const needle = text(value).toLowerCase()
  function matches(candidate) {
    const actual = candidate.toLowerCase()
    switch (operator) {
      case 'equals': return actual === needle
      case 'starts_with': return actual.startsWith(needle)
      case 'ends_with': return actual.endsWith(needle)
      default: return actual.includes(needle)
    }
  }
  return (mail) => {
    const found = textValues(mail, field).some(matches)
    // A negative recipient test must exclude the address across the entire list.
    return operator === 'not_contains' ? !found : found
  }
}

function compileGroup(rule) {
  if (!validGroup(rule)) return null
  const predicates = rule.conditions.map(compileCondition)
  return (mail) => Boolean(mail && typeof mail === 'object' && (rule.logic === 'OR'
    ? predicates.some((matches) => matches(mail))
    : predicates.every((matches) => matches(mail))))
}

export function evaluateRule(rule, mail) {
  return compileGroup(rule)?.(mail) ?? false
}

// Preview depends only on conditions, so it works before naming the rule or
// selecting actions. Count every match, copying only a few display fields.
export function dryRunRule(rule, cachedMails) {
  const result = { matchCount: 0, sampleMatches: [] }
  const matches = compileGroup(rule)
  if (!matches || !Array.isArray(cachedMails)) return result

  for (const mail of cachedMails) {
    if (!matches(mail)) continue
    result.matchCount++
    if (result.sampleMatches.length < SAMPLE_LIMIT) {
      result.sampleMatches.push({
        id: mail.id ?? mail.uid,
        subject: text(mail.subject),
        sender: sender(mail) || text(mail.name),
      })
    }
  }
  return result
}
