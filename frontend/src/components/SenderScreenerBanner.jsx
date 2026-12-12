import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getSenderDecision, normalizeSenderAddress, setSenderDecision } from '../utils/senderScreener.js'
import './SenderScreenerBanner.css'

/**
 * Asks what to do about a first-time sender. Renders nothing once the sender is
 * approved or blocked, or is a known contact; pass contacts only after they have
 * loaded, or the banner shows for people already in them.
 *
 * The decision is recorded locally. `onDecision(decision, address)` is where the
 * caller acts on it, for example by blocking the sender's mail. With `deferBlock`,
 * a block is left for the caller to record once it has actually happened.
 */
export default function SenderScreenerBanner({ accountId, sender, knownContacts, onDecision, deferBlock = false }) {
  const address = normalizeSenderAddress(sender)
  if (!accountId || !address) return null
  // Keyed, so that an error never carries over to another sender.
  return <Screening key={`${accountId}:${address}`} accountId={accountId} address={address}
    knownContacts={knownContacts} onDecision={onDecision} deferBlock={deferBlock} />
}

function Screening({ accountId, address, knownContacts, onDecision, deferBlock }) {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  // The decision lives in storage; this only re-renders after writing it.
  const [, setRevision] = useState(0)

  if (getSenderDecision(accountId, address, { knownContacts }) !== 'pending') return null

  const decide = (decision) => {
    if (decision === 'blocked' && deferBlock) {
      onDecision?.(decision, address)
      return
    }
    setSenderDecision(accountId, address, decision)
    // A full or unavailable storage is only logged by the writer, so read back.
    if (getSenderDecision(accountId, address) !== decision) {
      setFailed(true)
      return
    }
    setRevision((value) => value + 1)
    onDecision?.(decision, address)
  }

  return (
    <div className="screener-banner" role="region" aria-label={t('New sender')}>
      <p>{t('First message from {{address}}.', { address })}</p>
      <div className="screener-banner__actions">
        <button type="button" data-decision="approved" onClick={() => decide('approved')}>{t('Allow Sender')}</button>
        <button type="button" data-decision="blocked" className="screener-banner__block"
          onClick={() => decide('blocked')}>{t('Block Sender')}</button>
      </div>
      {failed && <p role="alert" className="screener-banner__error">{t('Could not save your choice.')}</p>}
    </div>
  )
}
