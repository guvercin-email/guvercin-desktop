import { useTranslation } from 'react-i18next'

// Outbox entry in the folder sidebar: badge = queued + scheduled + failed.
export function OutboxSidebarItem({ outboxCounts, onOpenOutbox }) {
    const { t } = useTranslation()
    const outboxBadgeTotal = Number(outboxCounts?.total) || 0
    const outboxHasFailures = (Number(outboxCounts?.failed) || 0) + (Number(outboxCounts?.uncertain) || 0) > 0
    return (
        <li className="db-folder-item db-folder-item--outbox">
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
                    <span className="db-folder-counts">
                        <span className={`db-folder-count-pill ${outboxHasFailures ? 'db-folder-count-pill--failed' : 'db-folder-count-pill--unread'}`}>
                            {outboxBadgeTotal}
                        </span>
                    </span>
                )}
            </div>
        </li>
    )
}

// Attachments hub, Waiting For and Subscriptions entries, shown under the Outbox.
const renderSidebarToolItem = ({ key, className = '', icon, label, title, onActivate, badge = null, dialog = false }) => (
    <li key={key} className={`db-folder-item ${className}`.trim()}>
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
                <span className="db-folder-icon"><img alt="" src={icon} className="svg-icon-inline" /></span>
                <span className="db-folder-text">{label}</span>
            </div>
            {badge}
        </div>
    </li>
)

export function MailToolsSidebarItems({ onImportMail, onOpenAttachments, onOpenWaiting, onOpenSubscriptions, waitingCounts }) {
    const { t } = useTranslation()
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
            {onOpenWaiting && renderSidebarToolItem({
                key: 'waiting',
                className: 'db-folder-item--waiting',
                icon: '/img/icons/clock.svg',
                label: t('Waiting for reply'),
                title: waitingCounts
                    ? `${t('Overdue')}: ${waitingOverdue} · ${t('Waiting')}: ${waitingTotal - waitingOverdue}`
                    : t('Waiting for reply'),
                onActivate: onOpenWaiting,
                badge: waitingTotal > 0 ? (
                    <span className="db-folder-counts">
                        <span className={`db-folder-count-pill ${waitingOverdue > 0 ? 'db-folder-count-pill--overdue' : 'db-folder-count-pill--unread'}`}>
                            {waitingOverdue > 0 ? waitingOverdue : waitingTotal}
                        </span>
                    </span>
                ) : null,
            })}
            {onOpenSubscriptions && renderSidebarToolItem({
                key: 'subscriptions',
                className: 'db-folder-item--subscriptions',
                icon: '/img/icons/mail.svg',
                label: t('Subscriptions'),
                dialog: true,
                onActivate: onOpenSubscriptions,
            })}
        </>
    )
}
