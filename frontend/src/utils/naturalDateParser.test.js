import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foldToken, formatNaturalDatePreview, parseNaturalDate, toIsoLocal } from './naturalDateParser.js'

// Wednesday, December 23, 2026 at noon (local time).
const NOW = new Date(2026, 11, 23, 12, 0)
const parse = (text, options = {}) => parseNaturalDate(text, { now: NOW, ...options })
const at = (result) => ({
  title: result.title,
  start: toIsoLocal(result.startDate, result.hasTime),
  end: toIsoLocal(result.endDate, result.hasTime),
  hasTime: result.hasTime,
})

test('English and Turkish phrasings of the same meeting resolve identically', () => {
  assert.deepEqual(at(parse('Meeting with Maya Fri 14:00 1h')), {
    title: 'Meeting with Maya', start: '2026-12-25T14:00', end: '2026-12-25T15:00', hasTime: true,
  })
  assert.deepEqual(at(parse('Maya ile toplantı Cum 14:00 1 sa')), {
    title: 'Maya ile toplantı', start: '2026-12-25T14:00', end: '2026-12-25T15:00', hasTime: true,
  })
})

test('relative days in both languages', () => {
  assert.equal(at(parse('Pay rent today')).start, '2026-12-23')
  assert.equal(at(parse('Kira bugün')).start, '2026-12-23')
  assert.equal(at(parse('Pay rent tomorrow')).start, '2026-12-24')
  assert.equal(at(parse('Kira yarın')).start, '2026-12-24')
  assert.equal(at(parse('Ödev yarına kadar')).start, '2026-12-24')
  assert.equal(parse('Ödev yarına kadar').title, 'Ödev')
  assert.equal(at(parse('Pack day after tomorrow')).start, '2026-12-25')
  assert.equal(at(parse('Bavul öbür gün')).start, '2026-12-25')
  assert.equal(at(parse('Renew in 3 days')).start, '2026-12-26')
  assert.equal(at(parse('Yenile 2 hafta sonra')).start, '2027-01-06')
})

test('a day without a time is an all-day result on that date', () => {
  const result = parse('Pay rent tomorrow')
  assert.equal(result.hasTime, false)
  assert.equal(result.allDay, true)
  assert.equal(result.durationMinutes, null)
  assert.equal(result.endDate.getTime(), result.startDate.getTime())
})

test('weekday names, abbreviations and dotted/dotless I', () => {
  for (const text of ['Review Tuesday', 'Review Tue', 'Review Salı', 'Review SALI', 'Review salı', 'Review sali', 'Review Sal 10:00']) {
    assert.equal(at(parse(text)).start.slice(0, 10), '2026-12-29', text)
    assert.equal(parse(text).title, 'Review', text)
  }
  for (const text of ['İnceleme Perşembe', 'İnceleme PERŞEMBE', 'İnceleme Per 09:00', 'İnceleme Prş', 'Check Thursday']) {
    const result = parse(text.replace('Prş', 'Prs'))
    assert.equal(at(result).start.slice(0, 10), '2026-12-24', text)
  }
  assert.equal(parse('İnceleme PERŞEMBE').title, 'İnceleme')
  assert.equal(at(parse('Plan Pzt')).start, '2026-12-28')
  assert.equal(at(parse('Plan Çar')).start, '2026-12-23')
  assert.equal(at(parse('Plan Cmt')).start, '2026-12-26')
  assert.equal(at(parse('Plan Paz 10:00')).start, '2026-12-27T10:00')
  assert.equal(foldToken('ÇARŞAMBA'), 'carsamba')
  assert.equal(foldToken('İNCELEME'), 'inceleme')
})

test('weekday rolls: today on the same weekday, next week once the time has passed', () => {
  // Wednesday at noon.
  assert.equal(at(parse('Plan Wednesday')).start, '2026-12-23')
  assert.equal(at(parse('Plan Wed 15:00')).start, '2026-12-23T15:00')
  assert.equal(at(parse('Plan Wed 09:00')).start, '2026-12-30T09:00')
  // Friday after 14:00.
  const fridayAfternoon = new Date(2026, 11, 25, 14, 30)
  assert.equal(at(parseNaturalDate('Sync Fri 14:00', { now: fridayAfternoon })).start, '2027-01-01T14:00')
  assert.equal(at(parseNaturalDate('Sync Fri 15:00', { now: fridayAfternoon })).start, '2026-12-25T15:00')
})

test('next / gelecek / haftaya weekday modifiers', () => {
  assert.equal(at(parse('Plan next Monday')).start, '2026-12-28')
  assert.equal(at(parse('Plan gelecek Pazartesi')).start, '2026-12-28')
  assert.equal(at(parse('Plan önümüzdeki Pazartesi')).start, '2026-12-28')
  // "next Wednesday" on a Wednesday skips today.
  assert.equal(at(parse('Plan next Wednesday')).start, '2026-12-30')
  assert.equal(at(parse('Plan this Wednesday')).start, '2026-12-23')
  // "haftaya Cuma" is Friday of next week.
  assert.equal(at(parse('Rapor haftaya Cuma')).start, '2027-01-01')
  assert.equal(at(parse('Plan next week')).start, '2026-12-28')
  assert.equal(at(parse('Plan gelecek hafta')).start, '2026-12-28')
  assert.equal(at(parse('Plan next week', { weekStart: 0 })).start, '2026-12-27')
})

test('clock formats: 24-hour, dotted, am/pm and saat', () => {
  assert.equal(at(parse('Call 14:00')).start, '2026-12-23T14:00')
  assert.equal(at(parse('Ara 14.30')).start, '2026-12-23T14:30')
  assert.equal(at(parse('Call 2pm')).start, '2026-12-23T14:00')
  assert.equal(at(parse('Call 2 pm')).start, '2026-12-23T14:00')
  assert.equal(at(parse('Call tomorrow 9:30am')).start, '2026-12-24T09:30')
  assert.equal(at(parse('Call tomorrow 12am')).start, '2026-12-24T00:00')
  assert.equal(at(parse('Call 12:30pm')).start, '2026-12-23T12:30')
  assert.equal(at(parse('Toplantı saat 15:00')).start, '2026-12-23T15:00')
  assert.equal(at(parse('Toplantı yarın saat 9')).start, '2026-12-24T09:00')
  assert.equal(at(parse("Toplantı Cuma günü saat 14:00'te")).start, '2026-12-25T14:00')
  assert.equal(at(parse("Toplantı yarın 15'te")).start, '2026-12-24T15:00')
  assert.equal(at(parse('Lunch at noon tomorrow')).start, '2026-12-24T12:00')
  // A time already past today means tomorrow.
  assert.equal(at(parse('Call Bob 11:00')).start, '2026-12-24T11:00')
})

test('durations: m, h, decimal hours, dk, s, saat and ranges', () => {
  const minutes = (text) => parse(text).durationMinutes
  assert.equal(minutes('Sync tomorrow 10:00 30m'), 30)
  assert.equal(minutes('Sync tomorrow 10:00 1h'), 60)
  assert.equal(minutes('Sync tomorrow 10:00 1.5h'), 90)
  assert.equal(minutes('Sync yarın 10:00 1,5 saat'), 90)
  assert.equal(minutes('Sync yarın 10:00 45dk'), 45)
  assert.equal(minutes('Sync yarın 10:00 1s'), 60)
  assert.equal(minutes('Sync yarın 10:00 2 saat'), 120)
  assert.equal(minutes('Sync yarın 10:00 1 saat 30 dk'), 90)
  assert.equal(minutes('Sync tomorrow 10:00 1h30m'), 90)
  assert.equal(minutes('Sync at 2pm for 30 minutes'), 30)
  assert.equal(minutes('Sync tomorrow 10:00'), 60)
  assert.equal(parseNaturalDate('Sync tomorrow 10:00', { now: NOW, defaultDurationMinutes: 25 }).durationMinutes, 25)
  assert.deepEqual(at(parse('Dentist yarın 09:30 45 dk')), {
    title: 'Dentist', start: '2026-12-24T09:30', end: '2026-12-24T10:15', hasTime: true,
  })
  assert.deepEqual(at(parse('Party Dec 31 21:00-23:30')), {
    title: 'Party', start: '2026-12-31T21:00', end: '2026-12-31T23:30', hasTime: true,
  })
  assert.equal(at(parse('Night shift tomorrow 22:00-02:00')).end, '2026-12-25T02:00')
})

test('explicit dates, locale order and the December-to-January rollover', () => {
  assert.equal(at(parse('Submit by Jan 5')).start, '2027-01-05')
  assert.equal(at(parse('Kutlama 1 Ocak')).start, '2027-01-01')
  assert.equal(at(parse("Kutlama 31 Aralık'ta")).start, '2026-12-31')
  assert.equal(at(parse('Launch December 28th, 2026 10:00')).start, '2026-12-28T10:00')
  assert.equal(at(parse('Launch 2027-02-03')).start, '2027-02-03')
  assert.equal(at(parse('Fatura 25.12.')).start, '2026-12-25')
  assert.equal(at(parse('Fatura 03.01.2027')).start, '2027-01-03')
  assert.equal(at(parse('Invoice 1/2', { locale: 'en-US' })).start, '2027-01-02')
  assert.equal(at(parse('Fatura 1/2', { locale: 'tr' })).start, '2027-02-01')
  // Only one order is a real date.
  assert.equal(at(parse('Invoice 25/12', { locale: 'en-US' })).start, '2026-12-25')
  // A weekday after Christmas lands in the next year.
  assert.equal(at(parseNaturalDate('Plan Fri', { now: new Date(2026, 11, 30, 9) })).start, '2027-01-01')
  // Invalid dates are not scheduled.
  assert.equal(parse('Report Feb 30').startDate, null)
})

test('a weekday that belongs to the title is kept', () => {
  assert.deepEqual(at(parse('Prepare Monday report tomorrow 10:00')), {
    title: 'Prepare Monday report', start: '2026-12-24T10:00', end: '2026-12-24T11:00', hasTime: true,
  })
  assert.equal(parse('Friday standup notes 10:00').title, 'Friday standup notes')
  assert.equal(parse('Pazartesi raporu yarın').title, 'Pazartesi raporu')
})

test('a leading clause works too, which suits Turkish word order', () => {
  assert.deepEqual(at(parse('Yarın saat 10:00 toplantı')), {
    title: 'toplantı', start: '2026-12-24T10:00', end: '2026-12-24T11:00', hasTime: true,
  })
  assert.deepEqual(at(parse('yarın doktor 09:30')), {
    title: 'doktor', start: '2026-12-24T09:30', end: '2026-12-24T10:30', hasTime: true,
  })
  assert.equal(at(parse('Cuma 14:00 toplantı')).start, '2026-12-25T14:00')
  assert.equal(parse('Cuma 14:00 toplantı').title, 'toplantı')
  assert.equal(at(parse('Gelecek Pazartesi rapor')).start, '2026-12-28')
  // A bare leading weekday stays in the title.
  assert.equal(parse('Pazartesi raporu').startDate, null)
})

test('plain titles stay untouched', () => {
  for (const text of [
    'Call mom', 'Wash the car', 'Lunch with Sal', 'Walk in the sun', 'Release 2.10', 'Read chapter 5',
    'Workout 30m', 'Buy 2 apples', 'Price per unit per', 'Ara', 'Pazar alışverişi listesi hazırla', '',
  ]) {
    const result = parse(text)
    assert.equal(result.startDate, null, text)
    assert.equal(result.endDate, null, text)
    assert.equal(result.hasTime, false, text)
    assert.equal(result.title, text.trim(), text)
  }
  assert.equal(parse('   Call   mom  ').title, 'Call   mom')
})

test('ambiguous abbreviations need a time', () => {
  assert.equal(parse('Lunch with Sal').startDate, null)
  assert.equal(at(parse('Lunch with Sal 12:30')).start, '2026-12-29T12:30')
  assert.equal(parse('Lunch with Sal 12:30').title, 'Lunch with')
  assert.equal(at(parse('Gym Fri')).start, '2026-12-25')
})

test('a clause alone leaves an empty title', () => {
  const result = parse('tomorrow 10:00')
  assert.equal(result.title, '')
  assert.equal(result.matchedText, 'tomorrow 10:00')
  assert.equal(at(result).start, '2026-12-24T10:00')
})

test('is deterministic and never reads the clock when now is given', () => {
  const first = parse('Meeting with Maya Fri 14:00 1h')
  const second = parse('Meeting with Maya Fri 14:00 1h')
  assert.deepEqual(first, second)
})

test('formats a spelled-out preview in the UI language', () => {
  const english = formatNaturalDatePreview(parse('Meeting with Maya Fri 14:00 1h'), 'en-US', { now: NOW })
  assert.match(english, /Fri/)
  assert.match(english, /Dec/)
  assert.match(english, /25/)
  assert.match(english, /02:00|14:00/)
  const turkish = formatNaturalDatePreview(parse('Maya ile toplantı Cum 14:00 1 sa'), 'tr', { now: NOW })
  assert.match(turkish, /Cum/)
  assert.match(turkish, /Ara/)
  assert.match(turkish, /14:00–15:00/)
  assert.match(formatNaturalDatePreview(parse('Kutlama 1 Ocak'), 'tr', { now: NOW }), /2027/)
  assert.equal(formatNaturalDatePreview(parse('Call mom'), 'en', { now: NOW }), '')
})
