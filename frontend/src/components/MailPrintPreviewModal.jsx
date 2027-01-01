import { useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob } from '../utils/api.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { buildPrintDocument, estimateDocumentPages } from '../utils/mailPrintLayout.js'
import './MailPrintPreviewModal.css'

// Keep the visible preview fully sandboxed. Only the temporary print frame needs
// same-origin access for window.print() and permission to open the system dialog.
function printDocument(html, onError) {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
  frame.className = 'mail-print-frame'
  frame.tabIndex = -1
  frame.setAttribute('aria-hidden', 'true')
  frame.onload = () => {
    const target = frame.contentWindow
    try {
      target.addEventListener('afterprint', () => frame.remove(), { once: true })
      target.print()
      window.setTimeout(() => frame.remove(), 60000)
    } catch {
      frame.remove()
      onError()
    }
  }
  frame.srcdoc = html
  document.body.append(frame)
}

export default function MailPrintPreviewModal({ open = true, ...props }) {
  return open ? <PrintDialog {...props} /> : null
}

function PrintDialog({ messages, pageTitle, onClose }) {
  const { t, i18n } = useTranslation()
  const titleId = useId()
  const ref = useRef(null)
  const [failed, setFailed] = useState(false)
  const [settings, setSettings] = useState({
    includeHeaders: true, includeAttachmentsList: true, includePrivateNotes: false,
    compactMode: false, allowRemoteImages: false,
  })
  const locale = i18n?.resolvedLanguage || i18n?.language || 'en'
  const [printHtml, pages] = useMemo(() => {
    const options = { ...settings, locale, pageTitle }
    const html = buildPrintDocument(messages, options)
    return [html, estimateDocumentPages(html, settings.compactMode)]
  }, [messages, settings, locale, pageTitle])

  const escape = useEffectEvent(() => onClose())
  useLayoutEffect(() => {
    const dialog = ref.current
    const opener = document.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    const release = createFocusTrap(dialog, { onEscape: escape })
    return () => {
      release()
      dialog.close?.()
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  const controls = [
    ['includeHeaders', t('Include headers')],
    ['includeAttachmentsList', t('Include attachment list')],
    ['includePrivateNotes', t('Include private notes')],
    ['compactMode', t('Compact layout')],
    ['allowRemoteImages', t('Allow remote images')],
  ]
  return (
    <dialog className="mail-print" ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); onClose() }}>
      <header>
        <h2 id={titleId}>{t('Print preview')}</h2>
        <output>{t('Estimated pages')} · {pages}</output>
        <button type="button" onClick={onClose}>{t('Close')}</button>
      </header>
      <div className="mail-print-controls">
        {controls.map(([key, title]) => (
          <label key={key}>
            <input type="checkbox" checked={settings[key]}
              onChange={() => setSettings(prev => ({ ...prev, [key]: !prev[key] }))} />
            {title}
            {key === 'allowRemoteImages' && <small>{t('Privacy risk: senders may track views')}</small>}
          </label>
        ))}
      </div>
      <iframe title={t('Message preview')} sandbox="" srcDoc={printHtml} />
      <footer>
        {failed && <span role="alert">{t('Could not open the print dialog')}</span>}
        <button type="button" onClick={() => downloadBlob(new Blob([printHtml], { type: 'text/html;charset=utf-8' }), 'guvercin.html')}>
          {t('Download HTML')}
        </button>
        <button type="button" onClick={() => {
          setFailed(false)
          printDocument(printHtml, () => setFailed(true))
        }}>{t('Print / Save as PDF')}</button>
      </footer>
    </dialog>
  )
}
