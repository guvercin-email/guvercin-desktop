import { useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { mailKey } from '../utils/mailIdentity.js'
import { analyzeSenderDossier } from '../utils/senderDossier.js'
import './SenderDossierCard.css'

/**
 * Pass cached summaries for the active account. onOpenMail receives a preview
 * with id, mailbox and uid_validity. onFilterBySender receives the address.
 */
export default function SenderDossierCard({ senderEmail, senderName, mails, onOpenMail, onFilterBySender }) {
    const { t, i18n } = useTranslation()
    const headingId = useId()
    const dossier = useMemo(() => analyzeSenderDossier(senderEmail, mails), [senderEmail, mails])
    const { address, totalReceived, unreadCount, attachmentCount, firstSeenMs, recentMessages } = dossier
    if (!address) return null

    const name = senderName?.trim()
    const showName = name && name.toLowerCase() !== address
    const locale = i18n.language || undefined
    const dates = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
    const dateLabel = ms => <time dateTime={new Date(ms).toISOString()}>{dates.format(ms)}</time>

    return (
        <section className="sender-dossier" aria-labelledby={headingId}>
            <header>
                <h3 id={headingId}>
                    {showName && <bdi>{name}</bdi>}
                    <bdi dir="ltr" className={showName ? 'sender-dossier__address' : undefined}>{address}</bdi>
                </h3>
                <p>
                    {dossier.isFreeWebmail ? t('Free webmail') : t('Custom domain')}
                    {dossier.isNewsletter && <> · {t('Likely newsletter')}</>}
                </p>
            </header>

            <dl>
                <div>
                    <dt>{t('Messages')}</dt>
                    <dd>{totalReceived.toLocaleString(locale)}</dd>
                </div>
                <div>
                    <dt>{t('Unread')}</dt>
                    <dd>{unreadCount.toLocaleString(locale)}</dd>
                </div>
                <div>
                    <dt>{t('Attachments')}</dt>
                    <dd>{attachmentCount.toLocaleString(locale)}</dd>
                </div>
                <div>
                    <dt>{t('First contact')}</dt>
                    <dd>{firstSeenMs === null ? t('Unknown') : dateLabel(firstSeenMs)}</dd>
                </div>
            </dl>

            {recentMessages.length > 0 && (
                <div>
                    <h4>{t('Recent messages')}</h4>
                    <ul>
                        {recentMessages.map(mail => (
                            <li key={mailKey(mail)}>
                                <button type="button" disabled={!onOpenMail} onClick={() => onOpenMail(mail)}>
                                    <bdi>{mail.subject || t('(No Subject)')}</bdi>
                                    {mail.dateMs !== null && dateLabel(mail.dateMs)}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {totalReceived === 0 && <p>{t('No cached messages in this view.')}</p>}
            <button type="button" className="sender-dossier__filter" disabled={!onFilterBySender}
                onClick={() => onFilterBySender(address)}>
                {t('Find emails from this sender')}
            </button>
            <footer>{t('Calculated locally from cached mail.')}</footer>
        </section>
    )
}
