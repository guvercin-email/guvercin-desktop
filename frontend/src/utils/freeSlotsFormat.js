const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/

function parseBound(value) {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

export function formatFreeSlots(slots, locale) {
  if (!Array.isArray(slots) || !slots.length) return ''

  const options = { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
  const formatters = new Map()
  const lines = []
  for (const slot of slots) {
    const start = parseBound(slot?.start)
    const end = parseBound(slot?.end)
    if (!start || !end || start >= end) continue

    const timeZone = slot.timeZone || undefined
    if (!formatters.has(timeZone)) {
      formatters.set(timeZone, {
        range: new Intl.DateTimeFormat(locale, { ...options, timeZone }),
        offset: new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'shortOffset' }),
      })
    }
    const { range, offset } = formatters.get(timeZone)
    const startOffset = offset.formatToParts(start).find(({ type }) => type === 'timeZoneName').value
    const endOffset = offset.formatToParts(end).find(({ type }) => type === 'timeZoneName').value
    const interval = startOffset === endOffset
      ? `${range.formatRange(start, end)} (${startOffset})`
      : `${range.format(start)} (${startOffset}) – ${range.format(end)} (${endOffset})`
    lines.push(`• ${interval}`)
  }
  return lines.join('\n')
}
