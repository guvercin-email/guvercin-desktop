import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { createFocusTrap } from '../utils/focusTrap.js'
import { importMailFile } from '../utils/importApi.js'
import './MailImportModal.css'

export default function MailImportModal({ open, accountId, mailboxes = [], onClose }) {
  return open && (
    <ImportDialog key={accountId} accountId={accountId} mailboxes={mailboxes} onClose={onClose} />
  )
}

function ImportDialog({ accountId, mailboxes, onClose }) {
  const id = useId()
  const dialogRef = useRef(null)
  const requestRef = useRef(null)
  const [file, setFile] = useState(null)
  const [mailbox, setMailbox] = useState('Imported')
  const [busy, setBusy] = useState(false)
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

  async function submit(event) {
    event.preventDefault()
    if (requestRef.current || !file) return
    const controller = new AbortController()
    requestRef.current = controller
    const { signal } = controller
    setBusy(true)
    setResult(null)
    setError('')
    try {
      const imported = await importMailFile(accountId, file, mailbox, { signal })
      if (!signal.aborted) setResult(imported)
    } catch (failure) {
      if (!signal.aborted) setError(failure.message || 'Mail import failed.')
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null
        setBusy(false)
      }
    }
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

        <div role="status" aria-atomic="true">
          {busy && <p>Importing mail…</p>}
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
