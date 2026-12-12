import test from 'node:test'
import assert from 'node:assert/strict'
import { isAutomaticCheckDue } from './updater.js'

const DAY = 24 * 60 * 60 * 1000

test('the automatic check never runs when switched off', () => {
  assert.equal(isAutomaticCheckDue({ enabled: false, lastCheck: 0, now: DAY * 10 }), false)
})

test('the automatic check runs on first launch', () => {
  assert.equal(isAutomaticCheckDue({ enabled: true, lastCheck: 0, now: 1000 }), true)
})

test('the automatic check runs at most once a day', () => {
  assert.equal(isAutomaticCheckDue({ enabled: true, lastCheck: 1000, now: 1000 + DAY - 1 }), false)
  assert.equal(isAutomaticCheckDue({ enabled: true, lastCheck: 1000, now: 1000 + DAY }), true)
})
