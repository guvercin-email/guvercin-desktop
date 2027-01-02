// Pure local conversation thread timeline & quoted-text metrics helpers for guvercin.
// Zero network access, zero DOM dependencies, deterministic across inputs.

export const HOUR_MS = 60 * 60 * 1000
export const DAY_GAP_MS = 24 * HOUR_MS
export const WEEK_GAP_MS = 7 * DAY_GAP_MS

const MAX_DATE_MS = 8.64e15
const AVATAR_TONES = ['sky', 'slate', 'teal', 'plum']
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
const QUOTED_LINE_RE = /^\s*>/
const ON_WROTE_RE = /^\s*On\b.+\bwrote:\s*$/i

function asText(value) {
  if (typeof value === 'string') return value
  if (value == null) return ''
  return String(value)
}

function cleanDisplayName(value) {
  return asText(value)
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeEmail(value) {
  const raw = asText(value).trim()
  if (!raw) return ''
  const match = raw.match(EMAIL_RE)
  return match ? match[0].toLowerCase() : ''
}

function parseParticipantFromRaw(raw) {
  let name = ''
  let email = ''

  const from = raw?.from ?? raw?.sender
  if (from && typeof from === 'object') {
    name = cleanDisplayName(from.name ?? from.displayName ?? '')
    email = normalizeEmail(from.address ?? from.email ?? '')
    if (!email && from.name) email = normalizeEmail(from.name)
  } else if (typeof from === 'string') {
    const trimmed = from.trim()
    const angleMatch = trimmed.match(/^(.*?)<\s*([^<>]+)\s*>$/)
    if (angleMatch) {
      name = cleanDisplayName(angleMatch[1])
      email = normalizeEmail(angleMatch[2])
    } else {
      email = normalizeEmail(trimmed)
      if (!email) name = cleanDisplayName(trimmed)
    }
  }

  if (!email) {
    email = normalizeEmail(raw?.address ?? raw?.email ?? raw?.senderEmail ?? '')
  }
  if (!name) {
    const fallbackName = cleanDisplayName(raw?.name ?? raw?.senderName ?? '')
    if (fallbackName && fallbackName.toLowerCase() !== email) {
      name = fallbackName
    }
  }
  if (name && email && name.toLowerCase() === email) {
    name = ''
  }

  const key = email || name.toLowerCase() || 'unknown'
  const displayName = name || email || 'Unknown sender'
  return { key, name, email, displayName }
}

/**
 * Deterministic 2-character avatar initials matching guvercin's local avatar style.
 */
export function computeAvatarInitials(name, email) {
  const cleanName = cleanDisplayName(name)
  if (cleanName) {
    const words = cleanName.split(/\s+/).filter(Boolean)
    if (words.length >= 2) {
      const first = Array.from(words[0])[0] || ''
      const last = Array.from(words[words.length - 1])[0] || ''
      const combined = `${first}${last}`.toUpperCase()
      if (combined) return combined
    }
    const chars = Array.from(cleanName).slice(0, 2).join('').toUpperCase()
    if (chars) return chars
  }
  const cleanEmail = normalizeEmail(email) || asText(email).trim()
  if (cleanEmail) {
    const chars = Array.from(cleanEmail).slice(0, 2).join('').toUpperCase()
    if (chars) return chars
  }
  return '??'
}

/**
 * Deterministic builtin theme avatar tone ('sky' | 'slate' | 'teal' | 'plum').
 */
export function computeAvatarTone(seed) {
  const value = asText(seed).trim().toLowerCase() || 'unknown'
  let hash = 0
  for (let i = 0; i < value.length; i += 1) {
    hash = value.charCodeAt(i) + ((hash << 5) - hash)
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]
}

function parseTimestampMs(raw) {
  const candidates = [raw?.dateMs, raw?.date_ms, raw?.timestampMs, raw?.timestamp]
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && Math.abs(candidate) <= MAX_DATE_MS) {
      if (candidate !== 0 || !raw?.date) return candidate
    }
  }
  if (raw?.date instanceof Date) {
    const ms = raw.date.getTime()
    return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : null
  }
  if (typeof raw?.date === 'string' && raw.date.trim()) {
    const parsed = Date.parse(raw.date)
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_DATE_MS) return parsed
  }
  return null
}

function resolveMessageId(raw, originalIndex) {
  const candidate = raw?.id ?? raw?.uid ?? raw?.messageId ?? raw?.message_id
  const id = asText(candidate).trim()
  return id || `msg-${originalIndex}`
}

function isMessageUnread(raw) {
  if (typeof raw?.isUnread === 'boolean') return raw.isUnread
  if (typeof raw?.is_unread === 'boolean') return raw.is_unread
  if (typeof raw?.unread === 'boolean') return raw.unread
  if (typeof raw?.seen === 'boolean') return !raw.seen
  if (Array.isArray(raw?.flags)) {
    return !raw.flags.some((flag) => {
      const normalized = asText(flag).trim().toLowerCase()
      return normalized === '\\seen' || normalized === 'seen'
    })
  }
  return false
}

function isMessageStarred(raw) {
  if (typeof raw?.isStarred === 'boolean') return raw.isStarred
  if (typeof raw?.is_starred === 'boolean') return raw.is_starred
  if (typeof raw?.starred === 'boolean') return raw.starred
  if (typeof raw?.isFlagged === 'boolean') return raw.isFlagged
  if (typeof raw?.is_flagged === 'boolean') return raw.is_flagged
  if (typeof raw?.flagged === 'boolean') return raw.flagged
  if (Array.isArray(raw?.flags)) {
    return raw.flags.some((flag) => {
      const normalized = asText(flag).trim().toLowerCase()
      return normalized === '\\flagged' || normalized === 'flagged' || normalized === 'starred'
    })
  }
  return false
}

function computeAttachmentCount(raw) {
  if (Array.isArray(raw?.attachments)) {
    return raw.attachments.filter((item) => {
      if (item && typeof item === 'object') {
        return !item.is_inline && !item.isInline
      }
      return item != null && item !== ''
    }).length
  }
  const count = raw?.attachmentCount ?? raw?.attachment_count
  if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
    return Math.floor(count)
  }
  if (raw?.hasAttachments || raw?.has_attachments) return 1
  return 0
}

function extractMessageText(raw) {
  const candidates = [raw?.plain_body, raw?.plainBody, raw?.body, raw?.text, raw?.snippet]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return ''
}

function roundPercent(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0
  return Math.round((numerator / denominator) * 1000) / 10
}

/**
 * Computes quoted-text line metrics for a plain-text body.
 * Counts non-empty lines starting with '>' or matching 'On ... wrote:'.
 */
export function computeQuotedTextRatio(text) {
  const source = asText(text)
  if (!source.trim()) {
    return { totalLines: 0, quotedLines: 0, originalLines: 0, quotedRatio: 0 }
  }
  const lines = source.split(/\r\n|\n|\r/)
  let totalLines = 0
  let quotedLines = 0
  for (const line of lines) {
    if (!line.trim()) continue
    totalLines += 1
    if (QUOTED_LINE_RE.test(line) || ON_WROTE_RE.test(line)) {
      quotedLines += 1
    }
  }
  const originalLines = Math.max(0, totalLines - quotedLines)
  return {
    totalLines,
    quotedLines,
    originalLines,
    quotedRatio: roundPercent(quotedLines, totalLines),
  }
}

function compareEntriesChronologically(a, b) {
  const aDated = a.timestampMs !== null
  const bDated = b.timestampMs !== null
  if (aDated && bDated && a.timestampMs !== b.timestampMs) {
    return a.timestampMs - b.timestampMs
  }
  if (aDated !== bDated) return aDated ? -1 : 1

  const aNum = Number(a.id)
  const bNum = Number(b.id)
  if (Number.isInteger(aNum) && Number.isInteger(bNum) && aNum !== bNum) {
    return aNum - bNum
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1
  }
  return a.originalIndex - b.originalIndex
}

function buildParticipantSummaryList(nodes) {
  const totalMessages = nodes.length
  if (totalMessages === 0) return []

  const byKey = new Map()
  for (const node of nodes) {
    const { key, name, email } = node.sender
    let entry = byKey.get(key)
    if (!entry) {
      entry = {
        key,
        name,
        email,
        messageCount: 0,
        unreadCount: 0,
        starredCount: 0,
        attachmentCount: 0,
        firstActiveMs: null,
        lastActiveMs: null,
      }
      byKey.set(key, entry)
    } else {
      if (!entry.name && name) entry.name = name
      if (!entry.email && email) entry.email = email
    }

    entry.messageCount += 1
    if (node.isUnread) entry.unreadCount += 1
    if (node.isStarred) entry.starredCount += 1
    entry.attachmentCount += node.attachmentCount

    if (node.timestampMs !== null) {
      if (entry.firstActiveMs === null || node.timestampMs < entry.firstActiveMs) {
        entry.firstActiveMs = node.timestampMs
      }
      if (entry.lastActiveMs === null || node.timestampMs > entry.lastActiveMs) {
        entry.lastActiveMs = node.timestampMs
      }
    }
  }

  return Array.from(byKey.values())
    .map((entry) => {
      const displayName = entry.name || entry.email || 'Unknown sender'
      const domain = entry.email.includes('@') ? entry.email.split('@')[1] : entry.key
      return {
        key: entry.key,
        name: entry.name,
        email: entry.email,
        displayName,
        initials: computeAvatarInitials(entry.name, entry.email),
        tone: computeAvatarTone(domain || entry.key),
        messageCount: entry.messageCount,
        unreadCount: entry.unreadCount,
        starredCount: entry.starredCount,
        attachmentCount: entry.attachmentCount,
        firstActiveMs: entry.firstActiveMs,
        lastActiveMs: entry.lastActiveMs,
        firstActiveIso: entry.firstActiveMs !== null ? new Date(entry.firstActiveMs).toISOString() : null,
        lastActiveIso: entry.lastActiveMs !== null ? new Date(entry.lastActiveMs).toISOString() : null,
        replyShare: roundPercent(entry.messageCount, totalMessages),
      }
    })
    .sort((a, b) => {
      if (b.messageCount !== a.messageCount) return b.messageCount - a.messageCount
      const aLast = a.lastActiveMs ?? -Infinity
      const bLast = b.lastActiveMs ?? -Infinity
      if (bLast !== aLast) return bLast - aLast
      const aFirst = a.firstActiveMs ?? Infinity
      const bFirst = b.firstActiveMs ?? Infinity
      if (aFirst !== bFirst) return aFirst - bFirst
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    })
}

/**
 * Builds a deterministic chronological conversation timeline with normalized
 * participants, >24h / >7d time-gap dividers, attachment counts, unread/starred
 * markers, and quoted-text ratio metrics.
 */
export function buildThreadTimeline(messages = []) {
  const validItems = (Array.isArray(messages) ? messages : [])
    .map((raw, originalIndex) => ({ raw, originalIndex }))
    .filter(({ raw }) => raw && typeof raw === 'object')

  if (validItems.length === 0) {
    return {
      nodes: [],
      participants: [],
      stats: {
        totalMessages: 0,
        participantCount: 0,
        unreadCount: 0,
        starredCount: 0,
        totalAttachments: 0,
        messagesWithAttachments: 0,
        dayGapCount: 0,
        weekGapCount: 0,
        quotedLines: 0,
        totalLines: 0,
        quotedRatio: 0,
        firstTimestampMs: null,
        lastTimestampMs: null,
        spanMs: 0,
      },
    }
  }

  const prepared = validItems.map(({ raw, originalIndex }) => {
    const id = resolveMessageId(raw, originalIndex)
    const timestampMs = parseTimestampMs(raw)
    const participant = parseParticipantFromRaw(raw)
    return {
      raw,
      originalIndex,
      id,
      timestampMs,
      participant,
    }
  })

  prepared.sort(compareEntriesChronologically)

  // First pass: resolve best display name per normalized participant key so every
  // node from the same sender gets consistent initials and display name.
  const bestNameByKey = new Map()
  for (const item of prepared) {
    const { key, name } = item.participant
    if (name && !bestNameByKey.has(key)) {
      bestNameByKey.set(key, name)
    }
  }

  let unreadCount = 0
  let starredCount = 0
  let totalAttachments = 0
  let messagesWithAttachments = 0
  let dayGapCount = 0
  let weekGapCount = 0
  let totalQuotedLines = 0
  let totalBodyLines = 0
  let firstTimestampMs = null
  let lastTimestampMs = null

  const nodes = prepared.map((item, index) => {
    const { raw, id, timestampMs, participant } = item
    const canonicalName = bestNameByKey.get(participant.key) || participant.name
    const canonicalDisplayName = canonicalName || participant.email || 'Unknown sender'
    const domain = participant.email.includes('@') ? participant.email.split('@')[1] : participant.key

    const isUnread = isMessageUnread(raw)
    const isStarred = isMessageStarred(raw)
    const isSent = Boolean(raw.isSent ?? raw.is_sent)
    const isAnchor = Boolean(raw.isAnchor ?? raw.is_anchor)
    const attachmentCount = computeAttachmentCount(raw)
    const hasAttachments = attachmentCount > 0
    const quoteMetrics = computeQuotedTextRatio(extractMessageText(raw))

    let gapMs = null
    let gapDivider = null
    let gapHours = 0
    let gapDays = 0

    if (index > 0) {
      const prevTimestampMs = prepared[index - 1].timestampMs
      if (prevTimestampMs !== null && timestampMs !== null) {
        gapMs = Math.max(0, timestampMs - prevTimestampMs)
        gapHours = Math.floor(gapMs / HOUR_MS)
        gapDays = Math.floor(gapMs / DAY_GAP_MS)
        if (gapMs > WEEK_GAP_MS) {
          gapDivider = 'week'
          weekGapCount += 1
        } else if (gapMs > DAY_GAP_MS) {
          gapDivider = 'day'
          dayGapCount += 1
        }
      }
    }

    if (isUnread) unreadCount += 1
    if (isStarred) starredCount += 1
    totalAttachments += attachmentCount
    if (hasAttachments) messagesWithAttachments += 1
    totalQuotedLines += quoteMetrics.quotedLines
    totalBodyLines += quoteMetrics.totalLines
    if (timestampMs !== null) {
      if (firstTimestampMs === null || timestampMs < firstTimestampMs) firstTimestampMs = timestampMs
      if (lastTimestampMs === null || timestampMs > lastTimestampMs) lastTimestampMs = timestampMs
    }

    return {
      id,
      index,
      timestampMs,
      dateIso: timestampMs !== null ? new Date(timestampMs).toISOString() : null,
      subject: asText(raw.subject).trim(),
      snippet: asText(raw.snippet).trim(),
      participantKey: participant.key,
      sender: {
        key: participant.key,
        name: canonicalName,
        email: participant.email,
        displayName: canonicalDisplayName,
        initials: computeAvatarInitials(canonicalName, participant.email),
        tone: computeAvatarTone(domain || participant.key),
      },
      isUnread,
      isStarred,
      isSent,
      isAnchor,
      attachmentCount,
      hasAttachments,
      gapMs,
      gapDivider,
      gapHours,
      gapDays,
      quotedLines: quoteMetrics.quotedLines,
      totalLines: quoteMetrics.totalLines,
      quotedRatio: quoteMetrics.quotedRatio,
      raw,
    }
  })

  const participants = buildParticipantSummaryList(nodes)
  const spanMs = firstTimestampMs !== null && lastTimestampMs !== null
    ? Math.max(0, lastTimestampMs - firstTimestampMs)
    : 0

  return {
    nodes,
    participants,
    stats: {
      totalMessages: nodes.length,
      participantCount: participants.length,
      unreadCount,
      starredCount,
      totalAttachments,
      messagesWithAttachments,
      dayGapCount,
      weekGapCount,
      quotedLines: totalQuotedLines,
      totalLines: totalBodyLines,
      quotedRatio: roundPercent(totalQuotedLines, totalBodyLines),
      firstTimestampMs,
      lastTimestampMs,
      spanMs,
    },
  }
}

function resolveTimelineNodes(timeline) {
  if (Array.isArray(timeline)) {
    const looksNormalized = timeline.every(
      (item) => item && typeof item === 'object' && typeof item.isUnread === 'boolean' && item.id != null,
    )
    return looksNormalized ? timeline : buildThreadTimeline(timeline).nodes
  }
  if (timeline && typeof timeline === 'object' && Array.isArray(timeline.nodes)) {
    return timeline.nodes
  }
  return []
}

/**
 * Returns the next unread message id in chronological timeline order after
 * `currentId`, wrapping cleanly to the beginning of the thread. Returns null
 * when there are no unread messages.
 */
export function findNextUnreadMessageId(timeline, currentId = null) {
  const nodes = resolveTimelineNodes(timeline)
  if (nodes.length === 0) return null

  const hasCurrent = currentId !== null && currentId !== undefined && currentId !== ''
  const targetId = hasCurrent ? String(currentId) : null
  const currentIndex = targetId !== null
    ? nodes.findIndex((node) => String(node.id) === targetId)
    : -1

  if (currentIndex === -1) {
    const firstUnread = nodes.find((node) => node.isUnread)
    return firstUnread ? firstUnread.id : null
  }

  for (let offset = 1; offset <= nodes.length; offset += 1) {
    const candidate = nodes[(currentIndex + offset) % nodes.length]
    if (candidate.isUnread) return candidate.id
  }

  return null
}

/**
 * Returns ordered unique participants with first/last active timestamp and
 * reply share (percentage of messages in the conversation).
 */
export function summarizeThreadParticipants(timeline) {
  if (Array.isArray(timeline)) {
    return buildThreadTimeline(timeline).participants
  }
  if (timeline && typeof timeline === 'object') {
    if (Array.isArray(timeline.nodes)) {
      return buildParticipantSummaryList(timeline.nodes)
    }
    if (Array.isArray(timeline.participants)) {
      return timeline.participants.map((participant) => ({ ...participant }))
    }
  }
  return []
}
