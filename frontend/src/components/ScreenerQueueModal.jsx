import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { loadThemeJson } from '../theme/themeManager.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { formatServerTimestamp } from '../utils/serverTime.js'
import './ScreenerQueueModal.css'

// Imported themes can override both sides of a color pair. Only trust
// measurable opaque pairs, otherwise use the matching bundled theme locally.
function luminance(value) {
  const hex = /^#([a-f\d]{6})$/i.exec(value.trim())
  if (!hex) return null
  const [r, g, b] = hex[1].match(/../g).map((channel) => {
    const v = parseInt(channel, 16) / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function guardContrast(dialog) {
  const root = dialog.ownerDocument.documentElement
  const pairs = [
    ['--c-text-1', '--c-surface-1', 4.5],
    ['--c-primary-contrast', '--c-primary', 4.5],
    ['--c-focus-ring', '--c-surface-1', 3],
  ]
  const tokens = new Set(pairs.flatMap(([a, b]) => [a, b]))
  let revision = 0
  async function check() {
    const current = ++revision
    for (const token of tokens) dialog.style.removeProperty(token)
    if (!root.dataset.theme || ['light', 'dark'].includes(root.dataset.theme)) return
    const styles = getComputedStyle(root)
    if (pairs.every(([a, b, minimum]) => {
      const x = luminance(styles.getPropertyValue(a))
      const y = luminance(styles.getPropertyValue(b))
      return x !== null && y !== null && (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) >= minimum
    })) return
    const base = root.dataset.themeBase === 'dark' ? 'dark' : 'light'
    const theme = await loadThemeJson(base).catch(() => null)
    if (current !== revision || !theme) return
    for (const token of tokens) dialog.style.setProperty(token, theme.vars[token])
  }
  const observer = new MutationObserver(check)
  observer.observe(root, { attributeFilter: ['data-theme', 'data-theme-base', 'style'] })
  check()
  return () => {
    revision++
    observer.disconnect()
  }
}

/**
 * queue is buildScreenerQueue's result for this account. The caller persists
 * onDecision({ accountId, scope, value, decision, splitKey }) and refreshes
 * its snapshot. Reject or return false to leave the sender available for retry.
 */
export default function ScreenerQueueModal({ open, accountId, ...props }) {
  if (!open || !accountId) return null
  return <QueueDialog key={accountId} accountId={accountId} {...props} />
}

function QueueDialog({ accountId, queue, onClose, onDecision }) {
  const { t, i18n } = useTranslation()
  const titleId = useId()
  const dialogRef = useRef(null)
  const closeRef = useRef(null)
  const nextFocus = useRef(null)
  const [reviewed, setReviewed] = useState(() => new Set())
  const [saving, setSaving] = useState(null)
  const [failed, setFailed] = useState(null)
  const pending = queue?.filter(({ accountId: owner, address }) =>
    String(owner) === String(accountId) && !reviewed.has(address))

  const closeOnEscape = useEffectEvent(() => onClose())
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previous = dialog.ownerDocument.activeElement
    dialog.showModal()
    const stopChecking = guardContrast(dialog)
    const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
    return () => {
      stopChecking()
      release()
      dialog.close()
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  useLayoutEffect(() => {
    if (nextFocus.current === null) return
    const actions = dialogRef.current.querySelectorAll('li button:first-child')
    const next = actions[Math.min(nextFocus.current, actions.length - 1)] ?? closeRef.current
    nextFocus.current = null
    next.focus()
  }, [reviewed])

  async function decide(index, decision, splitKey = null) {
    if (saving) return
    const { address } = pending[index]
    setSaving(address)
    setFailed(null)
    try {
      const result = await onDecision({ accountId, scope: 'addr', value: address, decision, splitKey })
      if (result === false) {
        setFailed(address)
        return
      }
      nextFocus.current = index
      setReviewed((previous) => new Set(previous).add(address))
    } catch {
      setFailed(address)
    } finally {
      setSaving(null)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="screener-queue"
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
      }}
    >
      <header className="screener-queue__header">
        <h2 id={titleId}>{t('Review new senders')}</h2>
        <button ref={closeRef} type="button" onClick={onClose}>{t('Close')}</button>
      </header>
      <div role="status" className="screener-queue__status">
        {!pending ? t('Loading…') : pending.length === 0
          ? t('All senders reviewed.')
          : t('Senders to review: {{count}}', { count: pending.length })}
      </div>
      {pending?.length > 0 && (
        <ul className="screener-queue__list">
          {pending.map(({ address, sampleSubject, count, date }, index) => {
            const labelId = `${titleId}-sender-${index}`
            return (
              <li key={address} aria-busy={saving === address}>
                <h3 id={labelId}><bdi dir="ltr">{address}</bdi></h3>
                <p dir="auto">{sampleSubject || t('(No subject)')}</p>
                <div className="screener-queue__meta">
                  <span>{t('{{count}} messages', { count })}</span>
                  {date != null && (
                    <time dateTime={new Date(date).toISOString()}>
                      {formatServerTimestamp(date, i18n.language)}
                    </time>
                  )}
                </div>
                <div className="screener-queue__actions" role="group" aria-labelledby={labelId}>
                  <button type="button" aria-disabled={!!saving} onClick={() => decide(index, 'approved', 'primary')}>
                    {t('Allow to Inbox')}
                  </button>
                  <button type="button" aria-disabled={!!saving} onClick={() => decide(index, 'approved', 'newsletters')}>
                    {t('Send to Newsletters')}
                  </button>
                  <button type="button" aria-disabled={!!saving} onClick={() => decide(index, 'blocked')}>
                    {t('Block Sender')}
                  </button>
                </div>
                {failed === address && <p role="alert">{t('Could not save your choice.')}</p>}
              </li>
            )
          })}
        </ul>
      )}
    </dialog>
  )
}
