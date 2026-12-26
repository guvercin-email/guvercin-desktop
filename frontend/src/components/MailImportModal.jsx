import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { formatAttachmentSize } from '../utils/composeAttachments.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { IMPORT_ERROR_MESSAGES, importMailFile } from '../utils/importApi.js'
import './MailImportModal.css'
import '../pages/SettingsPage.css'

export default function MailImportModal({ open, accountId, mailboxes = [], onClose }) {
  return open && (
    <ImportDialog key={accountId} accountId={accountId} mailboxes={mailboxes} onClose={onClose} />
  )
}

export function FilePicker({ label, file, onChange, accept, disabled }) {
  const { t } = useTranslation()
  const id = useId()
  const input = useRef(null)

  return (
    <div className="settings-file-picker">
      <label id={`${id}-label`} htmlFor={id}>{label}</label>
      <div className="settings-file-picker__control">
        <input ref={input} id={id} type="file" className="sr-only" tabIndex={-1} aria-hidden="true"
          accept={accept} disabled={disabled} onChange={(event) => {
            const selected = event.currentTarget.files[0] ?? null
            event.currentTarget.value = ''
            onChange(selected)
          }} />
        <button type="button" id={`${id}-button`} className="settings-secondary-button" disabled={disabled}
          aria-labelledby={`${id}-button ${id}-label`} aria-describedby={file ? `${id}-filename` : undefined}
          onClick={() => input.current?.click()}>
          {t('Select')}
        </button>
        <span id={`${id}-filename`} className="settings-file-picker__filename" aria-live="polite">
          {file && <bdi>{file.name}</bdi>}
        </span>
      </div>
    </div>
  )
}

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
const SLOT = '\u0000'
const MAIL_SOURCES = [
  { name: 'Thunderbird', steps: [
    'In ImportExportTools NG, right-click a folder and choose Export Folder.',
    'Choose the exported MBOX file.',
  ] },
  { name: 'Apple Mail', steps: [
    'In Mail, choose Mailbox → Export Mailbox.',
    'Open the exported package and choose the file named {{file}}.',
  ] },
  { name: 'Gmail Takeout', steps: [
    'Export Gmail from Google Takeout and extract the download.',
    'Choose the exported MBOX file.',
  ] },
  { name: 'Outlook / Proton EML', emlOnly: true, steps: [
    'Save a message as EML in Outlook or export mail with the Proton Mail Export Tool.',
    'Choose an EML file from your export.',
  ] },
]

// Puts `node` where the {{slot}} placeholder sits in a translated sentence,
// so markup such as <bdi> or <code> survives translation.
function withSlot(text, node) {
  const [before, ...after] = text.split(SLOT)
  return after.length ? <>{before}{node}{after.join('')}</> : text
}

async function archiveRequest(accountId, route, signal, payload) {
  const options = payload
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal }
    : { signal }
  const response = await apiFetch(`/api/offline/${encodeURIComponent(accountId)}/import/${route}`, options)
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(data?.message)
  }
  return response.json()
}

function ImportDialog({ accountId, mailboxes, onClose }) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const dialogRef = useRef(null)
  const requestRef = useRef(null)
  const dragDepth = useRef(0)
  const [source, setSource] = useState(MAIL_SOURCES[0])
  const [file, setFile] = useState(null)
  const [dragging, setDragging] = useState(false)
  const [mailbox, setMailbox] = useState('Imported')
  const [work, setWork] = useState(null)
  const [archives, setArchives] = useState(null)
  const busy = work !== null
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')

  function close() {
    if (!requestRef.current) onClose()
  }

  const closeOnEscape = useEffectEvent(close)
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previousFocus = dialog.ownerDocument.activeElement
    dialog.showModal()
    const releaseTrap = createFocusTrap(dialog, { onEscape: closeOnEscape })
    return () => {
      requestRef.current?.abort()
      requestRef.current = null
      releaseTrap()
      dialog.close()
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [])

  async function run(action, archive) {
    if (requestRef.current) return
    const controller = new AbortController()
    requestRef.current = controller
    const { signal } = controller
    const detecting = action === 'detect'
    setWork(action)
    setResult(null)
    setError('')
    try {
      if (detecting) {
        setArchives(null)
        const found = await archiveRequest(accountId, 'detect', signal)
        if (!signal.aborted) setArchives(Array.isArray(found) ? found.filter((archive) => archive?.path) : [])
      } else {
        const imported = archive
          ? await archiveRequest(accountId, 'local-path', signal, { path: archive.path, mailbox })
          : await importMailFile(accountId, file, mailbox, { signal })
        if (!signal.aborted) setResult(imported)
      }
    } catch (failure) {
      if (!signal.aborted) {
        const known = IMPORT_ERROR_MESSAGES[failure?.code]
        setError(detecting
          ? t('Could not detect local mail archives.')
          : known ? t(known) : failure?.message || t('Mail import failed.'))
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null
        setWork(null)
      }
    }
  }

  function selectFile(selectedFile) {
    if (requestRef.current) return
    setFile(selectedFile)
    setResult(null)
    setError('')
  }

  function dropFile(event) {
    event.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    if (requestRef.current) return
    const files = event.dataTransfer.files
    if (files.length === 1) selectFile(files[0])
    else if (files.length > 1) {
      selectFile(null)
      setError(t('Choose an MBOX archive or an EML message.'))
    }
  }

  function submit(event) {
    event.preventDefault()
    if (file) void run('import')
  }

  return (
    <dialog
      ref={dialogRef}
      className="mail-import-modal"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
    >
      <header className="mail-import-modal__header">
        <div className="mail-import-modal__heading">
          <h2 id={`${id}-title`}>{t('Import mail')}</h2>
          <p id={`${id}-description`}>{t('Import into this account’s local mail cache. Each file can be up to 50 MiB.')}</p>
        </div>
        <button type="button" className="mail-import-modal__close" aria-disabled={busy} onClick={close}
          aria-label={t('Close')} title={t('Close')}>
          <img alt="" src="/img/icons/close.svg" className="svg-icon-inline" />
        </button>
      </header>
      <fieldset className="mail-import-modal__sources" disabled={busy}>
        <legend>{t('Source')}</legend>
        <div className="mail-import-modal__source-options">
          {MAIL_SOURCES.map((client) => (
            <button key={client.name} type="button" aria-pressed={source === client}
              aria-controls={`${id}-instructions`} onClick={() => setSource(client)}>
              <bdi dir="ltr">{client.name}</bdi>
            </button>
          ))}
        </div>
        <ol id={`${id}-instructions`} aria-label={source.name}>
          {source.steps.map((step) => (
            <li key={step}>{withSlot(t(step, { file: SLOT }), <code>mbox</code>)}</li>
          ))}
        </ol>
        {!source.emlOnly && <p className="mail-import-modal__badge">{t('MBOX keeps read status, stars, and Gmail labels when available.')}</p>}
      </fieldset>
      <form onSubmit={submit}>
        <div className="mail-import-modal__dropzone" data-dragging={dragging && !busy}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            dragDepth.current += 1
            if (!requestRef.current) setDragging(true)
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = requestRef.current ? 'none' : 'copy'
          }}
          onDragLeave={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1)
            if (dragDepth.current === 0) setDragging(false)
          }}
          onDrop={dropFile}>
          <p>{t('Drop a mail file here')}</p>
          <FilePicker label={t('Mail file (.mbox or .eml)')} file={file} disabled={busy} onChange={selectFile} />
        </div>
        <label htmlFor={`${id}-folder`}>{t('Target folder')}</label>
        <input
          id={`${id}-folder`}
          list={`${id}-folders`}
          value={mailbox}
          placeholder="Imported"
          maxLength={255}
          disabled={busy}
          onChange={(event) => {
            setMailbox(event.target.value)
            setResult(null)
            setError('')
          }}
        />
        <datalist id={`${id}-folders`}>
          {[...new Set(['Imported', ...mailboxes])].map(name => <option key={name} value={name} />)}
        </datalist>

        <section className="mail-import-modal__archives" aria-label={t('Detect Thunderbird / Apple Mail')}>
          <button type="button" disabled={busy} onClick={() => run('detect')}>
            {t('Detect Thunderbird / Apple Mail')}
          </button>
          {archives?.length > 0 && (
            <ul>
              {archives.map(archive => {
                const importable = archive.size_bytes <= MAX_ARCHIVE_BYTES
                return (
                  <li key={archive.path}>
                    <div title={archive.path}>
                      <bdi>{archive.label}</bdi> · {archive.client === 'thunderbird' ? 'Thunderbird' : 'Apple Mail'} · {formatAttachmentSize(archive.size_bytes, i18n.resolvedLanguage || i18n.language)}
                    </div>
                    {importable ? (
                      <button type="button" disabled={busy} onClick={() => run('import', archive)}>
                        {t('Import {{archive}}', { archive: archive.label })}
                      </button>
                    ) : <span>{t('This archive exceeds 50 MiB.')}</span>}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <div className="mail-import-modal__status" role="status" aria-atomic="true">
          {busy && <p id={`${id}-progress`}>{t(work === 'detect' ? 'Searching for local mail archives…' : 'Importing mail…')}</p>}
          {archives?.length === 0 && !busy && !result && !error && <p>{t('No local Thunderbird or Apple Mail archives found.')}</p>}
          {result && (
            <p>{withSlot(t('Folder {{folder}}: {{imported}} imported, {{duplicates}} duplicates skipped, {{failed}} failed.', {
              folder: SLOT,
              imported: Number(result.imported) || 0,
              duplicates: Number(result.skipped_duplicates) || 0,
              failed: Number(result.failed) || 0,
            }), <bdi>{result.mailbox}</bdi>)}</p>
          )}
        </div>
        {busy && <progress aria-labelledby={`${id}-progress`} />}
        {error && <p className="mail-import-modal__error" role="alert">{error}</p>}
        {Array.isArray(result?.errors) && result.errors.length > 0 && (
          <details>
            <summary>{t('Record errors')}</summary>
            <ul>
              {result.errors.map(({ record, message }, index) => (
                <li key={`${record}-${index}`}>{t('Record {{record}}: {{message}}', { record, message })}</li>
              ))}
            </ul>
            {result.failed > result.errors.length && <p>{t('Showing the first {{count}} errors.', { count: result.errors.length })}</p>}
          </details>
        )}

        <div className="mail-import-modal__actions">
          <button type="button" aria-disabled={busy} onClick={close}>{t('Close')}</button>
          <button type="submit" disabled={!file || busy}>{t('Import')}</button>
        </div>
      </form>
    </dialog>
  )
}
