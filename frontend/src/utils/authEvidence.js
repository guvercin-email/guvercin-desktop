// Sender check evidence (SPF, DKIM, DMARC, ARC) for the reader's
// "Sender checks" card.
//
// Everything here comes from an `Authentication-Results` header that the
// receiving server is expected to have written (see rust-backend mail_auth.rs).
// A sender can forge that header, so nothing in this module ever turns a
// result into trust: it only describes what the header claims, and the card
// always says the source was not verified.
//
// Two payload shapes are read:
// - v0.9.0: flat `spf` / `dkim` / `dmarc` verdicts ('pass', 'fail',
//   'softfail', 'none', 'other'); a method the server did not mention is
//   absent.
// - M04: an optional `evidence` object, `{ authserv_id, source, checks:
//   [{ method, result, domain }], truncated }`, with the raw RFC 8601 result
//   and the domain each check was about.

export const AUTH_EVIDENCE_METHODS = ['spf', 'dkim', 'dmarc', 'arc']

// Hard limits, whatever the backend sends.
export const MAX_EVIDENCE_CHECKS = 16
const MAX_DOMAIN_LENGTH = 253
const MAX_AUTHSERV_LENGTH = 253

export const AUTH_RESULT_LABELS = {
    pass: 'Pass',
    fail: 'Fail',
    softfail: 'Soft fail',
    none: 'Not checked',
    temperror: 'Temporary error',
    unclear: 'Unclear',
    missing: 'Not reported',
}

export const AUTH_METHOD_DESCRIPTIONS = {
    spf: 'Sending server allowed',
    dkim: 'Signature',
    dmarc: 'Domain policy',
    arc: 'Forwarding chain',
}

/**
 * One reported result, reduced to the categories the card tells apart.
 * `missing` means the server said nothing; `none` means it said "none"
 * (nothing to check, e.g. an unsigned message); `temperror` is a transient
 * lookup failure. Unknown, neutral, policy and permerror values are `unclear`.
 */
export function normalizeAuthResult(value) {
    if (value === undefined || value === null || value === '') return 'missing'
    if (typeof value !== 'string') return 'unclear'
    switch (value.trim().toLowerCase()) {
    case 'pass': return 'pass'
    case 'fail':
    case 'hardfail': return 'fail'
    case 'softfail': return 'softfail'
    case 'none': return 'none'
    case 'temperror': return 'temperror'
    default: return 'unclear'
    }
}

// Invisible and control characters (incl. bidi overrides) never reach the UI.
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u
const DOMAIN_LIKE = /^[\p{L}\p{N}](?:[\p{L}\p{N}._-]*[\p{L}\p{N}])?$/u

/** A domain to show beside a result, or '' if it is not a plain host name. */
export function safeEvidenceDomain(value, maxLength = MAX_DOMAIN_LENGTH) {
    if (typeof value !== 'string' || HIDDEN_CHARS.test(value)) return ''
    // DKIM may report an identity (`header.i=@example.com`); keep its domain.
    const raw = value.trim().replace(/^.*@/, '').replace(/\.$/, '')
    if (!raw || raw.length > maxLength || !raw.includes('.')) return ''
    return DOMAIN_LIKE.test(raw) ? raw.toLowerCase() : ''
}

function evidenceChecks(evidence) {
    const checks = Array.isArray(evidence?.checks) ? evidence.checks : []
    const out = []
    for (const check of checks) {
        if (out.length >= MAX_EVIDENCE_CHECKS) break
        const method = typeof check?.method === 'string' ? check.method.trim().toLowerCase().split('/')[0] : ''
        if (!AUTH_EVIDENCE_METHODS.includes(method)) continue
        out.push({ method, result: normalizeAuthResult(check.result), domain: safeEvidenceDomain(check.domain) })
    }
    return { checks: out, cut: checks.length > out.length && checks.length > MAX_EVIDENCE_CHECKS }
}

/**
 * Rows and an overall state for the card.
 *
 * `state`:
 * - 'not_checked': the copy carries no results at all
 * - 'warning': a method reports fail/softfail, or a phishing signal is present
 * - 'passed': SPF, DKIM and DMARC all report pass (still only a header claim)
 * - 'incomplete': anything in between (missing, none, temporary, unclear)
 *
 * Every method appears once at least (as 'missing' when unreported); several
 * DKIM signatures keep one row each.
 */
export function buildAuthEvidence(authStatus) {
    const status = authStatus && typeof authStatus === 'object' ? authStatus : {}
    const evidence = status.evidence && typeof status.evidence === 'object' ? status.evidence : null
    const { checks, cut } = evidenceChecks(evidence)

    const rows = []
    for (const method of AUTH_EVIDENCE_METHODS) {
        const detailed = checks.filter((check) => check.method === method)
        if (detailed.length > 0) {
            detailed.forEach((check, index) => rows.push({ ...check, key: `${method}:${index}` }))
        } else {
            rows.push({ method, result: normalizeAuthResult(status[method]), domain: '', key: `${method}:flat` })
        }
    }

    const signals = Array.isArray(status.signals) ? status.signals.filter((signal) => signal && typeof signal === 'object') : []
    const reported = rows.filter((row) => row.result !== 'missing')
    const failing = rows.some((row) => row.result === 'fail' || row.result === 'softfail')
    const core = ['spf', 'dkim', 'dmarc']
    // DKIM passes when any signature passes, like the backend's flat verdict.
    const corePass = core.every((method) => rows.some((row) => row.method === method && row.result === 'pass'))

    let state
    if (failing || signals.length > 0) state = 'warning'
    else if (reported.length === 0) state = 'not_checked'
    else if (corePass) state = 'passed'
    else state = 'incomplete'

    const authservId = safeEvidenceDomain(evidence?.authserv_id, MAX_AUTHSERV_LENGTH)
        || (typeof evidence?.authserv_id === 'string' && /^[\p{L}\p{N}._-]{1,64}$/u.test(evidence.authserv_id.trim())
            ? evidence.authserv_id.trim() : '')

    return {
        state,
        rows,
        authservId,
        truncated: Boolean(evidence?.truncated) || cut,
        hasEvidence: Boolean(evidence),
    }
}
