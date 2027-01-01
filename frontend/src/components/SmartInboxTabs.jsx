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

const countGroup = (rows) => ({ total: rows.length, unread: rows.filter((mail) => mail?.seen !== true).length })

/**
 * Unread and total counts per tab. They describe only `mails`, the rows that
 * are loaded and pass the list's filters, never the whole mailbox on the
 * server, and the labels say so.
 */
export function smartTabCounts(mails = [], classify) {
  const groups = groupMailsByCategory(mails, classify)
  const entries = SMART_INBOX_CATEGORIES.map((category) => [category, countGroup(groups[category])])
  const all = entries.reduce(
    (sum, [, count]) => ({ total: sum.total + count.total, unread: sum.unread + count.unread }),
    { total: 0, unread: 0 },
  )
  return Object.fromEntries([['all', all], ...entries])
}

/**
 * Category filter for a message list. Controlled: `active` is 'all' or a smart
 * inbox category, and `onSelect` receives the chosen one. Each tab shows how
 * many of the loaded `mails` in it are unread. `classify` must be the function
 * that the caller filters the list with.
 */
export default function SmartInboxTabs({ mails = [], active = 'all', onSelect, classify }) {
  const { t } = useTranslation()
  const counts = useMemo(() => smartTabCounts(mails, classify), [mails, classify])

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
      {TABS.map((tab) => {
        const name = t(LABELS[tab])
        const label = t('{{category}} · {{unread}} unread of {{total}} loaded', {
          category: name, unread: counts[tab].unread, total: counts[tab].total,
        })
        return (
          <button type="button" role="tab" key={tab} data-tab={tab} aria-selected={tab === active}
            aria-label={label} title={label} tabIndex={tab === active ? 0 : -1} onClick={() => onSelect?.(tab)}>
            {name}
            <span className="smart-tabs__count" aria-hidden="true">{counts[tab].unread}</span>
          </button>
        )
      })}
    </div>
  )
}
