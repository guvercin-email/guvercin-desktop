// Deterministic English + Turkish quick-add parser for Calendar and Tasks.
//
//   parseNaturalDate('Meeting with Maya Fri 14:00 1h', { now })
//   parseNaturalDate('Maya ile toplantı Cum 14:00 1 sa', { now })
//     → { title, startDate, endDate, hasTime, durationMinutes, matchedText }
//
// The scheduling clause is read from the end of the text (or, failing that,
// from the start, which suits Turkish word order: "Yarın 09:30 doktor"). Text
// outside the clause stays the title, byte for byte, so a weekday that is part
// of the title ("Monday report tomorrow") is never consumed. Text without a
// day or a time parses to `{ title: <input>, startDate: null }`.
//
// Everything is relative to the injected `now` in the runtime's local zone.
// Nothing here reads the clock, the locale or storage on its own.

const DEFAULT_DURATION_MINUTES = 60
const MAX_DURATION_MINUTES = 7 * 24 * 60

// Lower-case, drop the combining dot of "İ" and the Turkish letters' marks, so
// "SALI", "Salı", "sali" and "Çarşamba", "carsamba" all compare equal.
export function foldToken(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\u0307/g, '')
    .replace(/ı/g, 'i')
    .replace(/ç/g, 'c')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
}

// Sunday = 0, matching Date#getDay.
const WEEKDAY_NAMES = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
  pazar: 0, pazartesi: 1, sali: 2, carsamba: 3, persembe: 4, cuma: 5, cumartesi: 6,
}
const WEEKDAY_ABBREVIATIONS = {
  sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6,
  paz: 0, pzt: 1, pts: 1, sal: 2, car: 3, crs: 3, per: 4, prs: 4, cum: 5, cmt: 6, cts: 6,
}
// Abbreviations that are also ordinary words ("the sun", "car", "per", a name
// like "Sal") only count with a time or a "next"/"gelecek" in the same clause.
// "Çar" with its cedilla is unambiguous and is checked before folding.
const AMBIGUOUS_ABBREVIATIONS = new Set(['sun', 'sat', 'mon', 'sal', 'car', 'per', 'cum', 'paz'])

const RELATIVE_DAYS = {
  today: 0, tonight: 0, tomorrow: 1, tmrw: 1, tmr: 1,
  bugun: 0, yarin: 1,
}

const MONTHS = {
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3, may: 4,
  june: 5, jun: 5, july: 6, jul: 6, august: 7, aug: 7, september: 8, sep: 8, sept: 8,
  october: 9, oct: 9, november: 10, nov: 10, december: 11, dec: 11,
  ocak: 0, oca: 0, subat: 1, sub: 1, mart: 2, nisan: 3, nis: 3, mayis: 4,
  haziran: 5, haz: 5, temmuz: 6, tem: 6, agustos: 7, agu: 7, eylul: 8, eyl: 8,
  ekim: 9, eki: 9, kasim: 10, kas: 10, aralik: 11, ara: 11,
}

// "next Friday" / "gelecek Cuma": the first one after today, never today.
const NEXT_MODIFIERS = new Set(['next', 'coming', 'gelecek', 'onumuzdeki', 'sonraki'])
// "this Friday" / "bu Cuma": today or the next one.
const THIS_MODIFIERS = new Set(['this', 'bu'])
// "haftaya Cuma": Friday of next week.
const NEXT_WEEK_MODIFIERS = new Set(['haftaya'])

const CONNECTORS = new Set(['at', '@', 'on', 'by', 'due', 'until', 'from', ',', '-', '–', '—'])
const DAY_FOLLOWERS = new Set(['gunu', 'kadar'])

// Turkish case endings: "yarına", "Cuma'ya", "15:00'te", "Aralık'ta".
const TR_SUFFIXES = ['nden', 'ndan', 'nde', 'nda', 'den', 'dan', 'ten', 'tan', 'ye', 'ya', 'de', 'da', 'te', 'ta', 'e', 'a']
const APOSTROPHE = /['’]/

const MINUTE_UNITS = new Set(['m', 'min', 'mins', 'minute', 'minutes', 'dk', 'dak', 'dakika'])
const HOUR_UNITS = new Set(['h', 'hr', 'hrs', 'hour', 'hours', 's', 'sa', 'saat'])

const pad = (value) => String(value).padStart(2, '0')

function tokenize(text) {
  const tokens = []
  for (const match of text.matchAll(/\S+/gu)) {
    const raw = match[0]
    // Trailing commas and semicolons never belong to a word; a trailing dot is
    // kept on the raw token so "25.12." can still read as a date.
    const bare = raw.replace(/[,;]+$/u, '')
    tokens.push({
      raw,
      bare,
      // Separators keep their own glyph so they can join a clause.
      key: foldToken(bare.length > 1 ? bare.replace(/\.$/u, '') : bare),
      start: match.index,
      end: match.index + raw.length,
    })
  }
  return tokens
}

// Strip a Turkish case ending, preferring the apostrophe form. A stripped
// stem must keep four letters, so "Mara" never becomes "Mar" (March).
function withoutSuffix(key) {
  const [head, tail] = key.split(APOSTROPHE)
  if (tail !== undefined) return [head]
  const options = [key]
  for (const suffix of TR_SUFFIXES) {
    if (key.length - suffix.length >= 4 && key.endsWith(suffix)) options.push(key.slice(0, -suffix.length))
  }
  return options
}

function lookupWeekday(token) {
  const head = token.key.split(APOSTROPHE)[0]
  if (Object.hasOwn(WEEKDAY_ABBREVIATIONS, head)) {
    const original = token.bare.split(APOSTROPHE)[0].toLowerCase()
    return {
      weekday: WEEKDAY_ABBREVIATIONS[head],
      ambiguous: AMBIGUOUS_ABBREVIATIONS.has(head) && /^[a-z]+\.?$/.test(original),
    }
  }
  for (const candidate of withoutSuffix(token.key)) {
    if (Object.hasOwn(WEEKDAY_NAMES, candidate)) return { weekday: WEEKDAY_NAMES[candidate], ambiguous: false }
  }
  return null
}

function lookupRelativeDay(token) {
  for (const candidate of withoutSuffix(token.key)) {
    if (Object.hasOwn(RELATIVE_DAYS, candidate)) return RELATIVE_DAYS[candidate]
  }
  return null
}

function lookupMonth(token) {
  if (!token || /^\d/.test(token.key)) return null
  for (const candidate of withoutSuffix(token.key)) {
    if (Object.hasOwn(MONTHS, candidate)) return MONTHS[candidate]
  }
  return null
}

function dayOfMonth(token) {
  if (!token) return null
  const match = token.key.split(APOSTROPHE)[0].match(/^(\d{1,2})(?:st|nd|rd|th|\.)?$/)
  if (!match) return null
  const day = Number(match[1])
  return day >= 1 && day <= 31 ? day : null
}

function yearOf(token) {
  if (!token) return null
  const match = token.key.match(/^(\d{4})$/)
  if (!match) return null
  const year = Number(match[1])
  return year >= 1970 && year <= 2200 ? year : null
}

function normalizeYear(value) {
  if (value == null) return null
  const year = Number(value)
  return value.length === 2 ? 2000 + year : year
}

// A clock time in one token: 14:00, 9:30am, 2pm, 14.30 (dotted), with an
// optional Turkish ending ("15:00'te"). Returns minutes past midnight.
function parseClock(text, { allowBareHour = false } = {}) {
  const [head, tail] = text.split(APOSTROPHE)
  const value = head.toLowerCase().replace(/\.$/, '')
  const meridiem = (hour, marker) => {
    if (!marker) return hour
    if (hour < 1 || hour > 12) return null
    const pm = marker.startsWith('p')
    return (hour % 12) + (pm ? 12 : 0)
  }
  let match = value.match(/^(\d{1,2})([:.])(\d{2})(a\.?m|p\.?m|a|p)?$/)
  if (match) {
    const hour = meridiem(Number(match[1]), match[4])
    const minute = Number(match[3])
    if (hour == null || hour > 23 || minute > 59) return null
    return { minutes: hour * 60 + minute, dotted: match[2] === '.', singleDigit: match[1].length === 1 && !match[4] }
  }
  match = value.match(/^(\d{1,2})(a\.?m|p\.?m)$/)
  if (match) {
    const hour = meridiem(Number(match[1]), match[2])
    return hour == null ? null : { minutes: hour * 60, dotted: false }
  }
  match = value.match(/^(\d{1,2})$/)
  // "15'te" / "9'da" or a number after "saat".
  if (match && (allowBareHour || tail !== undefined)) {
    const hour = Number(match[1])
    return hour <= 23 ? { minutes: hour * 60, dotted: false } : null
  }
  if (value === 'noon' || value === 'oglen' || value === 'ogle') return { minutes: 12 * 60, dotted: false }
  if (value === 'midnight') return { minutes: 0, dotted: false }
  return null
}

function parseClockToken(token, options) {
  const folded = foldToken(token.bare)
  return parseClock(folded, options)
}

// 30m, 1h, 1.5h, 1,5h, 45dk, 1s, 1h30, 1h30m.
function parseDurationToken(key) {
  let match = key.match(/^(\d+)h(\d{1,2})(?:m|min|dk)?$/)
  if (match) return Number(match[1]) * 60 + Number(match[2])
  match = key.match(/^(\d+(?:[.,]\d+)?)([a-z]+)$/)
  if (match) return durationFrom(match[1], match[2])
  return null
}

function durationFrom(amount, unit) {
  const value = Number(String(amount).replace(',', '.'))
  if (!Number.isFinite(value) || value <= 0) return null
  if (MINUTE_UNITS.has(unit)) return Math.round(value)
  if (HOUR_UNITS.has(unit)) return Math.round(value * 60)
  return null
}

function isNumberToken(token) {
  return !!token && /^\d+(?:[.,]\d+)?$/.test(token.key)
}

function numericDate(token, monthFirst) {
  const raw = token.bare
  let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (match) return { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) }
  match = raw.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/)
  if (match) {
    const [first, second] = [Number(match[1]), Number(match[2])]
    // Follow the locale's order unless only the other order is a real date.
    let [month, day] = monthFirst ? [first, second] : [second, first]
    if (month > 12 && day <= 12) [month, day] = [day, month]
    return { year: normalizeYear(match[3]), month: month - 1, day }
  }
  match = raw.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})?$/)
  if (match) return { year: normalizeYear(match[3]), month: Number(match[2]) - 1, day: Number(match[1]) }
  // "25.12" is a date only when it cannot be a clock time.
  match = raw.match(/^(\d{1,2})\.(\d{1,2})$/)
  if (match && !parseClock(raw)) return { year: null, month: Number(match[2]) - 1, day: Number(match[1]) }
  return null
}

// Read one scheduling element at `index`. Returns { size, part } or null.
function readElement(tokens, index, context) {
  const token = tokens[index]
  const next = tokens[index + 1]
  const after = tokens[index + 2]
  const key = token.key

  // Multi-word relative days.
  if (key === 'day' && next?.key === 'after' && after && lookupRelativeDay(after) === 1) {
    return { size: 3, part: { kind: 'day', offset: 2 } }
  }
  if ((key === 'obur' || key === 'ertesi') && next && /^gun/.test(next.key)) {
    return { size: 2, part: { kind: 'day', offset: 2 } }
  }
  if (key === 'in' && isNumberToken(next) && after && /^(day|days|week|weeks)$/.test(after.key)) {
    const amount = Number(next.key)
    return { size: 3, part: { kind: 'day', offset: after.key.startsWith('week') ? amount * 7 : amount } }
  }
  if (isNumberToken(token) && next && /^(gun|hafta)$/.test(next.key) && after?.key === 'sonra') {
    const amount = Number(key)
    return { size: 3, part: { kind: 'day', offset: next.key === 'hafta' ? amount * 7 : amount } }
  }

  // "next week" / "gelecek hafta" / bare "haftaya".
  if ((NEXT_MODIFIERS.has(key) && next?.key === 'week') || (NEXT_MODIFIERS.has(key) && next && /^hafta(ya)?$/.test(next.key))) {
    return { size: 2, part: { kind: 'day', nextWeekStart: true } }
  }

  // Modifier + weekday ("next Fri", "gelecek Pazartesi", "haftaya Cuma").
  if ((NEXT_MODIFIERS.has(key) || THIS_MODIFIERS.has(key) || NEXT_WEEK_MODIFIERS.has(key)) && next) {
    const weekday = lookupWeekday(next)
    if (weekday) {
      const mode = NEXT_MODIFIERS.has(key) ? 'after' : NEXT_WEEK_MODIFIERS.has(key) ? 'nextWeek' : 'onOrAfter'
      return { size: 2, part: { kind: 'day', weekday: weekday.weekday, mode, modified: true } }
    }
  }
  if (NEXT_WEEK_MODIFIERS.has(key)) return { size: 1, part: { kind: 'day', nextWeekStart: true } }

  const relative = lookupRelativeDay(token)
  if (relative != null) return { size: 1, part: { kind: 'day', offset: relative } }

  // Month-name dates: "Dec 25", "December 25th, 2026", "25 Aralık", "25 Dec 2026".
  const month = lookupMonth(token)
  if (month != null && dayOfMonth(next) != null) {
    const year = yearOf(after)
    return { size: year ? 3 : 2, part: { kind: 'day', date: { year, month, day: dayOfMonth(next) } } }
  }
  if (dayOfMonth(token) != null && lookupMonth(next) != null) {
    const year = yearOf(after)
    return { size: year ? 3 : 2, part: { kind: 'day', date: { year, month: lookupMonth(next), day: dayOfMonth(token) } } }
  }

  const weekday = lookupWeekday(token)
  if (weekday) return { size: 1, part: { kind: 'day', weekday: weekday.weekday, mode: 'onOrAfter', ambiguous: weekday.ambiguous } }

  if (DAY_FOLLOWERS.has(key)) return { size: 1, part: { kind: 'dayFollower' } }

  // Clock time, with "saat" before it or a separate am/pm after it.
  if (key === 'saat' && next) {
    const clock = parseClockToken(next, { allowBareHour: true })
    if (clock) return { size: 2, part: { kind: 'time', ...clock, saat: true } }
  }
  if (/^\d{1,2}(?::\d{2})?$/.test(token.bare) && next && /^(am|pm|a\.m\.?|p\.m\.?)$/.test(next.key)) {
    const clock = parseClock(`${token.bare}${next.key.replace(/\./g, '')}`)
    if (clock) return { size: 2, part: { kind: 'time', ...clock } }
  }
  const range = token.bare.match(/^([^–—-]+)[–—-]([^–—-]+)$/)
  if (range) {
    const first = parseClock(foldToken(range[1]))
    const second = parseClock(foldToken(range[2]))
    if (first && second) return { size: 1, part: { kind: 'time', ...first, endMinutes: second.minutes } }
  }
  const clock = parseClockToken(token)
  if (clock) return { size: 1, part: { kind: 'time', ...clock } }

  const date = numericDate(token, context.monthFirst)
  if (date) return { size: 1, part: { kind: 'day', date } }

  // Durations, with an optional "for" in English.
  if (key === 'for' && next) {
    const inner = readDuration(tokens, index + 1)
    if (inner) return { size: inner.size + 1, part: inner.part }
  }
  const duration = readDuration(tokens, index)
  if (duration) return duration

  if (CONNECTORS.has(key)) return { size: 1, part: { kind: 'connector' } }
  return null
}

function readDuration(tokens, index) {
  const token = tokens[index]
  const next = tokens[index + 1]
  const single = parseDurationToken(token.key)
  if (single) return { size: 1, part: { kind: 'duration', minutes: single } }
  if (isNumberToken(token) && next) {
    const minutes = durationFrom(token.key, next.key)
    if (minutes) return { size: 2, part: { kind: 'duration', minutes } }
  }
  return null
}

// Parse a run of tokens that must be a scheduling clause from start to end.
function parseClause(tokens, context) {
  if (!tokens.length) return null
  const parts = []
  let index = 0
  while (index < tokens.length) {
    const element = readElement(tokens, index, context)
    if (!element) return null
    parts.push(element.part)
    index += element.size
  }

  const days = parts.filter((part) => part.kind === 'day')
  const times = parts.filter((part) => part.kind === 'time')
  const durations = parts.filter((part) => part.kind === 'duration')
  const explicitDates = days.filter((part) => part.date)
  // One day (an explicit date may name its weekday too), one time.
  if (days.length - explicitDates.length > 1 || explicitDates.length > 1) return null
  if (explicitDates.length && days.length > 1 && days.some((part) => part.offset != null || part.nextWeekStart)) return null
  if (times.length > 1) return null
  if (!days.length && !times.length) return null
  if (times[0]?.endMinutes != null && durations.length) return null
  // Separators and "günü"/"kadar" cannot open or close a clause on their own.
  if (parts[parts.length - 1].kind === 'connector') return null
  if (parts[0].kind === 'dayFollower') return null

  const time = times[0] || null
  const day = explicitDates[0] || days[0] || null
  if (day?.ambiguous && !time) return null
  // "Release 2.10" is a version, not a time; "14.30" and "saat 9.30" are times.
  if (time?.dotted && time.singleDigit && !time.saat) return null

  const durationMinutes = durations.reduce((sum, part) => sum + part.minutes, 0) || null
  if (durationMinutes != null && durationMinutes > MAX_DURATION_MINUTES) return null
  return { day, time, durationMinutes, parts }
}

// Only "today"/"tomorrow"-style words may open a phrase whose time comes at
// the end ("yarın doktor 09:30"). A weekday at the start stays in the title:
// "Friday standup notes 10:00" is a note about Friday's standup.
function isRelativeDayOnly(clause) {
  return !!clause && !clause.time && !clause.durationMinutes && clause.day?.offset != null
    && clause.parts.every((part) => part.kind !== 'day' || part.offset != null)
}

function startOfDay(date) {
  const copy = new Date(date)
  copy.setHours(0, 0, 0, 0)
  return copy
}

function addDays(date, amount) {
  const copy = new Date(date)
  copy.setDate(copy.getDate() + amount)
  return copy
}

function resolveDay(day, time, now, weekStart) {
  const today = startOfDay(now)
  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  if (!day) {
    // A bare time that has already passed today means tomorrow.
    return time && time.minutes <= nowMinutes ? addDays(today, 1) : today
  }
  if (day.date) {
    const { month, day: dayNumber } = day.date
    let year = day.date.year ?? today.getFullYear()
    let candidate = new Date(year, month, dayNumber)
    if (candidate.getMonth() !== month || candidate.getDate() !== dayNumber) return null
    if (day.date.year == null && candidate < today) {
      year += 1
      candidate = new Date(year, month, dayNumber)
      if (candidate.getMonth() !== month) return null
    }
    return candidate
  }
  if (day.offset != null) return addDays(today, day.offset)
  const weekOffset = (today.getDay() - weekStart + 7) % 7
  const nextWeek = addDays(today, 7 - weekOffset)
  if (day.nextWeekStart) return nextWeek
  if (day.mode === 'nextWeek') return addDays(nextWeek, (day.weekday - weekStart + 7) % 7)
  let diff = (day.weekday - today.getDay() + 7) % 7
  if (diff === 0 && day.mode === 'after') diff = 7
  // Today's weekday with a time that has passed rolls to next week.
  if (diff === 0 && time && time.minutes <= nowMinutes) diff = 7
  return addDays(today, diff)
}

function usesMonthFirst(locale) {
  const tag = String(locale || '').toLowerCase()
  return tag === 'en' || tag === 'en-us' || tag.startsWith('en-us-') || tag === 'en-ph' || tag === 'fil'
}

function cleanTitle(text) {
  return text
    .replace(/^[\s,;:–—-]+/u, '')
    .replace(/[\s,;:–—@-]+$/u, '')
}

function buildResult(input, clause, { title, matchedText, now, weekStart, defaultDurationMinutes }) {
  const base = resolveDay(clause.day, clause.time, now, weekStart)
  if (!base) return null
  const hasTime = !!clause.time
  const startDate = new Date(base)
  let endDate
  let durationMinutes = null
  if (hasTime) {
    startDate.setHours(Math.floor(clause.time.minutes / 60), clause.time.minutes % 60, 0, 0)
    if (clause.time.endMinutes != null) {
      endDate = new Date(base)
      endDate.setHours(Math.floor(clause.time.endMinutes / 60), clause.time.endMinutes % 60, 0, 0)
      if (endDate <= startDate) endDate = addDays(endDate, 1)
      durationMinutes = Math.round((endDate - startDate) / 60000)
    } else {
      durationMinutes = clause.durationMinutes || defaultDurationMinutes
      endDate = new Date(startDate.getTime() + durationMinutes * 60000)
    }
  } else {
    endDate = new Date(startDate)
  }
  return {
    title,
    startDate,
    endDate,
    hasTime,
    allDay: !hasTime,
    durationMinutes,
    matchedText,
    input,
  }
}

/**
 * Parse a quick-add phrase.
 *
 * @param {string} input
 * @param {{ now?: Date, locale?: string, weekStart?: number, defaultDurationMinutes?: number }} [options]
 * @returns {{ title: string, startDate: Date|null, endDate: Date|null, hasTime: boolean,
 *   allDay: boolean, durationMinutes: number|null, matchedText: string, input: string }}
 */
export function parseNaturalDate(input, options = {}) {
  const text = typeof input === 'string' ? input : ''
  const now = options.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date()
  const weekStart = options.weekStart === 0 ? 0 : 1
  const defaultDurationMinutes = Number(options.defaultDurationMinutes) > 0
    ? Number(options.defaultDurationMinutes)
    : DEFAULT_DURATION_MINUTES
  const context = { monthFirst: usesMonthFirst(options.locale) }
  const none = {
    title: text.trim(), startDate: null, endDate: null, hasTime: false, allDay: false,
    durationMinutes: null, matchedText: '', input: text,
  }
  const tokens = tokenize(text)
  if (!tokens.length) return none
  const settings = { now, weekStart, defaultDurationMinutes }

  // Longest trailing clause first.
  for (let start = 0; start < tokens.length; start += 1) {
    const trailing = tokens.slice(start)
    const clause = parseClause(trailing, context)
    if (!clause) continue
    // A leading relative day can carry the other half: "yarın doktor 09:30".
    // It must leave at least one word of title between the two halves.
    const head = tokens.slice(0, start)
    for (let end = head.length - 1; end > 0 && !clause.day; end -= 1) {
      const leading = head.slice(0, end)
      if (!isRelativeDayOnly(parseClause(leading, context))) continue
      const combined = parseClause([...leading, ...trailing], context)
      if (!combined) continue
      const result = buildResult(text, combined, {
        ...settings,
        title: cleanTitle(text.slice(leading[leading.length - 1].end, trailing[0].start)),
        matchedText: `${text.slice(leading[0].start, leading[leading.length - 1].end)} ${text.slice(trailing[0].start)}`,
      })
      if (result) return result
    }
    const result = buildResult(text, clause, {
      ...settings,
      title: cleanTitle(text.slice(0, trailing[0].start)),
      matchedText: text.slice(trailing[0].start).trim(),
    })
    if (result) return result
    break
  }

  // Otherwise the longest leading clause: "Yarın saat 10:00 toplantı". A bare
  // weekday does not open a title ("Pazar alışverişi" is also market shopping).
  for (let end = tokens.length - 1; end > 0; end -= 1) {
    const leading = tokens.slice(0, end)
    const clause = parseClause(leading, context)
    if (!clause) continue
    if (!clause.time && clause.day?.weekday != null && !clause.day.modified) continue
    const result = buildResult(text, clause, {
      ...settings,
      title: cleanTitle(text.slice(leading[leading.length - 1].end)),
      matchedText: text.slice(0, leading[leading.length - 1].end).trim(),
    })
    if (result) return result
    break
  }
  return none
}

/** `YYYY-MM-DD` for all-day results, `YYYY-MM-DDTHH:MM` for timed ones. */
export function toIsoLocal(date, withTime) {
  if (!(date instanceof Date)) return ''
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return withTime ? `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}` : day
}

/**
 * Short, fully spelled-out preview such as "Fri, Dec 25 · 14:00–15:00".
 * Returns '' when nothing was detected.
 */
export function formatNaturalDatePreview(result, locale, { now = new Date(), showEnd = true } = {}) {
  if (!result?.startDate) return ''
  const tag = locale || undefined
  const sameYear = result.startDate.getFullYear() === now.getFullYear()
  let datePart
  try {
    datePart = new Intl.DateTimeFormat(tag, {
      weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }),
    }).format(result.startDate)
  } catch {
    datePart = toIsoLocal(result.startDate, false)
  }
  if (!result.hasTime) return datePart
  let timeFormat
  try {
    timeFormat = new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit' })
  } catch {
    timeFormat = { format: (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}` }
  }
  const start = timeFormat.format(result.startDate)
  if (!showEnd || !result.endDate) return `${datePart} · ${start}`
  const crossesDay = startOfDay(result.endDate).getTime() !== startOfDay(result.startDate).getTime()
  const end = timeFormat.format(result.endDate)
  return crossesDay
    ? `${datePart} · ${start}–${formatNaturalDatePreview({ ...result, startDate: result.endDate, hasTime: false }, locale, { now })} ${end}`
    : `${datePart} · ${start}–${end}`
}
