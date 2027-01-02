import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { toIsoLocal } from '../utils/naturalDateParser.js'
import {
  buildRadarTask, dismissRadarItem, readRadarDismissals, scanReceiptRadar, summarizeReceiptSpend,
} from '../utils/receiptRadar.js'
import './ReceiptRadarModal.css'

const PAGE_SIZE = 50

/**
 * Supply one account's cached mails. onOpenMessage(mail) receives the original
 * preview. onCreateTask(card) must save locally and reject or return false on
 * failure. No account lookup, message loading or sync happens in this dialog.
 */
export default function ReceiptRadarModal({ open = true, ...props }) {
  return open ? <Radar key={props.accountId} {...props} /> : null
}

function Radar({ accountId, mails, onOpenMessage, onCreateTask, onClose, now = new Date() }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.language || 'en'
  const id = useId()
  const dialog = useRef(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => createFocusTrap(dialog.current, { onEscape: () => close.current?.() }), [])

  const [tab, setTab] = useState(0)
  const [dismissed, setDismissed] = useState(() => readRadarDismissals(accountId))
  const [tasks, setTasks] = useState(new Map())
  const [limit, setLimit] = useState(PAGE_SIZE)
  useEffect(() => {
    if (limit === PAGE_SIZE) return
    const firstNew = dialog.current.querySelectorAll('li')[limit - PAGE_SIZE]
    firstNew?.querySelector('button:enabled')?.focus()
  }, [limit])

  const matches = useMemo(() => scanReceiptRadar(mails, { locale }), [mails, locale])
  const items = matches.filter(item => !dismissed.has(item.id))
  const totals = summarizeReceiptSpend(items, toIsoLocal(now).slice(0, 7))
  const tabs = [t('All'), t('Receipts'), t('Renewals & Trials')]
  const filtered = items.filter(item => tab === 0 || (tab === 1 ? item.kind === 'receipt' : item.kind !== 'receipt'))
  const kinds = { receipt: t('Receipt'), renewal: t('Renewal'), trial: t('Trial') }
  const dates = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }), [locale])
  const prices = useMemo(() => new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }), [locale])

  function day(value) {
    return <time dateTime={value}>{dates.format(new Date(`${value}T12:00:00`))}</time>
  }

  function price(amount, currency) {
    return <bdi className="rr-price">{prices.format(amount)} {currency}</bdi>
  }

  function selectTab(index) {
    setTab(index)
    setLimit(PAGE_SIZE)
  }

  function navigateTabs(event) {
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
    const delta = rtl ? -1 : 1
    const target = {
      ArrowRight: (tab + delta + tabs.length) % tabs.length,
      ArrowLeft: (tab - delta + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key]
    if (typeof target !== 'number') return
    event.preventDefault()
    selectTab(target)
    event.currentTarget.children[target].focus()
  }

  async function remind(item, card) {
    const update = state => setTasks(previous => new Map(previous).set(item.id, state))
    if (tasks.get(item.id) === 'pending' || tasks.get(item.id) === 'saved') return
    update('pending')
    try {
      const saved = await onCreateTask(card)
      update(saved === false ? 'failed' : 'saved')
    } catch {
      update('failed')
    }
  }

  function dismiss(item, button) {
    const row = button.closest('li')
    const neighbor = row.nextElementSibling || row.previousElementSibling
    const next = neighbor?.querySelector('.rr-dismiss') || dialog.current.querySelector('[aria-selected="true"]')
    next.focus()
    setDismissed(dismissRadarItem(accountId, item.id, dismissed))
  }

  return (
    <div className="rr-overlay" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose?.()
    }} onKeyDown={event => {
      // Mail shortcuts listen on window. Keep them off the list behind this
      // dialog, but let the document-level focus trap see Tab and Escape.
      if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
    }}>
      <section ref={dialog} className="rr-modal" role="dialog" aria-modal="true"
        aria-labelledby={id} aria-describedby={`${id}-privacy`}>
        <header className="rr-header">
          <svg aria-hidden="true" width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" strokeWidth="1.75">
            <circle cx="14" cy="14" r="12" />
            <circle cx="14" cy="14" r="7" />
            <path d="M14 14 22 5" />
            <circle cx="10" cy="17" r="1.5" fill="currentColor" />
          </svg>
          <h2 id={id}>{t('Receipt radar')}</h2>
          <button type="button" onClick={onClose} aria-label={t('Close')}>×</button>
        </header>
        <div className="rr-content">
          {totals.length > 0 && (
            <table className="rr-summary">
              <thead>
                <tr>
                  <th scope="col">{t('Receipt spend')}</th>
                  <th scope="col">{t('This month')}</th>
                  <th scope="col">{t('Total')}</th>
                </tr>
              </thead>
              <tbody>
                {totals.map(row => (
                  <tr key={row.currency}>
                    <th scope="row"><bdi>{row.currency}</bdi></th>
                    <td>{prices.format(row.monthly)}</td>
                    <td>{prices.format(row.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="rr-tabs" role="tablist" aria-label={t('Filter')} onKeyDown={navigateTabs}>
            {tabs.map((label, index) => (
              <button key={index} type="button" role="tab" aria-selected={tab === index}
                id={`${id}-tab-${index}`} aria-controls={`${id}-panel`}
                tabIndex={tab === index ? 0 : -1} onClick={() => selectTab(index)}>
                {label}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tab}`}>
            {!filtered.length && <p role="status" className="rr-empty">{t('No matching messages')}</p>}
            <ul className="rr-list">
              {filtered.slice(0, limit).map(item => {
                const card = buildRadarTask(item, now)
                const state = tasks.get(item.id)
                const busy = state === 'pending'
                const saved = state === 'saved'
                const vendor = item.vendor || t('Unknown sender')
                return (
                  <li key={item.id} aria-label={vendor}>
                    <div className="rr-line">
                      <span className="rr-kind">{kinds[item.kind]}</span>
                      <strong><bdi>{vendor}</bdi></strong>
                      {item.amount !== null && price(item.amount, item.currency)}
                    </div>
                    {item.subject && <p dir="auto">{item.subject}</p>}
                    <div className="rr-dates">
                      {item.date && day(item.date)}
                      {item.eventDate && <strong>
                        {item.kind === 'trial' ? t('Trial ends') : item.kind === 'renewal' ? t('Renewal') : t('Due date')}
                        {' '}{day(item.eventDate)}
                      </strong>}
                    </div>
                    <div className="rr-actions">
                      <button type="button" disabled={!onOpenMessage} onClick={() => onOpenMessage(item.mail)}>
                        {t('Open message')}
                      </button>
                      <button type="button" disabled={!onCreateTask} aria-disabled={busy || saved}
                        onClick={() => remind(item, card)}>
                        <span aria-live="polite">{busy ? t('Saving…') : saved ? t('Task added') : t('Remind me')}</span>
                        {' · '}{day(card.due)}
                      </button>
                      <button type="button" className="rr-dismiss" onClick={event => dismiss(item, event.currentTarget)}>
                        {t('Dismiss')}
                      </button>
                    </div>
                    {state === 'failed' && <p role="alert">{t('Save failed')}</p>}
                  </li>
                )
              })}
            </ul>
            {filtered.length > limit && (
              <button type="button" className="rr-more" onClick={() => setLimit(limit + PAGE_SIZE)}>
                {t('Load more')}
              </button>
            )}
          </div>
        </div>
        <footer id={`${id}-privacy`}>{t('Computed locally on this device. Nothing is uploaded.')}</footer>
      </section>
    </div>
  )
}
