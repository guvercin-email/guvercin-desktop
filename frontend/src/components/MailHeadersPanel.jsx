import { useTranslation } from 'react-i18next'
export default function MailHeadersPanel({
  text,
  loading = false,
  error = '',
  copied = false,
  onCopy,
  onDownload,
  onClose,
}) {
    const { t } = useTranslation()
  return (
    <div className="db-mail-headers-overlay" role="presentation" onMouseDown={onClose}>
      <section
        className="db-mail-headers-panel"
        aria-label={t('Raw message source')}
        role="dialog"
        aria-modal="true"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="db-mail-headers-panel__bar">
          <div className="db-mail-headers-panel__title">{t('Message source')}</div>
          <div className="db-mail-headers-panel__actions">
            <button type="button" onClick={onCopy} disabled={loading || !text}>
              {copied ? t('Copied') : t('Copy All')}
            </button>
            <button type="button" onClick={onDownload} disabled={loading || !text}>
              {t('Download')}
            </button>
            <button type="button" onClick={onClose} aria-label={t('Close message source')}>
              <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
            </button>
          </div>
        </div>
        {loading ? (
          <div className="db-mail-headers-panel__status">{t('Loading message source...')}</div>
        ) : error ? (
          <div className="db-mail-headers-panel__status error">{error}</div>
        ) : (
          <pre className="db-mail-headers-panel__text">{text || t('No message source available.')}</pre>
        )}
      </section>
    </div>
  )
}
