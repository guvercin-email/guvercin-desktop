/**
 * Pure local slash-command text expander and email macros utilities for guvercin.
 * Zero network access; all expansion, ranking, validation, and JSON import/export run locally.
 */

export const SHORTCUT_MIN_LENGTH = 2
export const SHORTCUT_MAX_LENGTH = 32
export const MAX_TITLE_LENGTH = 100
export const MAX_BODY_LENGTH = 16000
export const MAX_TAGS_PER_SNIPPET = 10
export const MAX_TAG_LENGTH = 24
export const MAX_SNIPPETS = 500
export const MAX_IMPORT_BYTES = 256 * 1024
export const SNIPPET_STORAGE_PREFIX = 'guvercin_snippets_'

const SHORTCUT_PATTERN = /^[a-z0-9_-]+$/
const RESERVED_SHORTCUTS = new Set(['__proto__', 'constructor', 'prototype'])
const TRIGGER_QUERY_PATTERN = /^[a-zA-Z0-9_-]*$/
const SAFE_VARIABLE_REGEX = /\{\{[ \t]{0,16}(recipientFirstName|recipientEmail|senderName|today|tomorrow|subject|cursor)[ \t]{0,16}\}\}/g

export const SNIPPET_VARIABLES = Object.freeze([
  Object.freeze({
    key: 'recipientFirstName',
    token: '{{recipientFirstName}}',
    label: 'Recipient first name',
    sample: 'Ada',
  }),
  Object.freeze({
    key: 'recipientEmail',
    token: '{{recipientEmail}}',
    label: 'Recipient email',
    sample: 'ada@example.org',
  }),
  Object.freeze({
    key: 'senderName',
    token: '{{senderName}}',
    label: 'Sender name',
    sample: 'Deniz',
  }),
  Object.freeze({
    key: 'today',
    token: '{{today}}',
    label: 'Today',
    sample: '',
  }),
  Object.freeze({
    key: 'tomorrow',
    token: '{{tomorrow}}',
    label: 'Tomorrow',
    sample: '',
  }),
  Object.freeze({
    key: 'subject',
    token: '{{subject}}',
    label: 'Subject',
    sample: 'Quarterly roadmap',
  }),
  Object.freeze({
    key: 'cursor',
    token: '{{cursor}}',
    label: 'Cursor position',
    sample: '',
  }),
])

export const STARTER_SNIPPETS = Object.freeze([
  Object.freeze({
    id: 'starter-intro',
    shortcut: 'intro',
    title: 'Quick introduction',
    body: 'Hi {{recipientFirstName}},\n\nNice to connect regarding {{subject}}. {{cursor}}\n\nBest,\n{{senderName}}',
    tags: Object.freeze(['outreach', 'greeting']),
    usageCount: 0,
  }),
  Object.freeze({
    id: 'starter-followup',
    shortcut: 'followup',
    title: 'Gentle follow-up',
    body: 'Hi {{recipientFirstName}},\n\nJust following up on {{subject}} from earlier. {{cursor}}Let me know if {{tomorrow}} works to sync.\n\nBest,\n{{senderName}}',
    tags: Object.freeze(['follow-up', 'work']),
    usageCount: 0,
  }),
  Object.freeze({
    id: 'starter-thanks',
    shortcut: 'thanks',
    title: 'Thank you note',
    body: 'Hi {{recipientFirstName}},\n\nThank you for your quick reply on {{subject}}. {{cursor}}\n\nWarmly,\n{{senderName}}',
    tags: Object.freeze(['reply', 'courtesy']),
    usageCount: 0,
  }),
])

function stripLeadingSlashes(value) {
  return String(value ?? '').replace(/^\/+/, '')
}

function sanitizeInlineValue(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f\u061c\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
}

function parseMailbox(value) {
  if (!value) return {}
  if (typeof value === 'object') return value
  if (typeof value !== 'string') return {}
  const trimmed = value.trim()
  const match = trimmed.match(/^([^<>]*)<([^<>]+)>$/)
  if (match) {
    return {
      name: match[1].trim().replace(/^"|"$/g, ''),
      email: match[2].trim(),
    }
  }
  return { email: trimmed }
}

function extractFirstName(person) {
  if (!person) return ''
  if (person.firstName) return sanitizeInlineValue(person.firstName)
  const rawName = sanitizeInlineValue(person.name ?? person.displayName ?? '')
  if (!rawName) return ''
  if (rawName.includes(',')) {
    const afterComma = rawName.split(',').at(-1).trim()
    if (afterComma) return afterComma.split(/\s+/)[0] || ''
  }
  return rawName.split(/\s+/)[0] || ''
}

function pad2(num) {
  return String(num).padStart(2, '0')
}

function formatCalendarDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function resolveBaseDate(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) {
    return new Date(now.getTime())
  }
  if (typeof now === 'number' || typeof now === 'string') {
    const parsed = new Date(now)
    if (Number.isFinite(parsed.getTime())) return parsed
  }
  return new Date()
}

/**
 * Detects an active `/shortcut` trigger immediately before `cursorPos`.
 * Must be at the start of text or preceded by whitespace, and ignores URLs
 * or multi-segment paths such as `https://example.org/bar` or `/foo/bar`.
 */
export function detectSlashTrigger(text, cursorPos) {
  if (typeof text !== 'string') return null
  if (typeof cursorPos !== 'number' || !Number.isInteger(cursorPos)) return null
  if (cursorPos <= 0 || cursorPos > text.length) return null

  let tokenStart = cursorPos
  while (tokenStart > 0 && !/\s/.test(text[tokenStart - 1])) {
    tokenStart -= 1
  }

  const token = text.slice(tokenStart, cursorPos)
  if (!token.startsWith('/')) return null

  const rawQuery = token.slice(1)
  if (rawQuery.length > SHORTCUT_MAX_LENGTH) return null
  if (!TRIGGER_QUERY_PATTERN.test(rawQuery)) return null

  return {
    start: tokenStart,
    end: cursorPos,
    raw: token,
    query: rawQuery.toLowerCase(),
  }
}

/**
 * Validates a snippet shortcut:
 * - lowercase alphanumeric + dash/underscore only (`^[a-z0-9_-]+$`)
 * - 2..32 characters
 * - unique among `existingSnippets` (ignoring `excludeId`)
 */
export function validateSnippetShortcut(shortcut, existingSnippets = [], excludeId = null) {
  if (typeof shortcut !== 'string' || shortcut.length === 0 || shortcut.trim().length === 0) {
    return {
      valid: false,
      error: 'required',
      message: 'Shortcut is required.',
    }
  }

  if (!SHORTCUT_PATTERN.test(shortcut) || RESERVED_SHORTCUTS.has(shortcut)) {
    return {
      valid: false,
      error: 'invalid_chars',
      message: 'Use lowercase letters, numbers, dashes, or underscores only.',
    }
  }

  if (shortcut.length < SHORTCUT_MIN_LENGTH) {
    return {
      valid: false,
      error: 'too_short',
      message: `Shortcut must be at least ${SHORTCUT_MIN_LENGTH} characters.`,
    }
  }

  if (shortcut.length > SHORTCUT_MAX_LENGTH) {
    return {
      valid: false,
      error: 'too_long',
      message: `Shortcut must be at most ${SHORTCUT_MAX_LENGTH} characters.`,
    }
  }

  if (Array.isArray(existingSnippets)) {
    for (const item of existingSnippets) {
      if (typeof item === 'string') {
        if (stripLeadingSlashes(item).trim().toLowerCase() === shortcut) {
          return {
            valid: false,
            error: 'duplicate',
            message: 'A snippet with this shortcut already exists.',
          }
        }
      } else if (item && typeof item === 'object') {
        if (excludeId != null && item.id === excludeId) continue
        if (stripLeadingSlashes(item.shortcut).trim().toLowerCase() === shortcut) {
          return {
            valid: false,
            error: 'duplicate',
            message: 'A snippet with this shortcut already exists.',
          }
        }
      }
    }
  }

  return {
    valid: true,
    shortcut,
    error: null,
    message: '',
  }
}

/**
 * Ranks snippets deterministically by:
 * 1. Exact shortcut match
 * 2. Shortcut prefix match
 * 3. Title or tag match
 * 4. Shortcut substring match
 * Tie-breaker within each tier: usageCount (descending), then shortcut (ascending).
 */
export function matchSnippets(snippets, query = '') {
  if (!Array.isArray(snippets) || snippets.length === 0) return []

  const normalizedQuery = stripLeadingSlashes(query).trim().toLowerCase()
  const ranked = []

  for (const snippet of snippets) {
    if (!snippet || typeof snippet !== 'object') continue
    const shortcut = stripLeadingSlashes(snippet.shortcut).trim().toLowerCase()
    if (!shortcut) continue
    const title = String(snippet.title ?? snippet.name ?? '').toLowerCase()
    const tags = Array.isArray(snippet.tags)
      ? snippet.tags.map((tag) => String(tag ?? '').trim().toLowerCase()).filter(Boolean)
      : []
    const usageCount = Number.isFinite(Number(snippet.usageCount)) ? Number(snippet.usageCount) : 0

    let tier = 0
    if (!normalizedQuery) {
      tier = 1
    } else if (shortcut === normalizedQuery) {
      tier = 4
    } else if (shortcut.startsWith(normalizedQuery)) {
      tier = 3
    } else if (title.includes(normalizedQuery) || tags.some((tag) => tag.includes(normalizedQuery))) {
      tier = 2
    } else if (shortcut.includes(normalizedQuery)) {
      tier = 1
    }

    if (tier > 0) {
      ranked.push({ snippet, tier, usageCount, shortcut })
    }
  }

  ranked.sort((a, b) => (
    b.tier - a.tier
    || b.usageCount - a.usageCount
    || (a.shortcut < b.shortcut ? -1 : a.shortcut > b.shortcut ? 1 : 0)
  ))

  return ranked.map((entry) => entry.snippet)
}

/**
 * Expands allowlisted safe variables in a single pass and returns `{ text, cursorOffset }`.
 * Supported variables: {{recipientFirstName}}, {{recipientEmail}}, {{senderName}},
 * {{today}}, {{tomorrow}}, {{subject}}, {{cursor}}.
 */
export function expandSnippetBody(body, context = {}) {
  const source = String(body ?? '')
  const ctx = context && typeof context === 'object' ? context : {}
  const recipient = parseMailbox(ctx.recipient)
  const sender = parseMailbox(ctx.sender)
  const baseDate = resolveBaseDate(ctx.now)
  const tomorrowDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + 1)

  const values = Object.assign(Object.create(null), {
    recipientFirstName: sanitizeInlineValue(
      ctx.recipientFirstName !== undefined ? ctx.recipientFirstName : extractFirstName(recipient),
    ),
    recipientEmail: sanitizeInlineValue(
      ctx.recipientEmail !== undefined ? ctx.recipientEmail : recipient.email,
    ),
    senderName: sanitizeInlineValue(
      ctx.senderName !== undefined ? ctx.senderName : (sender.name ?? sender.displayName),
    ),
    today: sanitizeInlineValue(
      typeof ctx.today === 'string' ? ctx.today : formatCalendarDate(baseDate),
    ),
    tomorrow: sanitizeInlineValue(
      typeof ctx.tomorrow === 'string' ? ctx.tomorrow : formatCalendarDate(tomorrowDate),
    ),
    subject: sanitizeInlineValue(ctx.subject),
  })

  let out = ''
  let cursorOffset = null
  let lastIndex = 0

  for (const match of source.matchAll(SAFE_VARIABLE_REGEX)) {
    out += source.slice(lastIndex, match.index)
    const key = match[1]
    if (key === 'cursor') {
      if (cursorOffset === null) {
        cursorOffset = out.length
      }
    } else {
      out += values[key] ?? ''
    }
    lastIndex = match.index + match[0].length
  }

  out += source.slice(lastIndex)

  return {
    text: out,
    cursorOffset: cursorOffset === null ? out.length : cursorOffset,
  }
}

/**
 * Replaces the active `/query` trigger span with the expanded snippet text and
 * computes the resulting caret position from `expanded.cursorOffset`.
 */
export function applySnippetExpansion(text, cursorPos, trigger, expanded) {
  const source = String(text ?? '')
  const safeCursor = typeof cursorPos === 'number' && Number.isInteger(cursorPos)
    ? Math.max(0, Math.min(cursorPos, source.length))
    : source.length

  if (
    !trigger
    || typeof trigger !== 'object'
    || !Number.isInteger(trigger.start)
    || !Number.isInteger(trigger.end)
    || trigger.start < 0
    || trigger.end < trigger.start
    || trigger.end > source.length
  ) {
    return { nextText: source, nextCursorPos: safeCursor }
  }

  const insertedText = typeof expanded === 'string'
    ? expanded
    : String(expanded?.text ?? '')
  const rawOffset = typeof expanded === 'object' && expanded !== null && Number.isInteger(expanded.cursorOffset)
    ? expanded.cursorOffset
    : insertedText.length
  const clampedOffset = Math.max(0, Math.min(rawOffset, insertedText.length))

  const before = source.slice(0, trigger.start)
  const after = source.slice(trigger.end)

  return {
    nextText: before + insertedText + after,
    nextCursorPos: trigger.start + clampedOffset,
  }
}

export function normalizeSnippetTags(tags) {
  const list = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(',')
      : []

  const seen = new Set()
  const out = []
  for (const raw of list) {
    const cleaned = sanitizeInlineValue(raw).toLowerCase().slice(0, MAX_TAG_LENGTH)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= MAX_TAGS_PER_SNIPPET) break
  }
  return out
}

export function sanitizeShortcutInput(raw) {
  return stripLeadingSlashes(String(raw ?? ''))
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, SHORTCUT_MAX_LENGTH)
}

export function generateSnippetId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `snip-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function buildUniqueCopyShortcut(baseShortcut, existingSnippets = []) {
  const cleanedBase = sanitizeShortcutInput(baseShortcut) || 'snippet'
  const tryCandidate = (suffix) => {
    const maxBase = Math.max(1, SHORTCUT_MAX_LENGTH - suffix.length)
    return `${cleanedBase.slice(0, maxBase)}${suffix}`
  }

  let candidate = tryCandidate('-copy')
  if (validateSnippetShortcut(candidate, existingSnippets).valid) return candidate

  for (let index = 2; index < 1000; index += 1) {
    candidate = tryCandidate(`-copy-${index}`)
    if (validateSnippetShortcut(candidate, existingSnippets).valid) return candidate
  }
  return tryCandidate(`-${Date.now().toString(36).slice(-4)}`)
}

export function duplicateSnippetRecord(snippet, existingSnippets = []) {
  const now = new Date().toISOString()
  return {
    id: generateSnippetId(),
    shortcut: buildUniqueCopyShortcut(snippet.shortcut, existingSnippets),
    title: `${String(snippet.title ?? '').trim() || snippet.shortcut} (Copy)`.slice(0, MAX_TITLE_LENGTH),
    body: String(snippet.body ?? '').slice(0, MAX_BODY_LENGTH),
    tags: normalizeSnippetTags(snippet.tags),
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
  }
}

export function exportSnippetsJson(snippets = []) {
  const normalized = (Array.isArray(snippets) ? snippets : [])
    .filter((item) => item && typeof item === 'object' && typeof item.shortcut === 'string')
    .map((item) => ({
      shortcut: stripLeadingSlashes(item.shortcut).trim().toLowerCase(),
      title: String(item.title ?? '').trim().slice(0, MAX_TITLE_LENGTH),
      body: String(item.body ?? '').slice(0, MAX_BODY_LENGTH),
      tags: normalizeSnippetTags(item.tags),
      usageCount: Number.isFinite(Number(item.usageCount)) && Number(item.usageCount) >= 0
        ? Math.floor(Number(item.usageCount))
        : 0,
    }))

  return JSON.stringify(
    {
      app: 'guvercin',
      kind: 'snippet-studio-library',
      version: 1,
      snippets: normalized,
    },
    null,
    2,
  )
}

export function importSnippetsJson(rawJson, existingSnippets = [], { mode = 'merge' } = {}) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, error: 'empty', imported: 0, skipped: 0, nextSnippets: existingSnippets }
  }

  const byteLength = new TextEncoder().encode(rawJson).length
  if (byteLength > MAX_IMPORT_BYTES) {
    return { ok: false, error: 'too_large', imported: 0, skipped: 0, nextSnippets: existingSnippets }
  }

  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return { ok: false, error: 'invalid_json', imported: 0, skipped: 0, nextSnippets: existingSnippets }
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'snippets') && Array.isArray(parsed.snippets)
      ? parsed.snippets
      : null

  if (!items) {
    return { ok: false, error: 'invalid_format', imported: 0, skipped: 0, nextSnippets: existingSnippets }
  }

  const base = mode === 'replace'
    ? []
    : (Array.isArray(existingSnippets)
      ? existingSnippets
          .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
          .map((item) => ({ ...item, tags: Array.isArray(item.tags) ? [...item.tags] : [] }))
      : [])

  let imported = 0
  let skipped = 0
  const now = new Date().toISOString()

  for (const item of items) {
    if (base.length >= MAX_SNIPPETS) {
      skipped += 1
      continue
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      skipped += 1
      continue
    }
    const rawShortcut = Object.hasOwn(item, 'shortcut') ? item.shortcut : ''
    const shortcut = stripLeadingSlashes(rawShortcut).trim()
    const check = validateSnippetShortcut(shortcut, base)
    const rawBody = Object.hasOwn(item, 'body') && typeof item.body === 'string' ? item.body : ''
    const body = rawBody.slice(0, MAX_BODY_LENGTH)
    const rawTitle = Object.hasOwn(item, 'title') ? item.title : ''
    const title = sanitizeInlineValue(rawTitle).slice(0, MAX_TITLE_LENGTH) || shortcut
    if (!check.valid || !body.trim()) {
      skipped += 1
      continue
    }

    const rawTags = Object.hasOwn(item, 'tags') ? item.tags : []
    const rawUsage = Object.hasOwn(item, 'usageCount') ? item.usageCount : 0
    base.push({
      id: generateSnippetId(),
      shortcut,
      title,
      body,
      tags: normalizeSnippetTags(rawTags),
      usageCount: Number.isFinite(Number(rawUsage)) && Number(rawUsage) >= 0
        ? Math.floor(Number(rawUsage))
        : 0,
      createdAt: now,
      updatedAt: now,
    })
    imported += 1
  }

  return {
    ok: imported > 0,
    error: imported > 0 ? null : 'no_valid_snippets',
    imported,
    skipped,
    nextSnippets: base,
  }
}

function getStorageKey(accountId = 'default') {
  const key = String(accountId ?? 'default').trim() || 'default'
  return `${SNIPPET_STORAGE_PREFIX}${key}`
}

function cloneStarters() {
  return STARTER_SNIPPETS.map((item) => ({
    ...item,
    tags: [...item.tags],
  }))
}

export function loadSnippets(accountId = 'default') {
  if (typeof localStorage === 'undefined') return cloneStarters()
  try {
    const raw = localStorage.getItem(getStorageKey(accountId))
    if (raw == null) return cloneStarters()
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return cloneStarters()
    const seen = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const shortcut = stripLeadingSlashes(item.shortcut).trim()
      if (!validateSnippetShortcut(shortcut, seen).valid) continue
      if (typeof item.body !== 'string' || !item.body.trim()) continue
      seen.push({
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : generateSnippetId(),
        shortcut,
        title: sanitizeInlineValue(item.title ?? '').slice(0, MAX_TITLE_LENGTH) || shortcut,
        body: item.body.slice(0, MAX_BODY_LENGTH),
        tags: normalizeSnippetTags(item.tags),
        usageCount: Number.isFinite(Number(item.usageCount)) && Number(item.usageCount) >= 0
          ? Math.floor(Number(item.usageCount))
          : 0,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : undefined,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
      })
    }
    return seen
  } catch {
    return cloneStarters()
  }
}

export function saveSnippets(accountId = 'default', snippets = []) {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(getStorageKey(accountId), JSON.stringify(snippets))
}
