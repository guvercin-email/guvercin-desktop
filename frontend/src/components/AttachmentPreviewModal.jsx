import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { canPreviewAttachment, classifyAttachment, hasPreviewContrast, loadAttachmentPreview } from '../utils/attachmentPreview.js'
import { downloadAttachment, formatAttachmentSize } from '../utils/attachmentsApi.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import './AttachmentPreviewModal.css'

// Keep the dialog and its launcher readable if an imported theme overrides
// either half of a color pair. Scope the fallback to these controls only.
export function usePreviewContrast() {
  const [contrast, setContrast] = useState()
  useLayoutEffect(() => {
    const root = document.documentElement
    const update = () => {
      const style = root.ownerDocument.defaultView.getComputedStyle(root)
      const probe = document.createElement('span').style
      const color = (token) => {
        probe.color = ''
        probe.color = style.getPropertyValue(token).trim()
        return probe.color
      }
      if (hasPreviewContrast(color('--c-text-1'), color('--c-surface-2'))) setContrast(undefined)
      else if (hasPreviewContrast(color('--c-button-inverse-text'), color('--c-button-inverse-bg'))) setContrast('inverse')
      else setContrast('native')
    }
    update()
    const observer = new window.MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['style', 'data-theme'] })
    return () => observer.disconnect()
  }, [])
  return contrast
}

function PreviewContent({ attachment, onOpenMessage }) {
  const { t } = useTranslation()
  const [result, setResult] = useState(null)
  const [fit, setFit] = useState(true)
  const [failed, setFailed] = useState(false)
  const format = classifyAttachment(attachment)
  const available = canPreviewAttachment(attachment)
    && !(format.kind === 'pdf' && navigator.pdfViewerEnabled === false)

  useEffect(() => {
    if (!available || failed) return
    const controller = new AbortController()
    let url
    loadAttachmentPreview(attachment, { signal: controller.signal }).then((preview) => {
      if (controller.signal.aborted) return
      if (preview.blob) url = URL.createObjectURL(preview.blob)
      setResult({ ...preview, url, attachment })
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [attachment, available, failed])

  if (!format) return <p role="status">{t('Preview unavailable for this file type')}</p>
  if (!available || failed) return <p role="status">{t('Preview unavailable.')}</p>
  if (result?.attachment !== attachment) return <p role="status">{t('Loading…')}</p>
  if (result.kind === 'missing') return (
    <div>
      <p role="status">{t('This attachment is not on this device.')}</p>
      {onOpenMessage && <button type="button" onClick={() => onOpenMessage(attachment)}>{t('Open message')}</button>}
    </div>
  )
  if (result.kind === 'pdf') return (
    <>
      <iframe title={attachment.filename} src={result.url} sandbox="" referrerPolicy="no-referrer"
        onErrorCapture={() => setFailed(true)} />
      <p>{t('If the PDF does not appear, download it to view it.')}</p>
    </>
  )

  return (
    <>
      {result.kind === 'image' && (
        <div className="attachment-preview__actions">
          <button type="button" aria-pressed={fit} onClick={() => setFit(true)}>{t('Fit')}</button>
          <button type="button" aria-pressed={!fit} onClick={() => setFit(false)}>100%</button>
        </div>
      )}
      {result.truncated && <p role="status">{t('Preview truncated. Download to see the full file.')}</p>}
      <div className="attachment-preview__viewport" tabIndex={0} role="region" aria-label={attachment.filename}>
        {result.kind === 'image' && (
          <img className={fit ? 'attachment-preview__fit' : ''} src={result.url} alt={attachment.filename}
            draggable={false} onError={() => setFailed(true)} />
        )}
        {result.kind === 'text' && <pre dir="auto">{result.text}</pre>}
        {result.kind === 'csv' && (
          <table aria-label={attachment.filename}>
            <thead><tr>{result.rows[0]?.map((field, i) => <th key={i} scope="col" dir="auto">{field}</th>)}</tr></thead>
            <tbody>{result.rows.slice(1).map((row, i) => (
              <tr key={i}>{row.map((field, j) => <td key={j} dir="auto">{field}</td>)}</tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </>
  )
}

export function AttachmentDownloadButton({ attachment }) {
  const { t } = useTranslation()
  const [state, setState] = useState('idle')
  async function download() {
    setState('busy')
    try {
      await downloadAttachment(attachment)
      setState('idle')
    } catch {
      setState('error')
    }
  }
  return (
    <>
      <button type="button" disabled={state === 'busy'} onClick={download}>
        {state === 'busy' ? t('Downloading…') : t('Download')}
      </button>
      {state === 'error' && <span role="alert">{t('Download failed')}</span>}
    </>
  )
}

export default function AttachmentPreviewModal({ attachment, onClose, onOpenMessage, onPrevious, onNext }) {
  const { t } = useTranslation()
  const dialogRef = useRef(null)
  const contrast = usePreviewContrast()
  const title = useId()
  const closeOnEscape = useEffectEvent(() => onClose())
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previous = document.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
    return () => {
      release()
      if (dialog.open) dialog.close?.()
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  const key = JSON.stringify([attachment.account_id, attachment.mailbox, attachment.uid_validity,
    attachment.uid, attachment.attachment_id, attachment.filename, attachment.content_type, attachment.size_bytes ?? attachment.size])

  useLayoutEffect(() => {
    // A navigation button can disappear when reaching the end of a page.
    if (!dialogRef.current.contains(document.activeElement)) dialogRef.current.querySelector('button').focus()
  }, [key])

  function navigate(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey
      || event.altKey || event.shiftKey || event.target.scrollWidth > event.target.clientWidth) return
    const action = event.key === 'ArrowLeft' ? onPrevious : event.key === 'ArrowRight' ? onNext : null
    if (action) {
      event.preventDefault()
      action()
    }
  }

  return createPortal(
    <dialog ref={dialogRef} className="attachment-preview" data-contrast={contrast} aria-labelledby={title} onKeyDown={navigate}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose() }}>
      <header>
        <div className="attachment-preview__title">
          <h2 id={title} aria-live="polite">{t('Preview')} · <bdi>{attachment.filename}</bdi></h2>
          <span>{formatAttachmentSize(attachment.size_bytes ?? attachment.size)}</span>
        </div>
        <div className="attachment-preview__actions">
          <button type="button" onClick={onClose}>{t('Close')}</button>
          <AttachmentDownloadButton key={key} attachment={attachment} />
          {onPrevious && <button type="button" onClick={onPrevious}>{t('Previous')}</button>}
          {onNext && <button type="button" onClick={onNext}>{t('Next')}</button>}
        </div>
      </header>
      <PreviewContent key={key} attachment={attachment} onOpenMessage={onOpenMessage} />
    </dialog>,
    document.body,
  )
}
