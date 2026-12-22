import { useTranslation } from 'react-i18next'
import './MailAuthBanner.css'

const AUTH_METHODS = ['SPF', 'DKIM', 'DMARC']

function isOutsideValidity(signer, now = Date.now()) {
  const from = Date.parse(signer?.not_before ?? '')
  const until = Date.parse(signer?.not_after ?? '')
  return (Number.isFinite(from) && now < from) || (Number.isFinite(until) && now > until)
}

// S/MIME details come from the certificate attached to the message, paired with
// offline cryptographic CMS verification from the backend when available.
function SmimeDetails({ smime }) {
  const { t, i18n } = useTranslation()
  const formatDate = (value) => {
    const time = Date.parse(value ?? '')
    return Number.isFinite(time) ? new Date(time).toLocaleString(i18n.language) : null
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
  const badgeClass = sigVerified === true
    ? 'mail-smime__badge mail-smime__badge--valid'
    : sigVerified === false
      ? 'mail-smime__badge mail-smime__badge--invalid'
      : 'mail-smime__badge'
  const statusLabel = sigVerified === true
    ? t('Valid signature')
    : sigVerified === false
      ? t('Signature could not be verified')
      : null
  const rows = signer ? [
    [t('Signer'), signer.common_name],
    [t('Email'), signer.email],
    [t('Organization'), signer.organization],
    [t('Issuer'), signer.issuer],
    [t('Valid from'), formatDate(signer.not_before)],
    [t('Valid until'), formatDate(signer.not_after)],
    [t('Signing time'), formatDate(smime.signed_at)],
    [t('Serial number'), signer.serial, true],
    [t('Fingerprint'), signer.fingerprint_sha256, true],
  ].filter(([, value]) => value) : []

  return (
    <details className="mail-smime">
      <summary className="mail-smime__summary">
        <span className={badgeClass}>{t('S/MIME signed')}</span>
        {statusLabel && <span className="mail-smime__status">{statusLabel}</span>}
        {signer && (signer.common_name || signer.email) && (
          <span className="mail-smime__signer">{signer.common_name || signer.email}</span>
        )}
        <span className="mail-smime__toggle">{t('Certificate details')}</span>
      </summary>
      <div className="mail-smime__body">
        {sigVerified === false && (
          <p className="mail-smime__warning">
            {t('Signature could not be verified')}
            {smime.verification_error ? <> (<code>{smime.verification_error}</code>)</> : null}
          </p>
        )}
        {signer && isOutsideValidity(signer) && (
          <p className="mail-smime__warning">{t('The certificate is outside its validity period.')}</p>
        )}
        {rows.length > 0 ? (
          <dl className="mail-smime__fields">
            {rows.map(([label, value, mono]) => (
              <div key={label} className="mail-smime__field">
                <dt>{label}</dt>
                <dd>{mono ? <code>{value}</code> : value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p>{t('The certificate for this signature is not attached to the message.')}</p>
        )}
        {sigVerified === true ? (
          smime.chain_trusted === false && (
            <p className="mail-smime__note">
              {t('Valid signature')}
              {smime.verification_error ? <> · <code>{smime.verification_error}</code></> : null}
            </p>
          )
        ) : sigVerified === undefined && (
          <p className="mail-smime__note">
            {t('The certificate details are shown as sent. The signature and certificate chain are not verified.')}
          </p>
        )}
      </div>
    </details>
  )
}

export default function MailAuthBanner({ authStatus }) {
  const { t } = useTranslation()
  if (!authStatus) return null

  const failedMethods = AUTH_METHODS.filter((method) => {
    const verdict = authStatus[method.toLowerCase()]
    return verdict === 'fail' || verdict === 'softfail'
  })
  const reasons = []
  if (failedMethods.length > 0) {
    reasons.push(t('Message headers report authentication problems for {{methods}}.', {
      methods: failedMethods.join(', '),
    }))
  }

  const signals = authStatus.signals ?? []
  if (signals.some((signal) => signal.kind === 'display_name_spoof')) {
    reasons.push(t('The sender display name may be impersonating another sender.'))
  }
  if (signals.some((signal) => signal.kind === 'reply_to_mismatch')) {
    reasons.push(t('Replies go to a different domain than the sender.'))
  }
  const smime = authStatus.smime?.kind === 'signed' || authStatus.smime?.kind === 'encrypted'
    ? authStatus.smime
    : null
  if (smime?.signature_verified === false) {
    reasons.push(t('Signature could not be verified'))
  }
  if (smime?.matches_sender === false) {
    reasons.push(t('The signer certificate does not match the sender address.'))
  }
  if (reasons.length === 0 && !smime) return null

  return (
    <>
      {reasons.length > 0 && (
        <div className="mail-auth-banner" role="alert">
          <strong>{t('Sender warning')}</strong>
          <span>{reasons.join(' ')}</span>
        </div>
      )}
      {smime && <SmimeDetails smime={smime} />}
    </>
  )
}
