/**
 * 100% local RFC 5545 / RFC 5546 ICS invite inspector, recurrence summarizer,
 * free-busy conflict detector, and iTIP REPLY builder for guvercin.
 *
 * Pure deterministic functions — zero network calls, zero external dependencies.
 */

import { instantForWallTime, supportedTimeZone } from './calendarTimeZone.js'

const MAX_ICS_LENGTH = 512 * 1024
const MAX_COMPONENT_DEPTH = 64
const DEFAULT_ADJACENT_WINDOW_MS = 15 * 60 * 1000
const EMAIL_RE = /^[^\s\u0000-\u001f\u007f\u0085\u2028-\u202e\u2066-\u2069\u061c<>,;:"()@]+@[^\s\u0000-\u001f\u007f\u0085\u2028-\u202e\u2066-\u2069\u061c<>,;:"()@]+$/u
const ICS_DISALLOWED_CTL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028-\u202e\u2066-\u2069\u061c]/g
const TRAILING_URL_PUNCT = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '>', "'", '"'])
const SAFE_VTIMEZONE_LINE_RE = /^(?:BEGIN:(?:VTIMEZONE|STANDARD|DAYLIGHT)|END:(?:VTIMEZONE|STANDARD|DAYLIGHT)|(?:TZID|TZOFFSETFROM|TZOFFSETTO|DTSTART|RRULE|RDATE|TZNAME|LAST-MODIFIED|TZURL)(?:;[^:\r\n]*)?:.*)$/i
const VALID_PARTSTATS = new Set(['ACCEPTED', 'TENTATIVE', 'DECLINED'])
const VALID_FREQS = new Set([
  'SECONDLY',
  'MINUTELY',
  'HOURLY',
  'DAILY',
  'WEEKLY',
  'MONTHLY',
  'YEARLY',
])

const WEEKDAY_LABELS = Object.freeze({
  MO: 'Mon',
  TU: 'Tue',
  WE: 'Wed',
  TH: 'Thu',
  FR: 'Fri',
  SA: 'Sat',
  SU: 'Sun',
})

const FREQ_LABELS = Object.freeze({
  SECONDLY: { singular: 'Every second', plural: 'seconds' },
  MINUTELY: { singular: 'Every minute', plural: 'minutes' },
  HOURLY: { singular: 'Hourly', plural: 'hours' },
  DAILY: { singular: 'Daily', plural: 'days' },
  WEEKLY: { singular: 'Weekly', plural: 'weeks' },
  MONTHLY: { singular: 'Monthly', plural: 'months' },
  YEARLY: { singular: 'Yearly', plural: 'years' },
})

// Common Windows TZID names emitted by Exchange/Outlook invites mapped to IANA zones.
const WINDOWS_TZ_MAP = Object.freeze({
  'UTC': 'UTC',
  'Coordinated Universal Time': 'UTC',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'India Standard Time': 'Asia/Kolkata',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'China Standard Time': 'Asia/Shanghai',
  'AUS Eastern Standard Time': 'Australia/Sydney',
})

// Matches https URLs in invite descriptions/locations without embedding any
// provider domain literal alongside a scheme.
const HTTPS_URL_PATTERN = new RegExp('\\bhttps://' + '[^\\s<>()\\[\\]"\'`,;]+', 'gi')

const VIDEO_PROVIDERS = Object.freeze([
  {
    provider: 'zoom',
    label: 'Zoom',
    matches: (host, pathname) =>
      (host === 'zoom.us' || host.endsWith('.zoom.us') || host === 'zoom.gov' || host.endsWith('.zoom.gov'))
      && pathname.length > 1,
  },
  {
    provider: 'google-meet',
    label: 'Google Meet',
    matches: (host, pathname) => host === 'meet.google.com' && pathname.length > 1,
  },
  {
    provider: 'teams',
    label: 'Microsoft Teams',
    matches: (host, pathname) =>
      (host === 'teams.microsoft.com' || host === 'teams.live.com') && pathname.length > 1,
  },
  {
    provider: 'jitsi',
    label: 'Jitsi Meet',
    matches: (host, pathname) =>
      (host === 'meet.jit.si' || host.endsWith('.jit.si')) && pathname.length > 1,
  },
])

/**
 * Unfolds RFC 5545 folded content lines (CRLF or LF followed by single SP or HTAB).
 */
export function unfoldIcsLines(icsText) {
  if (typeof icsText !== 'string' || !icsText) return []
  if (icsText.length > MAX_ICS_LENGTH) return []
  const normalized = icsText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const unfolded = normalized.replace(/\n[ \t]/g, '')
  return unfolded.split('\n').filter((line) => line.length > 0)
}

/**
 * Unescapes RFC 5545 section 3.3.11 TEXT values.
 */
export function unescapeIcsText(value) {
  if (typeof value !== 'string') return ''
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '\\' && i + 1 < value.length) {
      const next = value[i + 1]
      if (next === 'n' || next === 'N') {
        out += '\n'
      } else if (next === ',' || next === ';' || next === '\\') {
        out += next
      } else {
        out += next
      }
      i += 1
    } else {
      out += value[i]
    }
  }
  return out
}

/**
 * Escapes RFC 5545 section 3.3.11 TEXT values for outbound iTIP generation.
 */
export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(ICS_DISALLOWED_CTL_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n')
}

/**
 * Folds a single RFC 5545 content line to <= 75 UTF-8 octets using CRLF + SPACE,
 * never splitting multi-byte UTF-8 characters or surrogate pairs.
 */
export function foldIcsLine(line, maxOctets = 75) {
  const sanitized = String(line ?? '').replace(/[\r\n]/g, '')
  const chunks = []
  let current = ''
  let octets = 0
  for (const ch of sanitized) {
    const cp = ch.codePointAt(0)
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (octets > 0 && octets + size > maxOctets) {
      chunks.push(current)
      current = ` ${ch}`
      octets = 1 + size
    } else {
      current += ch
      octets += size
    }
  }
  chunks.push(current)
  return chunks.join('\r\n')
}

function parsePropertyLine(line) {
  let inQuotes = false
  let colonIndex = -1
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === ':' && !inQuotes) {
      colonIndex = i
      break
    }
  }
  if (colonIndex <= 0) return null

  const head = line.slice(0, colonIndex)
  const value = line.slice(colonIndex + 1)

  const segments = []
  let start = 0
  inQuotes = false
  for (let i = 0; i < head.length; i += 1) {
    const ch = head[i]
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === ';' && !inQuotes) {
      segments.push(head.slice(start, i))
      start = i + 1
    }
  }
  segments.push(head.slice(start))

  const name = segments[0].trim().toUpperCase()
  if (!/^[A-Z0-9-]+$/.test(name)) return null

  const params = Object.create(null)
  const rawParams = segments.length > 1 ? `;${segments.slice(1).join(';')}` : ''
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]
    const eqIndex = seg.indexOf('=')
    if (eqIndex <= 0) continue
    const key = seg.slice(0, eqIndex).trim().toUpperCase()
    let paramVal = seg.slice(eqIndex + 1).trim()
    if (paramVal.length >= 2 && paramVal.startsWith('"') && paramVal.endsWith('"')) {
      paramVal = paramVal.slice(1, -1)
    }
    params[key] = paramVal
  }

  return { name, params, rawParams, value }
}

function parseCalendarEmail(raw) {
  if (typeof raw !== 'string') return ''
  let candidate = raw.trim()
  if (/^mailto:/i.test(candidate)) {
    candidate = candidate.slice(7)
    try {
      candidate = decodeURIComponent(candidate)
    } catch {
      // keep raw slice if percent-encoding is malformed
    }
  }
  candidate = candidate.replace(/^<|>$/g, '').trim()
  return EMAIL_RE.test(candidate) ? candidate : ''
}

function resolveTimeZone(tzid) {
  if (!tzid || typeof tzid !== 'string') return null
  const cleaned = tzid.trim().replace(/^\/+|\/+$/g, '')
  if (!cleaned) return null
  if (supportedTimeZone(cleaned)) return cleaned
  if (Object.hasOwn(WINDOWS_TZ_MAP, cleaned) && supportedTimeZone(WINDOWS_TZ_MAP[cleaned])) {
    return WINDOWS_TZ_MAP[cleaned]
  }
  return null
}

function parseVtimezoneOffsetMinutes(offsetText) {
  const m = String(offsetText || '').trim().match(/^([+-])(\d{2})(\d{2})$/)
  if (!m) return null
  const sign = m[1] === '-' ? -1 : 1
  return sign * (Number(m[2]) * 60 + Number(m[3]))
}

function parseIcsDateTime(value, params = {}, vtimezoneOffsets = {}) {
  const raw = String(value || '').trim()
  if (!raw) return null

  const valueType = (params.VALUE || '').toUpperCase()
  const dateOnlyMatch = raw.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (dateOnlyMatch || valueType === 'DATE') {
    const m = dateOnlyMatch || raw.match(/^(\d{4})(\d{2})(\d{2})/)
    if (!m) return null
    const year = Number(m[1])
    const month = Number(m[2])
    const day = Number(m[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) return null
    const dateKey = `${m[1]}-${m[2]}-${m[3]}`
    const localDate = new Date(year, month - 1, day, 0, 0, 0, 0)
    return {
      raw,
      kind: 'date',
      allDay: true,
      timeZone: null,
      wallClock: dateKey,
      iso: dateKey,
      utcMs: localDate.getTime(),
      naiveMs: Date.UTC(year, month - 1, day, 0, 0, 0),
    }
  }

  const dtMatch = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i)
  if (!dtMatch) return null

  const year = Number(dtMatch[1])
  const month = Number(dtMatch[2])
  const day = Number(dtMatch[3])
  const hour = Number(dtMatch[4])
  const minute = Number(dtMatch[5])
  const second = Number(dtMatch[6])
  const isUtc = Boolean(dtMatch[7])

  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 60
  ) {
    return null
  }

  const wallMinute = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}T${dtMatch[4]}:${dtMatch[5]}`
  const wallClock = `${wallMinute}:${dtMatch[6]}`
  const naiveMs = Date.UTC(year, month - 1, day, hour, minute, second)

  if (isUtc) {
    return {
      raw,
      kind: 'utc',
      allDay: false,
      timeZone: 'UTC',
      wallClock,
      iso: `${wallClock}Z`,
      utcMs: naiveMs,
      naiveMs,
    }
  }

  if (params.TZID) {
    const rawTzid = params.TZID.trim()
    const ianaZone = resolveTimeZone(rawTzid)
    let utcMs = null
    if (ianaZone) {
      const baseMs = instantForWallTime(wallMinute, ianaZone)
      if (Number.isFinite(baseMs)) {
        utcMs = baseMs + second * 1000
      }
    } else if (Object.hasOwn(vtimezoneOffsets, rawTzid)) {
      utcMs = naiveMs - vtimezoneOffsets[rawTzid] * 60 * 1000
    }
    if (!Number.isFinite(utcMs)) {
      utcMs = new Date(year, month - 1, day, hour, minute, second, 0).getTime()
    }
    return {
      raw,
      kind: 'tzid',
      allDay: false,
      timeZone: ianaZone || rawTzid,
      rawTimeZone: rawTzid,
      wallClock,
      iso: new Date(utcMs).toISOString(),
      utcMs,
      naiveMs,
    }
  }

  const localMs = new Date(year, month - 1, day, hour, minute, second, 0).getTime()
  return {
    raw,
    kind: 'floating',
    allDay: false,
    timeZone: null,
    wallClock,
    iso: wallClock,
    utcMs: localMs,
    naiveMs,
  }
}

function parseIcsDurationMs(raw) {
  const m = String(raw || '').trim().match(/^([+-])?P(?:(\d+)W|(?=\d|T)(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i)
  if (!m) return null
  const sign = m[1] === '-' ? -1 : 1
  const weeks = Number(m[2] || 0)
  const days = Number(m[3] || 0)
  const hours = Number(m[4] || 0)
  const minutes = Number(m[5] || 0)
  const seconds = Number(m[6] || 0)
  const totalSeconds = (((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds
  return sign * totalSeconds * 1000
}

/**
 * Safely extracts supported video meeting URLs (Zoom, Google Meet, Microsoft Teams, Jitsi)
 * from invite text fields. Only allows https: URLs without embedded credentials.
 */
export function extractMeetingLinks(...sources) {
  const seen = new Set()
  const links = []

  for (const source of sources) {
    if (typeof source !== 'string' || !source) continue
    const matches = source.match(HTTPS_URL_PATTERN)
    if (!matches) continue

    for (const candidate of matches) {
      let end = candidate.length
      while (end > 0 && TRAILING_URL_PUNCT.has(candidate[end - 1])) end -= 1
      const cleaned = candidate.slice(0, end)
      let parsed
      try {
        parsed = new URL(cleaned)
      } catch {
        continue
      }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue
      const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
      const pathname = parsed.pathname || '/'
      const provider = VIDEO_PROVIDERS.find((entry) => entry.matches(host, pathname))
      if (!provider) continue
      const href = parsed.toString()
      if (seen.has(href)) continue
      seen.add(href)
      links.push({
        provider: provider.provider,
        label: provider.label,
        host,
        url: href,
      })
    }
  }

  return links
}

function formatUntilToken(raw) {
  const text = String(raw || '').trim()
  const dt = text.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i)
  if (dt) {
    return `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}${dt[7] ? 'Z' : ''}`
  }
  const d = text.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (d) {
    return `${d[1]}-${d[2]}-${d[3]}`
  }
  return null
}

function formatByDayToken(token) {
  const m = String(token || '').trim().toUpperCase().match(/^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/)
  if (!m) return null
  const ordinal = m[1] || ''
  const code = m[2]
  return {
    token: `${ordinal}${code}`,
    ordinal: ordinal ? Number(ordinal) : null,
    day: code,
    label: ordinal ? `${ordinal} ${WEEKDAY_LABELS[code]}` : WEEKDAY_LABELS[code],
  }
}

/**
 * Parses an RFC 5545 RRULE string into a structured human-friendly recurrence descriptor.
 */
export function summarizeRecurrence(rrule) {
  if (typeof rrule !== 'string' || !rrule.trim()) return null
  const raw = rrule.trim().replace(/^RRULE:/i, '')
  const parts = Object.create(null)

  for (const segment of raw.split(';')) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const eqIndex = trimmed.indexOf('=')
    if (eqIndex <= 0) continue
    const key = trimmed.slice(0, eqIndex).trim().toUpperCase()
    const val = trimmed.slice(eqIndex + 1).trim()
    if (val) parts[key] = val
  }

  const freq = (parts.FREQ || '').toUpperCase()
  if (!VALID_FREQS.has(freq)) return null

  const parsedInterval = parts.INTERVAL ? Number.parseInt(parts.INTERVAL, 10) : 1
  const interval = Number.isInteger(parsedInterval) && parsedInterval > 0 ? parsedInterval : 1

  const parsedCount = parts.COUNT ? Number.parseInt(parts.COUNT, 10) : null
  const count = Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : null

  const until = parts.UNTIL ? formatUntilToken(parts.UNTIL) : null

  const byDayEntries = parts.BYDAY
    ? parts.BYDAY.split(',').map(formatByDayToken).filter(Boolean)
    : []
  const byDay = byDayEntries.map((entry) => entry.token)

  const byMonthDay = parts.BYMONTHDAY
    ? parts.BYMONTHDAY.split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isInteger(n) && n !== 0 && n >= -31 && n <= 31)
    : []

  const byMonth = parts.BYMONTH
    ? parts.BYMONTH.split(',')
        .map((n) => Number.parseInt(n.trim(), 10))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 12)
    : []

  const wkst = parts.WKST && Object.hasOwn(WEEKDAY_LABELS, parts.WKST.toUpperCase())
    ? parts.WKST.toUpperCase()
    : null

  const freqMeta = FREQ_LABELS[freq]
  let summary = interval === 1 ? freqMeta.singular : `Every ${interval} ${freqMeta.plural}`
  if (byDayEntries.length > 0) {
    summary += ` on ${byDayEntries.map((entry) => entry.label).join(', ')}`
  }
  if (count !== null) {
    summary += ` · ${count} ${count === 1 ? 'time' : 'times'}`
  } else if (until) {
    summary += ` · until ${until.slice(0, 10)}`
  }

  return {
    freq,
    interval,
    byDay,
    byMonthDay,
    byMonth,
    count,
    until,
    wkst,
    raw,
    summary,
  }
}

/**
 * Parses an RFC 5545 VCALENDAR invite text into a deterministic structured object.
 */
export function parseIcsInvite(icsText) {
  const lines = unfoldIcsLines(icsText)
  if (lines.length === 0) return null

  const stack = []
  let sawCalendar = false
  let method = 'PUBLISH'
  let firstEventProps = null
  let currentEventProps = null
  let currentTimezoneLines = null
  let currentTimezoneId = ''
  const timezones = []
  const vtimezoneOffsets = Object.create(null)

  for (const line of lines) {
    const prop = parsePropertyLine(line)
    if (!prop) continue
    const upperVal = prop.value.trim().toUpperCase()

    if (prop.name === 'BEGIN') {
      if (stack.length >= MAX_COMPONENT_DEPTH) return null
      if (stack.length === 0 && upperVal === 'VCALENDAR') {
        sawCalendar = true
      } else if (stack.length === 1 && stack[0] === 'VCALENDAR') {
        if (upperVal === 'VEVENT' && !firstEventProps) {
          currentEventProps = []
        } else if (upperVal === 'VTIMEZONE') {
          currentTimezoneLines = [line]
          currentTimezoneId = ''
        }
      } else if (currentTimezoneLines) {
        currentTimezoneLines.push(line)
      }
      stack.push(upperVal)
      continue
    }

    if (prop.name === 'END') {
      if (currentTimezoneLines) {
        currentTimezoneLines.push(line)
      }
      const popped = stack.pop()
      if (popped !== upperVal) return null
      if (stack.length === 1 && upperVal === 'VEVENT' && currentEventProps) {
        firstEventProps = currentEventProps
        currentEventProps = null
      } else if (stack.length === 1 && upperVal === 'VTIMEZONE' && currentTimezoneLines) {
        timezones.push({ tzid: currentTimezoneId, lines: currentTimezoneLines })
        currentTimezoneLines = null
        currentTimezoneId = ''
      }
      continue
    }

    if (currentTimezoneLines) {
      currentTimezoneLines.push(line)
      if (stack.length === 2 && stack[1] === 'VTIMEZONE' && prop.name === 'TZID') {
        currentTimezoneId = prop.value.trim()
      } else if (
        currentTimezoneId &&
        stack.length === 3 &&
        (stack[2] === 'STANDARD' || stack[2] === 'DAYLIGHT') &&
        prop.name === 'TZOFFSETTO' &&
        !Object.hasOwn(vtimezoneOffsets, currentTimezoneId)
      ) {
        const offsetMin = parseVtimezoneOffsetMinutes(prop.value)
        if (offsetMin !== null) {
          vtimezoneOffsets[currentTimezoneId] = offsetMin
        }
      }
      continue
    }

    if (stack.length === 1 && stack[0] === 'VCALENDAR' && prop.name === 'METHOD') {
      method = upperVal || 'PUBLISH'
    } else if (stack.length === 2 && stack[1] === 'VEVENT' && currentEventProps) {
      currentEventProps.push(prop)
    }
  }

  if (!sawCalendar || stack.length !== 0 || !firstEventProps) return null

  const getFirst = (name) => firstEventProps.find((p) => p.name === name) || null
  const getAll = (name) => firstEventProps.filter((p) => p.name === name)

  const uid = (getFirst('UID')?.value || '').trim()
  const seqRaw = (getFirst('SEQUENCE')?.value || '0').trim()
  const seqParsed = /^\d+$/.test(seqRaw) ? Number.parseInt(seqRaw, 10) : 0
  const status = (getFirst('STATUS')?.value || '').trim().toUpperCase()
  const summary = unescapeIcsText(getFirst('SUMMARY')?.value || '').trim()
  const description = unescapeIcsText(getFirst('DESCRIPTION')?.value || '')
  const location = unescapeIcsText(getFirst('LOCATION')?.value || '').trim()
  const transp = (getFirst('TRANSP')?.value || 'OPAQUE').trim().toUpperCase()

  const orgProp = getFirst('ORGANIZER')
  const organizerEmail = orgProp ? parseCalendarEmail(orgProp.value) : ''
  const organizer = orgProp && (organizerEmail || orgProp.params.CN)
    ? {
        email: organizerEmail,
        cn: unescapeIcsText(orgProp.params.CN || '').trim(),
        raw: orgProp.value.trim(),
      }
    : null

  const attendees = getAll('ATTENDEE')
    .map((prop) => {
      const email = parseCalendarEmail(prop.value)
      if (!email) return null
      return {
        email,
        cn: unescapeIcsText(prop.params.CN || '').trim(),
        partstat: (prop.params.PARTSTAT || 'NEEDS-ACTION').trim().toUpperCase(),
        role: (prop.params.ROLE || 'REQ-PARTICIPANT').trim().toUpperCase(),
        rsvp: String(prop.params.RSVP || '').trim().toUpperCase() === 'TRUE',
        cutype: (prop.params.CUTYPE || 'INDIVIDUAL').trim().toUpperCase(),
      }
    })
    .filter(Boolean)

  const dtstartProp = getFirst('DTSTART')
  const dtendProp = getFirst('DTEND')
  const durationProp = getFirst('DURATION')
  const recurrenceIdProp = getFirst('RECURRENCE-ID')
  const rruleProp = getFirst('RRULE')

  const dtstart = dtstartProp ? parseIcsDateTime(dtstartProp.value, dtstartProp.params, vtimezoneOffsets) : null
  let dtend = dtendProp ? parseIcsDateTime(dtendProp.value, dtendProp.params, vtimezoneOffsets) : null

  if (dtstart && !dtend) {
    const durationMs = durationProp ? parseIcsDurationMs(durationProp.value) : null
    if (durationMs !== null && durationMs > 0) {
      const endUtcMs = dtstart.utcMs + durationMs
      const endNaiveMs = dtstart.naiveMs + durationMs
      dtend = {
        raw: '',
        kind: dtstart.kind,
        allDay: dtstart.allDay,
        timeZone: dtstart.timeZone,
        wallClock: new Date(endNaiveMs).toISOString().slice(0, dtstart.allDay ? 10 : 19),
        iso: dtstart.kind === 'utc' ? new Date(endUtcMs).toISOString() : new Date(endNaiveMs).toISOString().slice(0, 19),
        utcMs: endUtcMs,
        naiveMs: endNaiveMs,
      }
    } else if (dtstart.allDay) {
      const dayMs = 24 * 60 * 60 * 1000
      const endDate = new Date(dtstart.utcMs + dayMs)
      const endKey = `${endDate.getFullYear()}-${String(endDate.getMonth() + 1).padStart(2, '0')}-${String(endDate.getDate()).padStart(2, '0')}`
      dtend = {
        raw: '',
        kind: 'date',
        allDay: true,
        timeZone: null,
        wallClock: endKey,
        iso: endKey,
        utcMs: endDate.getTime(),
        naiveMs: dtstart.naiveMs + dayMs,
      }
    } else {
      dtend = { ...dtstart }
    }
  }

  const rrule = rruleProp ? rruleProp.value.trim() : null
  const recurrence = rrule ? summarizeRecurrence(rrule) : null

  const conferenceSources = [
    location,
    description,
    getFirst('URL')?.value || '',
    getFirst('X-GOOGLE-CONFERENCE')?.value || '',
    getFirst('X-MICROSOFT-SKYPETEAMSMEETINGURL')?.value || '',
    ...getAll('CONFERENCE').map((p) => p.value),
  ]
  const meetingLinks = extractMeetingLinks(...conferenceSources)

  const recurrenceId = recurrenceIdProp
    ? {
        raw: recurrenceIdProp.value.trim(),
        params: recurrenceIdProp.rawParams,
        parsed: parseIcsDateTime(recurrenceIdProp.value, recurrenceIdProp.params, vtimezoneOffsets),
      }
    : null

  return {
    method,
    uid,
    sequence: seqParsed,
    status,
    isCancelled: method === 'CANCEL' || status === 'CANCELLED',
    summary,
    description,
    location,
    transp,
    organizer,
    attendees,
    dtstart,
    dtend,
    dtstartRawParams: dtstartProp?.rawParams || '',
    dtendRawParams: dtendProp?.rawParams || '',
    startMs: dtstart ? dtstart.utcMs : null,
    endMs: dtend ? dtend.utcMs : null,
    allDay: Boolean(dtstart?.allDay),
    timeZone: dtstart?.timeZone || null,
    rrule,
    recurrence,
    recurrenceId,
    dtstamp: getFirst('DTSTAMP')?.value?.trim() || null,
    meetingLinks,
    timezones,
  }
}

function resolveTimestampMs(value, timeZone = '') {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime()
  if (value && typeof value === 'object' && typeof value.utcMs === 'number' && Number.isFinite(value.utcMs)) {
    return value.utcMs
  }
  if (typeof value !== 'string' || !value.trim()) return null
  const str = value.trim()

  // Full RFC 5545 timestamp string
  if (/^\d{8}(?:T\d{6}Z?)?$/i.test(str)) {
    const parsed = parseIcsDateTime(str, timeZone ? { TZID: timeZone } : {})
    return parsed ? parsed.utcMs : null
  }

  // ISO with explicit Z or timezone offset
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const parsed = Date.parse(str)
    return Number.isFinite(parsed) ? parsed : null
  }

  // ISO local date-time (e.g. "2027-03-15T10:00" or "2027-03-15T10:00:00")
  const isoDt = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (isoDt) {
    const zone = resolveTimeZone(timeZone)
    if (zone) {
      const base = instantForWallTime(`${isoDt[1]}-${isoDt[2]}-${isoDt[3]}T${isoDt[4]}:${isoDt[5]}`, zone)
      if (Number.isFinite(base)) return base + Number(isoDt[6] || 0) * 1000
    }
    return new Date(
      Number(isoDt[1]),
      Number(isoDt[2]) - 1,
      Number(isoDt[3]),
      Number(isoDt[4]),
      Number(isoDt[5]),
      Number(isoDt[6] || 0),
      0,
    ).getTime()
  }

  // ISO date-only ("YYYY-MM-DD")
  const isoDate = str.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (isoDate) {
    return new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]), 0, 0, 0, 0).getTime()
  }

  return null
}

function normalizeComparableEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const card = raw.card && typeof raw.card === 'object' ? raw.card : raw
  const uid = String(raw.uid ?? card.uid ?? '').trim()
  const title = String(raw.title ?? card.title ?? raw.summary ?? card.summary ?? '').trim()
  const status = String(raw.status ?? card.status ?? '').trim().toUpperCase()
  const method = String(raw.method ?? '').trim().toUpperCase()
  const transp = String(raw.transp ?? card.transp ?? 'OPAQUE').trim().toUpperCase()
  const busy = raw.busy !== undefined ? raw.busy !== false : card.busy !== false
  const timeZone = String(raw.timeZone ?? card.timeZone ?? '').trim()
  const endTimeZone = String(raw.endTimeZone ?? card.endTimeZone ?? timeZone).trim()

  const startMs =
    (typeof raw.realStart === 'number' && Number.isFinite(raw.realStart) ? raw.realStart : null)
    ?? (typeof raw.startMs === 'number' && Number.isFinite(raw.startMs) ? raw.startMs : null)
    ?? resolveTimestampMs(raw.dtstart ?? raw.start ?? card.start, timeZone)

  let endMs =
    (typeof raw.realEnd === 'number' && Number.isFinite(raw.realEnd) ? raw.realEnd : null)
    ?? (typeof raw.endMs === 'number' && Number.isFinite(raw.endMs) ? raw.endMs : null)
    ?? resolveTimestampMs(raw.dtend ?? raw.end ?? card.end, endTimeZone)

  const allDay = Boolean(raw.allDay ?? card.allDay)
  if (allDay && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs <= startMs) {
    endMs = startMs + 24 * 60 * 60 * 1000
  }

  return {
    uid,
    title,
    status,
    method,
    transp,
    busy,
    allDay,
    startMs,
    endMs,
    raw,
  }
}

/**
 * Detects exact overlaps and adjacent back-to-back events (within 15 min by default)
 * against local calendar events, ignoring cancelled events, free/transparent events,
 * or events matching the invite's own UID.
 */
export function detectCalendarConflicts(invite, existingEvents = [], options = {}) {
  const empty = {
    hasConflicts: false,
    hasAdjacent: false,
    overlaps: [],
    adjacent: [],
    conflicts: [],
  }

  const target = normalizeComparableEvent(invite)
  if (!target) return empty
  if (target.status === 'CANCELLED' || target.method === 'CANCEL') return empty
  if (!Number.isFinite(target.startMs) || !Number.isFinite(target.endMs) || target.endMs <= target.startMs) {
    return empty
  }
  if (!Array.isArray(existingEvents) || existingEvents.length === 0) return empty

  const adjacentWindowMs =
    typeof options.adjacentWindowMs === 'number' && options.adjacentWindowMs >= 0
      ? options.adjacentWindowMs
      : DEFAULT_ADJACENT_WINDOW_MS

  const overlaps = []
  const adjacent = []

  for (const item of existingEvents) {
    const existing = normalizeComparableEvent(item)
    if (!existing) continue
    if (existing.status === 'CANCELLED' || existing.method === 'CANCEL') continue
    if (!existing.busy || existing.transp === 'TRANSPARENT') continue
    if (target.uid && existing.uid && existing.uid === target.uid) continue
    if (!Number.isFinite(existing.startMs) || !Number.isFinite(existing.endMs)) continue
    if (existing.endMs <= existing.startMs) continue

    // Exact overlap on half-open intervals [start, end)
    if (target.startMs < existing.endMs && existing.startMs < target.endMs) {
      const overlapStart = Math.max(target.startMs, existing.startMs)
      const overlapEnd = Math.min(target.endMs, existing.endMs)
      overlaps.push({
        kind: 'overlap',
        uid: existing.uid,
        title: existing.title,
        startMs: existing.startMs,
        endMs: existing.endMs,
        overlapMinutes: Math.max(1, Math.round((overlapEnd - overlapStart) / 60000)),
        event: item,
      })
      continue
    }

    // Back-to-back before invite
    const gapBefore = target.startMs - existing.endMs
    if (gapBefore >= 0 && gapBefore <= adjacentWindowMs) {
      adjacent.push({
        kind: 'adjacent',
        relation: 'before',
        uid: existing.uid,
        title: existing.title,
        startMs: existing.startMs,
        endMs: existing.endMs,
        gapMinutes: Math.round(gapBefore / 60000),
        event: item,
      })
      continue
    }

    // Back-to-back after invite
    const gapAfter = existing.startMs - target.endMs
    if (gapAfter >= 0 && gapAfter <= adjacentWindowMs) {
      adjacent.push({
        kind: 'adjacent',
        relation: 'after',
        uid: existing.uid,
        title: existing.title,
        startMs: existing.startMs,
        endMs: existing.endMs,
        gapMinutes: Math.round(gapAfter / 60000),
        event: item,
      })
    }
  }

  overlaps.sort((a, b) => a.startMs - b.startMs || a.title.localeCompare(b.title))
  adjacent.sort((a, b) => a.gapMinutes - b.gapMinutes || a.startMs - b.startMs)

  return {
    hasConflicts: overlaps.length > 0,
    hasAdjacent: adjacent.length > 0,
    overlaps,
    adjacent,
    conflicts: [...overlaps, ...adjacent],
  }
}

function sanitizeParamValue(value) {
  return String(value ?? '').replace(/[\r\n"]/g, '').replace(ICS_DISALLOWED_CTL_RE, '').trim()
}

function sanitizeTzidParam(value) {
  return sanitizeParamValue(value).replace(/[;:]/g, '')
}

function sanitizeSingleLine(value) {
  return String(value ?? '').replace(/[\r\n]/g, '').replace(ICS_DISALLOWED_CTL_RE, '').trim()
}

function sanitizeDateParams(rawParams) {
  const cleaned = sanitizeSingleLine(rawParams)
  if (!cleaned || !cleaned.startsWith(';')) return ''
  // Reject any colon outside double quotes to prevent property-value delimiter injection.
  let inQuotes = false
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]
    if (ch === '"') inQuotes = !inQuotes
    else if (ch === ':' && !inQuotes) return ''
  }
  return inQuotes ? '' : cleaned
}

function formatUtcTimestamp(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date()
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function formatDatePropertyLine(name, parsedDate, rawParams = '') {
  if (!parsedDate || !parsedDate.raw) return null
  const value = sanitizeSingleLine(parsedDate.raw).replace(/[;:]/g, '')
  if (!value) return null
  const safeRawParams = rawParams ? sanitizeDateParams(rawParams) : ''
  if (safeRawParams) {
    return `${name}${safeRawParams}:${value}`
  }
  if (parsedDate.allDay) {
    return `${name};VALUE=DATE:${value}`
  }
  if (parsedDate.kind === 'tzid' && parsedDate.timeZone) {
    const safeTzid = sanitizeTzidParam(parsedDate.rawTimeZone || parsedDate.timeZone)
    if (safeTzid) return `${name};TZID=${safeTzid}:${value}`
  }
  return `${name}:${value}`
}

/**
 * Builds a valid RFC 5546 VCALENDAR METHOD:REPLY string with RFC 5545 line folding
 * and CRLF line endings.
 */
export function buildItipReplyIcs(
  invite,
  attendeeEmail,
  partstat = 'ACCEPTED',
  attendeeName = '',
  options = {},
) {
  if (!invite || typeof invite !== 'object') {
    throw new Error('Invite object is required')
  }
  const uid = sanitizeSingleLine(invite.uid)
  if (!uid) {
    throw new Error('Invite UID is required')
  }

  const email = parseCalendarEmail(attendeeEmail)
  if (!email) {
    throw new Error('Valid attendee email is required')
  }

  const normalizedPartstat = String(partstat || '').trim().toUpperCase()
  if (!VALID_PARTSTATS.has(normalizedPartstat)) {
    throw new Error(`Invalid PARTSTAT value: ${partstat}`)
  }

  const sequence = Number.isInteger(invite.sequence) && invite.sequence >= 0 ? invite.sequence : 0
  const now = options.now instanceof Date ? options.now : new Date()

  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//guvercin//Calendar//EN',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    'METHOD:REPLY',
  ]

  // Include matching VTIMEZONE if referenced by DTSTART or RECURRENCE-ID
  const referencedTzids = new Set()
  if (invite.dtstart?.kind === 'tzid') {
    referencedTzids.add(invite.dtstart.rawTimeZone || invite.dtstart.timeZone)
  }
  if (invite.recurrenceId?.parsed?.kind === 'tzid') {
    referencedTzids.add(invite.recurrenceId.parsed.rawTimeZone || invite.recurrenceId.parsed.timeZone)
  }
  if (Array.isArray(invite.timezones) && referencedTzids.size > 0) {
    for (const tz of invite.timezones) {
      if (tz && referencedTzids.has(tz.tzid) && Array.isArray(tz.lines)) {
        const safeTzLines = []
        for (const rawTzLine of tz.lines) {
          if (typeof rawTzLine !== 'string' || /[\r\n]/.test(rawTzLine)) continue
          const cleanTzLine = sanitizeSingleLine(rawTzLine)
          if (cleanTzLine && SAFE_VTIMEZONE_LINE_RE.test(cleanTzLine)) {
            safeTzLines.push(cleanTzLine)
          }
        }
        if (
          safeTzLines.length >= 2
          && safeTzLines[0].toUpperCase() === 'BEGIN:VTIMEZONE'
          && safeTzLines[safeTzLines.length - 1].toUpperCase() === 'END:VTIMEZONE'
        ) {
          lines.push(...safeTzLines)
        }
      }
    }
  }

  lines.push('BEGIN:VEVENT')
  lines.push(`UID:${uid}`)
  lines.push(`SEQUENCE:${sequence}`)
  lines.push(`DTSTAMP:${formatUtcTimestamp(now)}`)

  const dtstartLine = formatDatePropertyLine('DTSTART', invite.dtstart, invite.dtstartRawParams)
  if (dtstartLine) lines.push(dtstartLine)

  const dtendLine = formatDatePropertyLine('DTEND', invite.dtend, invite.dtendRawParams)
  if (dtendLine) lines.push(dtendLine)

  if (invite.recurrenceId?.raw) {
    const recParams = invite.recurrenceId.params ? sanitizeDateParams(invite.recurrenceId.params) : ''
    const recVal = sanitizeSingleLine(invite.recurrenceId.raw).replace(/[;:]/g, '')
    if (recVal) lines.push(`RECURRENCE-ID${recParams}:${recVal}`)
  }

  if (invite.summary) {
    lines.push(`SUMMARY:${escapeIcsText(invite.summary)}`)
  }

  const organizerEmail = invite.organizer?.email ? parseCalendarEmail(invite.organizer.email) : ''
  if (organizerEmail) {
    const orgCn = sanitizeParamValue(invite.organizer?.cn)
    lines.push(
      orgCn
        ? `ORGANIZER;CN="${orgCn}":mailto:${organizerEmail}`
        : `ORGANIZER:mailto:${organizerEmail}`,
    )
  }

  const cleanCn = sanitizeParamValue(attendeeName)
  const attendeeParams = [
    ...(cleanCn ? [`CN="${cleanCn}"`] : []),
    `PARTSTAT=${normalizedPartstat}`,
  ].join(';')
  lines.push(`ATTENDEE;${attendeeParams}:mailto:${email}`)

  if (options.comment && String(options.comment).trim()) {
    lines.push(`COMMENT:${escapeIcsText(String(options.comment).trim())}`)
  }

  lines.push('END:VEVENT')
  lines.push('END:VCALENDAR')

  return `${lines.map((line) => foldIcsLine(line)).join('\r\n')}\r\n`
}
