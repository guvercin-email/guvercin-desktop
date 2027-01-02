import { BookmarkIcon } from '../../components/ReadingQueueModal.jsx'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

// An entry that empties while it has keyboard focus stays until focus moves on,
// so focus is never dropped to the page body.
function useHoldWhileFocused() {
    const [focused, setFocused] = useState(false)
    return [focused, { onFocus: () => setFocused(true), onBlur: () => setFocused(false) }]
}

// Outbox entry in the folder sidebar: badge = queued + scheduled + failed.
export function OutboxSidebarItem({ outboxCounts, onOpenOutbox }) {
    const { t } = useTranslation()
    const [focused, focusProps] = useHoldWhileFocused()
    const outboxBadgeTotal = Number(outboxCounts?.total) || 0
    // An empty outbox is still reachable from the sync status menu.
    if (outboxBadgeTotal === 0 && !focused) return null
    const outboxHasFailures = (Number(outboxCounts?.failed) || 0) + (Number(outboxCounts?.uncertain) || 0) > 0
    return (
        <li className="db-folder-item db-folder-item--outbox" {...focusProps}>
            <div
                className="db-folder-item-content"
                role="button"
                tabIndex={0}
                onClick={onOpenOutbox}
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        onOpenOutbox()
                    }
                }}
                title={outboxCounts
                    ? `${t('Queued')}: ${outboxCounts.pending || 0} · ${t('Scheduled')}: ${outboxCounts.scheduled || 0} · ${t('Failed')}: ${outboxCounts.failed || 0}`
                    : t('Outbox')}
            >
                <div className="db-folder-item-main">
                    <span className="db-folder-chevron-placeholder" />
                    <span className="db-folder-icon"><img alt="" src="/img/icons/sentbox.svg" className="svg-icon-inline" /></span>
                    <span className="db-folder-text">{t('Outbox')}</span>
                </div>
                {outboxBadgeTotal > 0 && (
                    <span className={`db-folder-count${outboxHasFailures ? ' db-folder-count--alert' : ''}`}>
                        {outboxBadgeTotal}
                    </span>
                )}
            </div>
        </li>
    )
}

// Local tools shown under the Outbox.
const renderSidebarToolItem = ({ key, className = '', icon, label, title, onActivate, badge = null, dialog = false, focusProps }) => (
    <li key={key} className={`db-folder-item ${className}`.trim()} {...focusProps}>
        <div
            className="db-folder-item-content"
            role="button"
            tabIndex={0}
            aria-haspopup={dialog ? 'dialog' : undefined}
            onClick={onActivate}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    if (!event.repeat) onActivate(event)
                }
            }}
            title={title || label}
        >
            <div className="db-folder-item-main">
                <span className="db-folder-chevron-placeholder" />
                <span className="db-folder-icon">{typeof icon === 'string'
                    ? <img alt="" src={icon} className="svg-icon-inline" /> : icon}</span>
                <span className="db-folder-text">{label}</span>
            </div>
            {badge}
        </div>
    </li>
)

export function MailToolsSidebarItems({ onImportMail, onOpenAttachments, onOpenWaiting, onOpenSubscriptions, waitingCounts, onOpenReadingList, readingCount, onOpenReceipts, onOpenScreener, onOpenSmartViews, onOpenHealth, onOpenAliases, onOpenFeeds }) {
    const { t } = useTranslation()
    const [, focusProps] = useHoldWhileFocused()
    const waitingOverdue = Number(waitingCounts?.overdue) || 0
    const waitingTotal = waitingOverdue + (Number(waitingCounts?.waiting) || 0)
    return (
        <>
            {onImportMail && renderSidebarToolItem({
                key: 'import',
                icon: '/img/icons/note.svg',
                label: t('Import mail'),
                onActivate: onImportMail,
            })}
            {onOpenAttachments && renderSidebarToolItem({
                key: 'attachments',
                className: 'db-folder-item--attachments',
                icon: '/img/icons/note.svg',
                label: t('Attachments'),
                onActivate: onOpenAttachments,
            })}
            {onOpenSmartViews && renderSidebarToolItem({
                key: 'smart-views',
                className: 'db-folder-item--smart-views',
                icon: '/img/icons/search.svg',
                label: t('Smart views'),
                dialog: true,
                onActivate: onOpenSmartViews,
            })}
            {onOpenReadingList && renderSidebarToolItem({
                key: 'reading-list',
                className: 'db-folder-item--reading',
                icon: <BookmarkIcon />,
                label: t('Reading list'),
                dialog: true,
                onActivate: onOpenReadingList,
                badge: readingCount > 0 && <span className="db-folder-count">{readingCount}</span>,
            })}
            {onOpenScreener && renderSidebarToolItem({
                key: 'screener',
                className: 'db-folder-item--screener',
                icon: '/img/icons/contacts.svg',
                label: t('First-time senders'),
                dialog: true,
                onActivate: onOpenScreener,
            })}
            {onOpenReceipts && renderSidebarToolItem({
                key: 'receipts',
                className: 'db-folder-item--receipts',
                icon: '/img/icons/label.svg',
                label: t('Receipts & renewals'),
                dialog: true,
                onActivate: onOpenReceipts,
            })}
            {onOpenWaiting && renderSidebarToolItem({
                key: 'waiting',
                className: 'db-folder-item--waiting',
                icon: '/img/icons/clock.svg',
                label: t('Waiting for reply'),
                title: waitingCounts
                    ? `${t('Overdue')}: ${waitingOverdue} · ${t('Waiting')}: ${waitingTotal - waitingOverdue}`
                    : t('Waiting for reply'),
                onActivate: onOpenWaiting,
                focusProps,
                badge: waitingTotal > 0 && (
                    <span className={`db-folder-count${waitingOverdue > 0 ? ' db-folder-count--alert' : ''}`}>
                        {waitingOverdue > 0 ? waitingOverdue : waitingTotal}
                    </span>
                ),
            })}
            {onOpenSubscriptions && renderSidebarToolItem({
                key: 'subscriptions',
                className: 'db-folder-item--subscriptions',
                icon: '/img/icons/mail.svg',
                label: t('Subscriptions'),
                dialog: true,
                onActivate: onOpenSubscriptions,
            })}
            {onOpenHealth && renderSidebarToolItem({
                key: 'inbox-health',
                className: 'db-folder-item--health',
                icon: '/img/icons/inbox.svg',
                label: t('Inbox health'),
                dialog: true,
                onActivate: onOpenHealth,
            })}
            {onOpenAliases && renderSidebarToolItem({
                key: 'aliases',
                className: 'db-folder-item--aliases',
                icon: '/img/icons/contacts.svg',
                label: t('Email aliases'),
                dialog: true,
                onActivate: onOpenAliases,
            })}
            {onOpenFeeds && renderSidebarToolItem({
                key: 'feeds',
                className: 'db-folder-item--feeds',
                icon: '/img/icons/read.svg',
                label: t('RSS reader'),
                dialog: true,
                onActivate: onOpenFeeds,
            })}
        </>
    )
}
