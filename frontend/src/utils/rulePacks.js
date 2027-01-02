// The format tag includes the version. The wire format carries neither local
// record metadata nor the enabled state. Only validateRulePack produces DTOs.
export const RULE_PACK_FORMAT = 'guvercin-pack-v1'
export const MAX_PACK_BYTES = 256 * 1024
const encoder = new TextEncoder()

function check(condition) {
  // Never reflect a potentially private field or parser diagnostic in an error.
  if (!condition) throw new TypeError('Invalid rule pack')
}

function checkSize(json) {
  check(typeof json === 'string')
  if (json.length > MAX_PACK_BYTES || encoder.encode(json).length > MAX_PACK_BYTES) {
    throw new RangeError('Rule pack exceeds 256 KiB')
  }
}

// JSON.parse alone discards duplicate keys. Scan structural tokens first,
// decoding escaped keys so e.g. "name" and "n\u0061me" compare equal.
// Leave the grammar, including escapes and matching delimiters, to JSON.parse.
function parsePack(json) {
  checkSize(json)
  const stack = []
  try {
    for (let i = 0; i < json.length; i++) {
      const char = json[i]
      if (char === '{' || char === '[') {
        check(stack.length < 12)
        stack.push(char === '{' ? new Set() : null)
      } else if (char === '}' || char === ']') {
        stack.pop()
      } else if (char === '"') {
        const start = i
        while (++i < json.length && json[i] !== '"') {
          if (json[i] === '\\') i++
        }
        const end = i + 1
        while (i + 1 < json.length && /\s/.test(json[i + 1])) i++
        if (json[i + 1] === ':') {
          const key = JSON.parse(json.slice(start, end))
          const keys = stack.at(-1)
          check(keys && !keys.has(key))
          keys.add(key)
        }
      }
    }
    return JSON.parse(json)
  } catch {
    throw new TypeError('Invalid rule pack')
  }
}

function fields(record, allowed) {
  check(record && typeof record === 'object' && !Array.isArray(record))
  check(Object.keys(record).every(key => allowed.includes(key)))
}

// Only portable plain text. Reject controls, hidden direction changes, markup,
// addresses, link targets, paths and likely phone numbers even in display names.
function text(value, limit = MAX_PACK_BYTES, multiline = false) {
  check(typeof value === 'string' && value.length <= MAX_PACK_BYTES && [...value].length <= limit)
  const line = multiline ? value.replace(/\r?\n/g, ' ') : value
  check(!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>@＠/\\]/u.test(line))
  check(!/(?:\b(?:https?|ftp|file|mailto|javascript|data|tel|blob):|www\.|%40|&#(?:0*64|x0*40);|&commat;)/i.test(line))
  check(!/\b(?:(?:account|rule|snippet)[ _-]?id|uid|password|token|api[ _-]?key)\s*[:=#]/i.test(line))
  check(!/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(line))
  const withoutDates = line.replace(/\b\d{4}-\d\d-\d\d\b/g, '')
  check(!/\p{Nd}(?:[ ().-]*\p{Nd}){6}/u.test(withoutDates))
  return value
}

function name(value) {
  check(text(value, 100).trim() && !/[{}]/.test(value))
  return value.trim()
}

// Portable subset of search_expression.rs. A slot must occupy an entire
// address operand. No string substitution or operator injection on import.
function expression(value) {
  check(encoder.encode(text(value)).length <= 2048)
  const terms = value.match(/(?:[^"\s]|"[^"]*")+/g) ?? []
  check(terms.length > 0 && terms.length <= 64 && (value.match(/"/g)?.length ?? 0) % 2 === 0)
  let needsTerm = true
  for (const term of terms) {
    if (term === 'AND' || term === 'OR' || term === 'NOT') {
      check(term === 'NOT' || !needsTerm)
      needsTerm = true
      continue
    }
    const match = /^(?:(from|to|cc|text|subject|in|has|is|before|after):)?(?:"([^"]+)"|([^":]+))$/i.exec(term)
    check(match)
    const field = match[1]?.toLowerCase()
    const operand = match[2] ?? match[3]
    check(operand.replace(/\p{M}/gu, '').trim())
    if (/[{}]/.test(operand)) {
      check(['from', 'to', 'cc'].includes(field) && ['{{manager}}', '{{me}}'].includes(operand))
    }
    if (field === 'has') check(/^attachment$/i.test(operand))
    if (field === 'is') check(/^(unread|read)$/i.test(operand))
    if (field === 'in') check(/^(INBOX|Archive)$/i.test(operand))
    if (field === 'before' || field === 'after') {
      check(/^\d{4}-\d{2}-\d{2}$/.test(operand))
      const date = new Date(operand)
      check(Number.isFinite(date.getTime()) && date.toISOString().startsWith(operand))
    }
    needsTerm = false
  }
  check(!needsTerm)
  return value
}

function readAction(action) {
  switch (action?.type) {
    case 'move_to_folder':
      fields(action, ['type', 'folder'])
      check(action.folder === '{{target}}' || action.folder === 'Archive')
      return { type: action.type, folder: action.folder }
    case 'add_label':
      fields(action, ['type', 'label'])
      return { type: action.type, label: name(action.label) }
    case 'mark_read':
    case 'star':
      fields(action, ['type'])
      return { type: action.type }
    default:
      throw new TypeError('Unsupported rule action')
  }
}

function readRule(rule) {
  fields(rule, ['name', 'expression', 'actions', 'stop_processing', 'enabled'])
  check(rule.enabled === undefined || typeof rule.enabled === 'boolean')
  check(rule.stop_processing === undefined || typeof rule.stop_processing === 'boolean')
  check(Array.isArray(rule.actions) && rule.actions.length >= 1 && rule.actions.length <= 16)
  return {
    name: name(rule.name),
    expression: expression(rule.expression),
    actions: rule.actions.map(readAction),
    stop_processing: rule.stop_processing ?? false,
    enabled: false, // RuleInput defaults to true when omitted. Never inherit the sender's state.
  }
}

function readSnippet(snippet) {
  fields(snippet, ['name', 'subject', 'plain', 'shortcut'])
  const { subject = '', shortcut = null } = snippet
  check(text(snippet.plain, MAX_PACK_BYTES, true).trim())
  text(subject, 998)
  for (const value of [subject, snippet.plain]) {
    check(!/[{}]/.test(value.replace(/\{(name|email|date)\}/g, '')))
  }
  if (shortcut !== null) {
    check(typeof shortcut === 'string' && /^\/?[\p{L}\p{N}_-]{1,99}$/u.test(shortcut))
    text(shortcut.replace(/^\//, ''))
  }
  return { kind: 'template', name: name(snippet.name), subject, plain: snippet.plain, shortcut, html: '' }
}

function unique(items) {
  check(new Set(items).size === items.length)
}

export function validateRulePack(json) {
  const pack = parsePack(json)
  fields(pack, ['format', 'rules', 'snippets'])
  check(pack.format === RULE_PACK_FORMAT)
  check(Array.isArray(pack.rules) && pack.rules.length <= 100)
  check(Array.isArray(pack.snippets) && pack.snippets.length <= 100)
  check(pack.rules.length + pack.snippets.length > 0)
  const rules = pack.rules.map(readRule)
  const snippets = pack.snippets.map(readSnippet)
  unique(rules.map(rule => rule.name))
  unique(snippets.map(snippet => snippet.name))
  unique(snippets.map(snippet => snippet.shortcut).filter(Boolean))
  return { format: RULE_PACK_FORMAT, rules, snippets }
}

// Replace entire address tokens, including Unicode and plus-addresses. Any
// remaining @ (including a disguised or incomplete address) fails validation.
function redact(value) {
  check(typeof value === 'string')
  return value.replace(/<[^\s<>@]+@[^\s<>@]+>/gu, '[email]')
    .replace(/[^\s<>"(),;:]+/gu, word => /[@＠]/.test(word) ? '[email]' : word)
}

function shareExpression(value) {
  check(typeof value === 'string')
  return redact(value.replace(/(^|\s)(from|to|cc):("?)([^"\s@]+@[^"\s@]+)\3(?=\s|$)/gi,
    (_, space, field) => space + field + ':' + (field.toLowerCase() === 'from' ? '{{manager}}' : '{{me}}')))
}

function shareAction({ type, label, folder }) {
  if (type === 'add_label') return { type, label: redact(label) }
  if (type === 'move_to_folder') {
    check(typeof folder === 'string' && folder.trim())
    return { type, folder: folder === 'Archive' ? 'Archive' : '{{target}}' }
  }
  return { type }
}

/** Pass selected records from one account. Signatures and HTML never travel. */
export function exportRulePack({ rules = [], snippets = [] }) {
  const pack = {
    format: RULE_PACK_FORMAT,
    rules: rules.map(({ name, expression, actions, stop_processing = false }) => ({
      name: redact(name), expression: shareExpression(expression),
      actions: actions.map(shareAction), stop_processing,
    })),
    snippets: snippets.filter(item => item.kind === 'template' || item.kind === undefined)
      .map(({ name, subject = '', plain, shortcut = null }) => ({
        name: redact(name), subject: redact(subject), plain: redact(plain),
        shortcut: /[@＠]/.test(shortcut) ? null : shortcut,
      })),
  }
  const json = JSON.stringify(pack, null, 2)
  validateRulePack(json)
  return json
}

const label = value => ({ type: 'add_label', label: value })
const star = { type: 'star' }

// The built-ins use the same untrusted JSON boundary as a file or pasted pack.
export const STARTER_PACKS = [
  {
    id: 'developer',
    name: 'Developer',
    json: exportRulePack({
      rules: [
        { name: 'GitHub notifications', expression: 'from:github.com', actions: [label('GitHub')] },
        { name: 'CI failures', expression: 'subject:"CI failed" OR subject:"run failed"', actions: [label('CI'), star] },
        { name: 'PR reviews', expression: 'from:github.com subject:"review requested"', actions: [label('Review'), star] },
      ],
      snippets: [{ name: 'Review reply', subject: 'Pull request', plain: 'Thanks, {name}. I’ll review the changes and follow up here.' }],
    }),
  },
  {
    id: 'freelancer',
    name: 'Freelancer',
    json: exportRulePack({
      rules: [
        { name: 'Invoices', expression: 'subject:invoice OR subject:payment', actions: [label('Invoices')] },
        { name: 'Client inquiries', expression: 'subject:inquiry OR subject:"quote request"', actions: [label('Clients'), star] },
      ],
      snippets: [{ name: 'Project inquiry', subject: 'Project details', plain: 'Hi {name},\nCould you share your timeline and budget so I can prepare a quote?' }],
    }),
  },
  {
    id: 'calm-newsletters',
    name: 'Calm Newsletters',
    json: exportRulePack({
      rules: [{
        name: 'Archive digests', expression: 'subject:"weekly digest" OR subject:"daily digest"',
        actions: [label('Newsletters'), { type: 'move_to_folder', folder: 'Archive' }],
      }],
      snippets: [{ name: 'Digest feedback', subject: 'Newsletter feedback', plain: 'Thanks for the digest. I especially enjoyed the section on…' }],
    }),
  },
]
