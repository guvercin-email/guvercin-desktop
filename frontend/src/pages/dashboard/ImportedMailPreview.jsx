import { useTranslation } from 'react-i18next'
import MailReadingControls from '../../components/MailReadingControls.jsx'
import OfficeAttachmentPreview from '../../components/OfficeAttachmentPreview.jsx'
import CalendarInvitation from '../../components/CalendarInvitation.jsx'
import { ResizableHtmlIframe, formatBytes } from './dashboardShared.jsx'

// Reading pane for a mail opened from an imported .eml file, before it is
// moved to a tab, a window or the composer.
export function ImportedMailPreview({
    importPreview,
    setImportPreview,
    importError,
    readingSettings,
    accountId,
    accountEmail,
    onExternalLink,
    formatMailDateLong,
    openImportedMailInTab,
    detachImportedMailToWindow,
    openImportedMailInCompose,
    downloadAttachmentFromBase64,
}) {
    const { t } = useTranslation()
    return (
        <div className="db-mail-content" style={readingSettings.style}>
            <MailReadingControls settings={readingSettings} />
            <div className="db-mail-content-header">
                <div className="db-mail-content-subject">
                    {importPreview?.content?.subject || importPreview?.mail?.subject || importPreview?.fileName || t('(Imported mail)')}
                </div>
                <div className="db-mail-content-actions">
                    <button
                        className="db-mail-action-btn"
                        onClick={() => openImportedMailInTab(importPreview.mail, importPreview.content)}
                        title={t('Move to tab')}
                    >
                        <img alt="" src="/img/icons/open-in-new-tab.svg" className="svg-icon-inline" />
                    </button>
                    <button
                        className="db-mail-action-btn"
                        onClick={() => detachImportedMailToWindow(importPreview.mail, importPreview.content)}
                        title={t('Move to window')}
                    >
                        <img alt="" src="/img/icons/open-in-new-window.svg" className="svg-icon-inline" />
                    </button>
                    <button
                        className="db-mail-action-btn"
                        onClick={() => {
                            openImportedMailInCompose(importPreview.content)
                            setImportPreview(null)
                        }}
                        title={t('Edit')}
                    >
                        <img alt="" src="/img/icons/new-mail.svg" className="svg-icon-inline" />
                    </button>
                    <button
                        className="db-mail-action-btn"
                        onClick={() => setImportPreview(null)}
                        title={t('Close')}
                    >
                        <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
                    </button>
                </div>
            </div>
            <div className="db-mail-meta">
                <strong>{t('From:')}</strong>{' '}
                {importPreview?.content?.from_name
                    ? `${importPreview.content.from_name} <${importPreview.content.from_address}>`
                    : (importPreview?.mail?.address || '')}
            </div>
            {!!(importPreview?.content?.cc || '').trim() && <div className="db-mail-meta"><strong>{t('CC:')}</strong> {importPreview.content.cc}</div>}
            {!!(importPreview?.content?.bcc || '').trim() && <div className="db-mail-meta"><strong>{t('BCC:')}</strong> {importPreview.content.bcc}</div>}
            <div className="db-mail-meta"><strong>{t('Date:')}</strong> {formatMailDateLong(importPreview?.content?.date || importPreview?.mail?.date)}</div>
            {!!importError && (
                <div className="db-mail-meta" style={{ color: '#c0392b' }}>
                    {importError}
                </div>
            )}
            <hr className="db-mail-divider" />
        	                                        {importPreview?.content?.html_body ? (
        	                                            <div className="db-mail-body-html">
        	                                                <ResizableHtmlIframe title={t('Imported message')} html={importPreview.content.html_body} onLinkClick={onExternalLink} accountId={accountId} />
        	                                            </div>
        	                                        ) : (
        	                                            <div className="db-mail-body">{importPreview?.content?.plain_body || t('(No content)')}</div>
        	                                        )}
            {importPreview?.content?.attachments?.length > 0 && (
                <div className="db-attachments">
                    <div className="db-attachments__header">{t('Attachments (')}{importPreview.content.attachments.length})</div>
                    <ul className="db-attachments__list">
                        {importPreview.content.attachments.map((at) => (
                            <li key={at.id} className="db-attachments__item">
                                <div className="db-attachments__info">
                                    <span className="db-attachments__name">{at.filename}</span>
                                    <span className="db-attachments__meta">{at.content_type} · {formatBytes(at.size)}</span>
                                </div>
                                <OfficeAttachmentPreview name={at.filename} base64={at.data_base64} href={undefined} />
                                <CalendarInvitation attachment={at} href={undefined} accountId={accountId} email={accountEmail} />
                                {at.data_base64 ? (
                                    <button
                                        type="button"
                                        className="db-attachments__link"
                                        onClick={() => downloadAttachmentFromBase64(at)}
                                    >
                                        {t('Download')}
                                    </button>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </div>
    )
}
