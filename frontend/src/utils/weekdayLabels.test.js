import assert from 'node:assert/strict'
import test from 'node:test'
import { compactWeekdayLabels } from './weekdayLabels.js'

// 2024-01-01 is a Monday.
const mondayFirst = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i))
const sundayFirst = Array.from({ length: 7 }, (_, i) => new Date(2023, 11, 31 + i))

test('English and Turkish get unambiguous two-letter weekday headers', () => {
  assert.deepEqual(compactWeekdayLabels(mondayFirst, 'en'), ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'])
  assert.deepEqual(compactWeekdayLabels(mondayFirst, 'tr'), ['Pt', 'Sa', 'Ça', 'Pe', 'Cu', 'Ct', 'Pa'])
  assert.deepEqual(compactWeekdayLabels(sundayFirst, 'tr-TR'), ['Pa', 'Pt', 'Sa', 'Ça', 'Pe', 'Cu', 'Ct'])
})

test('every locale ends up with seven distinct headers', () => {
  for (const locale of ['de', 'fr', 'pt', 'es', 'ru', 'ar', 'ja', 'zh', 'hi', 'th', 'fa', 'ko']) {
    const labels = compactWeekdayLabels(mondayFirst, locale)
    assert.equal(labels.length, 7, locale)
    assert.equal(new Set(labels.map((label) => label.toLocaleLowerCase())).size, 7, `${locale}: ${labels.join(' ')}`)
  }
})
