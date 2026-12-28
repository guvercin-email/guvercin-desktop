import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTH_RESULT_LABELS, MAX_EVIDENCE_CHECKS, buildAuthEvidence, normalizeAuthResult, safeEvidenceDomain,
} from './authEvidence.js'

test('none_missing_and_temporary_are_distinct', () => {
  const kinds = [normalizeAuthResult('none'), normalizeAuthResult(undefined), normalizeAuthResult('temperror')]
  assert.deepEqual(kinds, ['none', 'missing', 'temperror'])
  const labels = kinds.map((kind) => AUTH_RESULT_LABELS[kind])
  assert.equal(new Set(labels).size, 3)
  assert.deepEqual(labels, ['Not checked', 'Not reported', 'Temporary error'])
  for (const value of ['neutral', 'policy', 'permerror', 'other', 'garbage', 42]) {
    assert.equal(normalizeAuthResult(value), 'unclear', String(value))
  }
  assert.equal(normalizeAuthResult(' HardFail '), 'fail')
})

test('reads the v0.9.0 flat payload and tells its states apart', () => {
  assert.equal(buildAuthEvidence(undefined).state, 'not_checked')
  assert.equal(buildAuthEvidence({}).state, 'not_checked')
  assert.equal(buildAuthEvidence({ spf: 'pass', dkim: 'pass', dmarc: 'pass' }).state, 'passed')
  assert.equal(buildAuthEvidence({ spf: 'pass', dkim: 'none' }).state, 'incomplete')
  assert.equal(buildAuthEvidence({ spf: 'pass', dkim: 'pass', dmarc: 'other' }).state, 'incomplete')
  assert.equal(buildAuthEvidence({ spf: 'softfail', dkim: 'pass', dmarc: 'pass' }).state, 'warning')
  // A phishing signal is a warning even when every check passes.
  assert.equal(buildAuthEvidence({ spf: 'pass', dkim: 'pass', dmarc: 'pass', signals: [{ kind: 'reply_to_mismatch' }] }).state, 'warning')

  const { rows } = buildAuthEvidence({ spf: 'pass' })
  assert.deepEqual(rows.map(({ method, result }) => [method, result]), [
    ['spf', 'pass'], ['dkim', 'missing'], ['dmarc', 'missing'], ['arc', 'missing'],
  ])
})

test('enriched evidence keeps every DKIM signature, domains and the server name', () => {
  const evidence = buildAuthEvidence({
    spf: 'pass', dkim: 'pass', dmarc: 'pass',
    evidence: {
      authserv_id: 'mx.example.net',
      source: 'unverified_header',
      checks: [
        { method: 'spf', result: 'pass', domain: 'bounce.example.com' },
        { method: 'dkim', result: 'fail', domain: 'old.example.com' },
        { method: 'dkim', result: 'pass', domain: '@example.com' },
        { method: 'dmarc', result: 'pass', domain: 'example.com' },
        { method: 'arc', result: 'temperror' },
        { method: 'x-unknown', result: 'pass', domain: 'evil.example' },
      ],
    },
  })
  assert.equal(evidence.authservId, 'mx.example.net')
  assert.deepEqual(evidence.rows.map(({ method, result, domain }) => [method, result, domain]), [
    ['spf', 'pass', 'bounce.example.com'],
    ['dkim', 'fail', 'old.example.com'],
    ['dkim', 'pass', 'example.com'],
    ['dmarc', 'pass', 'example.com'],
    ['arc', 'temperror', ''],
  ])
  // One failing signature is reported, never hidden behind the passing one.
  assert.equal(evidence.state, 'warning')
  assert.equal(new Set(evidence.rows.map((row) => row.key)).size, evidence.rows.length)
})

test('evidence is bounded and never shows hidden characters', () => {
  const checks = Array.from({ length: 40 }, () => ({ method: 'dkim', result: 'pass', domain: 'example.com' }))
  const evidence = buildAuthEvidence({ evidence: { checks } })
  assert.equal(evidence.rows.filter((row) => row.method === 'dkim').length, MAX_EVIDENCE_CHECKS)
  assert.equal(evidence.truncated, true)

  assert.equal(safeEvidenceDomain('exa\u202emple.com'), '')
  assert.equal(safeEvidenceDomain('example.com\u0000'), '')
  assert.equal(safeEvidenceDomain('not a domain.com'), '')
  assert.equal(safeEvidenceDomain('localhost'), '')
  assert.equal(safeEvidenceDomain('Example.COM.'), 'example.com')
  assert.equal(safeEvidenceDomain('örnek.com.tr'), 'örnek.com.tr')
  assert.equal(buildAuthEvidence({ evidence: { authserv_id: '<script>' } }).authservId, '')
})
