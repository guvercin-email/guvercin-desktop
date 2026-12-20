import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { formatAttachmentSize } from '../utils/composeAttachments.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { importMailFile } from '../utils/importApi.js'
import './MailImportModal.css'

export default function MailImportModal({ open, accountId, mailboxes = [], onClose }) {
  return open && (
    <ImportDialog key={accountId} accountId={accountId} mailboxes={mailboxes} onClose={onClose} />
  )
}

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024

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
  const [file, setFile] = useState(null)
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
        if (!signal.aborted) setArchives(found)
      } else {
        const imported = archive
          ? await archiveRequest(accountId, 'local-path', signal, { path: archive.path, mailbox })
          : await importMailFile(accountId, file, mailbox, { signal })
        if (!signal.aborted) setResult(imported)
      }
    } catch (failure) {
      if (!signal.aborted) {
        setError(detecting ? t('Could not detect local mail archives.') : failure.message || t('Mail import failed.'))
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null
        setWork(null)
      }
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
      <h2 id={`${id}-title`}>Import mail</h2>
      <p id={`${id}-description`}>Import into this account’s local mail cache. Each file can be up to 50 MiB.</p>
      <details>
        <summary>Export from Thunderbird or Apple Mail</summary>
        <ul>
          <li>Thunderbird — In ImportExportTools NG, right-click a folder and choose Export Folder to save an MBOX. For an EML, select a message and choose File → Save As → File.</li>
          <li>Apple Mail — Select a mailbox and choose Mailbox → Export Mailbox. In Finder, open the exported package and select the file named <code>mbox</code> inside it.</li>
        </ul>
      </details>
      <form onSubmit={submit}>
        <label htmlFor={`${id}-file`}>Mail file (.mbox or .eml)</label>
        <input id={`${id}-file`} type="file" disabled={busy} required onChange={(event) => {
          setFile(event.target.files[0] ?? null)
          setResult(null)
          setError('')
        }} />
        <label htmlFor={`${id}-folder`}>Target folder</label>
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

        <section aria-label={t('Detect Thunderbird / Apple Mail')}>
          <button type="button" disabled={busy} onClick={() => run('detect')}>
            {t('Detect Thunderbird / Apple Mail')}
          </button>
          {archives?.length === 0 && <p role="status">{t('No local Thunderbird or Apple Mail archives found.')}</p>}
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

        <div role="status" aria-atomic="true">
          {work === 'detect' && <p>{t('Searching for local mail archives…')}</p>}
          {work === 'import' && <p>Importing mail…</p>}
          {result && (
            <p>Folder <bdi>{result.mailbox}</bdi>. {result.imported} imported, {result.skipped_duplicates} duplicates skipped, {result.failed} failed.</p>
          )}
        </div>
        {error && <p className="mail-import-modal__error" role="alert">{error}</p>}
        {result?.errors?.length > 0 && (
          <details>
            <summary>Record errors</summary>
            <ul>
              {result.errors.map(({ record, message }) => <li key={record}>Record {record}. {message}</li>)}
            </ul>
            {result.failed > result.errors.length && <p>Showing the first {result.errors.length} errors.</p>}
          </details>
        )}

        <div className="mail-import-modal__actions">
          <button type="button" aria-disabled={busy} onClick={close}>Close</button>
          <button type="submit" disabled={!file || busy}>Import</button>
        </div>
      </form>
    </dialog>
  )
}
