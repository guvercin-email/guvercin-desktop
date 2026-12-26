// Column headers for a compact month grid (the Calendar mini-month).
//
// `weekday: 'narrow'` is ambiguous in many languages: English gives
// "M T W T F S S" and Turkish "P S Ç P C C P" (three P, two C). Where the
// narrow form already names every day uniquely (Arabic, Chinese, Japanese…)
// it is kept; otherwise each day gets the shortest prefix of its `short` name
// (at least two letters) that tells all seven apart: "Mo Tu We Th Fr Sa Su".

// Conventional two-letter forms where a plain prefix reads wrong (Turkish
// "Pzt" → "Pz", "Cmt" → "Cm"). Indexed by Date#getDay(), Sunday first.
const FIXED_LABELS = {
  tr: ['Pa', 'Pt', 'Sa', 'Ça', 'Pe', 'Cu', 'Ct'],
}

// A mini-month column fits about three letters at 10px.
const MAX_LENGTH = 3

function graphemes(text) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment)
  }
  return Array.from(text)
}

function allDistinct(labels) {
  return new Set(labels.map((label) => label.toLocaleLowerCase())).size === labels.length
}

/**
 * @param {Date[]} days seven consecutive dates, in display order
 * @param {string} locale BCP 47 tag
 * @returns {string[]} one label per date
 */
export function compactWeekdayLabels(days, locale) {
  const language = String(locale || '').toLowerCase().split(/[-_]/)[0]
  const fixed = FIXED_LABELS[language]
  if (fixed) return days.map((day) => fixed[day.getDay()])

  const narrow = days.map((day) => day.toLocaleDateString(locale, { weekday: 'narrow' }))
  if (allDistinct(narrow)) return narrow

  const short = days.map((day) => graphemes(day.toLocaleDateString(locale, { weekday: 'short' }).replace(/\.$/, '')))
  for (let length = 2; length <= MAX_LENGTH; length += 1) {
    const labels = short.map((parts) => parts.slice(0, length).join(''))
    if (allDistinct(labels)) return labels
  }
  // Nothing short enough tells the days apart (Burmese): a column is ~30px
  // wide, so keep the narrow form rather than overflow the grid.
  return narrow
}
