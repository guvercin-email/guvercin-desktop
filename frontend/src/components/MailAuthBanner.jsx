import { useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AUTH_METHOD_DESCRIPTIONS, AUTH_RESULT_LABELS, buildAuthEvidence } from '../utils/authEvidence.js'
import './MailAuthBanner.css'

const AUTH_METHODS = ['SPF', 'DKIM', 'DMARC']

// Certificate dates read as dates in the app's language ("12 Mar 2026"), not
// as raw ISO strings or a timestamp with seconds.
function dateFormatter(language, options) {
  try {
    return new Intl.DateTimeFormat(language || undefined, options)
  } catch {
    return new Intl.DateTimeFormat(undefined, options)
  }
}

function isOutsideValidity(signer, now = Date.now()) {
  const from = Date.parse(signer?.not_before ?? '')
  const until = Date.parse(signer?.not_after ?? '')
  return (Number.isFinite(from) && now < from) || (Number.isFinite(until) && now > until)
}

// S/MIME details come from the certificate attached to the message, paired with
// offline cryptographic CMS verification from the backend when available.
function SmimeDetails({ smime, warning, trusted }) {
  const { t, i18n } = useTranslation()
  const dayFormat = dateFormatter(i18n.language, { dateStyle: 'medium' })
  const momentFormat = dateFormatter(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
  const formatDate = (value, format = dayFormat) => {
    const time = Date.parse(value ?? '')
    return Number.isFinite(time) ? format.format(new Date(time)) : null
  }

  if (smime.kind === 'encrypted') {
    return (
      <div className="mail-smime" role="note">
        <div className="mail-smime__summary">
          <span className="mail-smime__badge">{t('S/MIME encrypted')}</span>
          <span>{t('This message is encrypted with S/MIME and cannot be read here.')}</span>
        </div>
      </div>
    )
  }

  const signer = smime.signer
  const sigVerified = smime.signature_verified
  const state = trusted ? 'valid' : warning ? 'invalid' : null
  const badgeClass = state ? `mail-smime__badge mail-smime__badge--${state}` : 'mail-smime__badge'
  const diagnostic = typeof smime.verification_error === 'string' ? smime.verification_error : ''
  const statusLabel = sigVerified === true
    ? t('Valid signature')
    : sigVerified === false
      ? t('Signature could not be verified')
      : null
  const rows = [
    [t('Signer'), signer?.common_name],
    [t('Email'), signer?.email],
    [t('Organization'), signer?.organization],
    [t('Issuer'), signer?.issuer],
    [t('Valid from'), formatDate(signer?.not_before)],
    [t('Valid until'), formatDate(signer?.not_after)],
    [t('Signing time'), formatDate(smime.signed_at, momentFormat)],
    [t('Serial number'), signer?.serial, true],
    [t('Fingerprint'), signer?.fingerprint_sha256, true],
  ].filter(([, value]) => typeof value === 'string' && value)

  return (
    <details className={state ? `mail-smime mail-smime--${state}` : 'mail-smime'}>
      <summary className="mail-smime__summary">
        <span className={badgeClass}>{t('S/MIME signed')}</span>
        {statusLabel && <span className="mail-smime__status">{statusLabel}</span>}
        {signer && (signer.common_name || signer.email) && (
          <bdi className="mail-smime__signer">{signer.common_name || signer.email}</bdi>
        )}
        <span className="mail-smime__toggle">{t('Certificate details')}</span>
      </summary>
      <div className="mail-smime__body">
        {diagnostic && !trusted && (
          <p className="mail-smime__warning"><code dir="auto">{diagnostic}</code></p>
        )}
        {rows.length > 0 && (
          <dl className="mail-smime__fields">
            {rows.map(([label, value, mono]) => (
              <div key={label} className="mail-smime__field">
                <dt>{label}</dt>
                <dd>{mono ? <code dir="ltr">{value}</code> : <bdi>{value}</bdi>}</dd>
              </div>
            ))}
          </dl>
        )}
        {sigVerified !== true && sigVerified !== false && (
          <p className="mail-smime__note">
            {t('The certificate details are shown as sent. The signature and certificate chain are not verified.')}
          </p>
        )}
      </div>
    </details>
  )
}

const EVIDENCE_SUMMARIES = {
  loading: 'Loading sender checks…',
  not_checked: 'This copy has no sender check results',
  passed: 'Reported as passing',
  incomplete: 'Some checks did not pass or were not reported',
  warning: 'Problems reported',
}

// A shape beside every state, so it never rests on colour alone.
const EVIDENCE_MARKS = { loading: '…', not_checked: '○', passed: '✓', incomplete: '–', warning: '!' }

/**
 * The "Sender checks" card: what the receiving server's Authentication-Results
 * header claims for SPF, DKIM, DMARC and ARC, one row per result. It is
 * informational only. It never grants trust, loads images or vouches for a
 * contact, and it always says that the source was not verified. Warnings stay
 * in the separate alert above it, visible whether or not this is open.
 */
export function AuthEvidenceCard({ authStatus, loading = false }) {
  const { t } = useTranslation()
  const baseId = useId()
  const buttonRef = useRef(null)
  const [open, setOpen] = useState(false)
  const evidence = useMemo(() => buildAuthEvidence(authStatus), [authStatus])
  const state = loading ? 'loading' : (authStatus ? evidence.state : 'not_checked')
  const panelId = `${baseId}-panel`
  const canOpen = state !== 'loading'

  const onKeyDown = (event) => {
    if (event.key !== 'Escape' || !open) return
    // Handled here: the reader must not also close the message.
    event.preventDefault()
    setOpen(false)
    buttonRef.current?.focus()
  }

  return (
    <section
      className="mail-auth-evidence"
      data-state={state}
      aria-label={t('Sender checks')}
      aria-busy={state === 'loading' ? 'true' : undefined}
      onKeyDown={onKeyDown}
    >
      <div className="mail-auth-evidence__summary">
        <span className="mail-auth-evidence__mark" aria-hidden="true">{EVIDENCE_MARKS[state]}</span>
        <button
          type="button"
          ref={buttonRef}
          className="mail-auth-evidence__toggle"
          aria-expanded={open}
          aria-controls={panelId}
          disabled={!canOpen}
          onClick={() => setOpen((value) => !value)}
        >
          {t('Sender checks')}
        </button>
        <span className="mail-auth-evidence__state">{t(EVIDENCE_SUMMARIES[state])}</span>
        <span className="mail-auth-evidence__source">{t('Source not verified')}</span>
      </div>
      <div id={panelId} className="mail-auth-evidence__panel" hidden={!open || !canOpen}>
        <p className="mail-auth-evidence__note">
          {t('These results come from a message header that guvercin did not verify. They never make a sender trusted.')}
        </p>
        {state === 'not_checked' ? (
          <p className="mail-auth-evidence__note">{t('This copy has no sender check results')}</p>
        ) : (
          <ul className="mail-auth-evidence__rows">
            {evidence.rows.map((row) => (
              <li key={row.key} className="mail-auth-evidence__row" data-result={row.result}>
                <span className="mail-auth-evidence__method">
                  <span className="mail-auth-evidence__method-name" dir="ltr">{row.method.toUpperCase()}</span>
                  <span className="mail-auth-evidence__method-text">{t(AUTH_METHOD_DESCRIPTIONS[row.method])}</span>
                </span>
                <span className="mail-auth-evidence__result">{t(AUTH_RESULT_LABELS[row.result])}</span>
                {row.domain && <bdi className="mail-auth-evidence__domain">{row.domain}</bdi>}
              </li>
            ))}
          </ul>
        )}
        {evidence.authservId && (
          <p className="mail-auth-evidence__meta">
            {t('Reported by')} <bdi>{evidence.authservId}</bdi>
          </p>
        )}
        {evidence.truncated && (
          <p className="mail-auth-evidence__meta">{t('Only the first results are shown.')}</p>
        )}
      </div>
    </section>
  )
}

/**
 * Sender authentication warnings, S/MIME details and, with `showEvidence`,
 * the "Sender checks" card. Without `showEvidence` the banner keeps its
 * v0.9.0 behaviour and renders nothing for a clean or missing result.
 * `loading` tells a message still on its way apart from one without results.
 */
export default function MailAuthBanner({ authStatus, showEvidence = false, loading = false }) {
  const { t } = useTranslation()
  if (!authStatus && !showEvidence) return null
  const status = authStatus && typeof authStatus === 'object' ? authStatus : {}

  const failedMethods = AUTH_METHODS.filter((method) => {
    const verdict = status[method.toLowerCase()]
    return verdict === 'fail' || verdict === 'softfail'
  })
  const reasons = []
  if (failedMethods.length > 0) {
    reasons.push(t('Message headers report authentication problems for {{methods}}.', {
      methods: failedMethods.join(', '),
    }))
  }

  const signals = Array.isArray(status.signals) ? status.signals : []
  if (signals.some((signal) => signal?.kind === 'display_name_spoof')) {
    reasons.push(t('The sender display name may be impersonating another sender.'))
  }
  if (signals.some((signal) => signal?.kind === 'reply_to_mismatch')) {
    reasons.push(t('Replies go to a different domain than the sender.'))
  }
  const smime = status.smime?.kind === 'signed' || status.smime?.kind === 'encrypted'
    ? status.smime
    : null
  const signatureWarnings = []
  if (smime?.kind === 'signed') {
    if (smime.signature_verified === false) {
      signatureWarnings.push(t('Signature could not be verified'))
    }
    if (smime.matches_sender === false) {
      signatureWarnings.push(t('The signer certificate does not match the sender address.'))
    }
    if (!smime.signer) {
      signatureWarnings.push(t('The certificate for this signature is not attached to the message.'))
    } else if (isOutsideValidity(smime.signer)) {
      signatureWarnings.push(t('The certificate is outside its validity period.'))
    }
    if (smime.chain_trusted === false || (smime.signature_verified === true && smime.chain_trusted !== true)) {
      signatureWarnings.push(t('Certificate trust could not be established.'))
    }
  }
  reasons.push(...signatureWarnings)
  if (reasons.length === 0 && !smime && !showEvidence) return null

  return (
    <>
      {reasons.length > 0 && (
        <div className="mail-auth-banner" role="alert">
          <strong className="mail-auth-banner__title">{t('Sender warning')}</strong>
          {/* One reason per line: the sentences come from different keys and
              are never run together into one unpunctuated string. */}
          <ul className="mail-auth-banner__reasons">
            {reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </div>
      )}
      {showEvidence && <AuthEvidenceCard authStatus={authStatus} loading={loading && !authStatus} />}
      {smime && <SmimeDetails
        smime={smime}
        warning={signatureWarnings.length > 0}
        trusted={smime.signature_verified === true && smime.chain_trusted === true
          && smime.matches_sender === true && signatureWarnings.length === 0}
      />}
    </>
  )
}
