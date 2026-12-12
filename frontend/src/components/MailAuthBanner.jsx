import { useTranslation } from 'react-i18next'
import './MailAuthBanner.css'

const AUTH_METHODS = ['SPF', 'DKIM', 'DMARC']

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
  if (reasons.length === 0) return null

  return (
    <div className="mail-auth-banner" role="status">
      <strong>{t('Sender warning')}</strong>
      <span>{reasons.join(' ')}</span>
    </div>
  )
}
