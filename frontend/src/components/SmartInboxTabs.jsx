import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { groupMailsByCategory, SMART_INBOX_CATEGORIES } from '../utils/smartInbox.js'
import './SmartInboxTabs.css'

const LABELS = {
  all: 'All',
  primary: 'Primary',
  newsletters: 'Newsletters',
  notifications: 'Notifications',
  receipts: 'Receipts',
}
const TABS = ['all', ...SMART_INBOX_CATEGORIES]

/**
 * Category filter for a message list. Controlled: `active` is 'all' or a smart
 * inbox category, and `onSelect` receives the chosen one. Counts cover `mails`.
 */
export default function SmartInboxTabs({ mails = [], active = 'all', onSelect }) {
  const { t } = useTranslation()
  const counts = useMemo(() => {
    const groups = groupMailsByCategory(mails)
    const entries = SMART_INBOX_CATEGORIES.map((category) => [category, groups[category].length])
    return Object.fromEntries([['all', entries.reduce((sum, [, count]) => sum + count, 0)], ...entries])
  }, [mails])

  const onKeyDown = (event) => {
    const rtl = event.currentTarget.ownerDocument.documentElement.dir === 'rtl'
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key] * (rtl ? -1 : 1)
    const next = step
      ? (TABS.indexOf(active) + step + TABS.length) % TABS.length
      : { Home: 0, End: TABS.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    event.currentTarget.children[next].focus()
    onSelect?.(TABS[next])
  }

  return (
    <div className="smart-tabs" role="tablist" aria-label={t('Inbox categories')} onKeyDown={onKeyDown}>
      {TABS.map((tab) => (
        <button type="button" role="tab" key={tab} data-tab={tab} aria-selected={tab === active}
          title={`${t(LABELS[tab])}: ${counts[tab]}`} tabIndex={tab === active ? 0 : -1} onClick={() => onSelect?.(tab)}>
          {t(LABELS[tab])}
          <span className="smart-tabs__count">{counts[tab]}</span>
        </button>
      ))}
    </div>
  )
}
