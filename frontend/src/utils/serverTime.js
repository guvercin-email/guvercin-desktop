import { uiLocale } from './uiLocale.js'

const SQLITE_UTC = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/

// Milliseconds for a backend timestamp. SQLite's CURRENT_TIMESTAMP is UTC
// written without a zone ("2026-12-22 10:00:00"), which Date.parse would read
// as local time, so such values are marked as UTC first. RFC 3339 values keep
// their own offset.
export function parseServerTimestamp(value) {
    if (value === null || value === undefined || value === '') return null
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    const text = String(value).trim()
    const zoneless = text.match(SQLITE_UTC)
    const parsed = Date.parse(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : text)
    return Number.isFinite(parsed) ? parsed : null
}

// A backend timestamp as local date and time in the interface language.
// Unparseable input is shown as it came.
export function formatServerTimestamp(value, locale = uiLocale(), options = { dateStyle: 'medium', timeStyle: 'short' }) {
    const ms = parseServerTimestamp(value)
    if (ms === null) return value == null ? '' : String(value)
    try {
        return new Date(ms).toLocaleString(locale || undefined, options)
    } catch {
        return new Date(ms).toLocaleString(undefined, options)
    }
}
