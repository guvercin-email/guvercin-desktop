import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatFreeSlots } from './freeSlotsFormat.js'

const slots = [
    { start: '2026-12-28T06:00:00Z', end: '2026-12-28T06:30:00Z', timeZone: 'Europe/Istanbul', title: 'Private meeting' },
    { start: '2026-12-29T12:00:00Z', end: '2026-12-29T12:30:00Z', timeZone: 'Europe/Istanbul', location: 'Private address' },
]

test('formats one localized date and time range per bullet without event fields', () => {
    const english = formatFreeSlots(slots, 'en-US')
    const turkish = formatFreeSlots(slots, 'tr-TR')
    const arabic = formatFreeSlots(slots, 'ar-EG')
    for (const text of [english, turkish, arabic]) {
        assert.equal(text.split('\n').length, 2)
        assert.equal(text.match(/^• /gm).length, 2)
        assert.doesNotMatch(text, /Private/)
    }
    assert.match(english, /Mon.*Dec.*9:00.*9:30.*AM.*GMT\+3/)
    assert.match(turkish, /Ara.*09:00.*09:30.*GMT\+3/)
    assert.match(arabic, /ديسمبر.*٩:٠٠.*٩:٣٠/)
})

test('shows both offsets when a slot crosses a daylight saving change', () => {
    const text = formatFreeSlots([{
        start: '2026-11-01T05:30:00Z', end: '2026-11-01T06:00:00Z', timeZone: 'America/New_York',
    }], 'en-US')
    assert.match(text, /1:30 AM \(GMT-4\).*1:00 AM \(GMT-5\)/)
})

test('accepts local wall times and skips missing, malformed or reversed ranges', () => {
    const slot = { start: '2026-12-28T09:00:00', end: '2026-12-28T09:30:00' }
    const result = formatFreeSlots([null, { start: 'bad', end: slot.end }, { start: slot.end, end: slot.start }, slot], 'en-US')
    assert.match(result, /^• .*9:00.*9:30.*$/)
    assert.equal(formatFreeSlots([], 'en-US'), '')
    assert.equal(formatFreeSlots(undefined, 'en-US'), '')
})
