import { useCallback, useId, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import {
  PRIVATE_NOTE_LIMIT,
  deletePrivateNote,
  getPrivateNote,
  isValidPrivateNote,
  privateNoteKey,
  privateNoteSource,
  savePrivateNote,
  subscribePrivateNotes,
} from '../utils/privateNotes.js'
import './PrivateNoteCard.css'

// Mount beside the reader header, outside the quoted/exported message body.
// Pass accountId, mailbox, uid and uidValidity from one verified message.
export default function PrivateNoteCard(props) {
  const source = privateNoteSource(props)
  if (!source || props.keyringBlocked) return null
  // Reset even a collapsed draft before painting a different message.
  return <NoteEditor key={privateNoteKey(source)} source={source} />
}

function preview(text) {
  const chars = Array.from(text.trim().replace(/\s+/g, ' '))
  return chars.length > 90 ? chars.slice(0, 90).join('') + '…' : chars.join('')
}

function NoteEditor({ source }) {
  const { t } = useTranslation()
  const id = useId()
  const toggle = useRef(null)
  const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState(null)
  const [status, setStatus] = useState('')

  const subscribe = useCallback(onChange => subscribePrivateNotes(clearedAccount => {
    if (clearedAccount === source.accountId) {
      setOpen(false)
      setEdit(null)
      setStatus('')
    }
    onChange()
  }), [source.accountId])
  const note = useSyncExternalStore(subscribe, () => getPrivateNote(source), () => null)
  const draft = edit?.text ?? ''
  const length = Array.from(draft).length
  const tooLong = length > PRIVATE_NOTE_LIMIT
  const conflict = edit !== null && edit.original !== note
  const canSave = !conflict && isValidPrivateNote(draft)

  function close(message = '') {
    setOpen(false)
    setEdit(null)
    setStatus(message)
    toggle.current?.focus()
  }

  function toggleEditor() {
    if (!open && !edit) setEdit({ original: note, text: note?.text ?? '' })
    setStatus('')
    setOpen(!open)
  }

  function save() {
    if (canSave && savePrivateNote(source, draft, edit.original)) close(t('Private note saved.'))
  }

  function remove() {
    if (note && deletePrivateNote(source, edit.original)) close(t('Private note deleted.'))
  }

  function handleKeyDown(event) {
    // Reader and compose shortcuts must never see editor keystrokes.
    event.stopPropagation()
    if (!open || event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      save()
    }
  }

  return (
    <section className="private-note" data-html2canvas-ignore="true" translate="no"
      aria-labelledby={id} onKeyDown={handleKeyDown}>
      <button className="private-note__toggle" type="button" ref={toggle}
        aria-labelledby={id} aria-describedby={id + '-privacy'}
        aria-expanded={open} aria-controls={id + '-panel'} onClick={toggleEditor}>
        <span className="private-note__badge" id={id}>{t('Private note')}</span>
        <span id={id + '-privacy'}>{t('Local only — never sent or forwarded')}</span>
        <span className="private-note__indicator" aria-hidden="true">{open ? '−' : '+'}</span>
        {!open && note && <bdi className="private-note__preview" dir="auto">{preview(note.text)}</bdi>}
      </button>
      <div id={id + '-panel'} hidden={!open}>
        {open && (
          <div className="private-note__editor">
            <span id={id + '-lifetime'}>{t('Notes are cleared when you reload or close this window.')}</span>
            <textarea
              autoFocus rows={3} dir="auto" autoComplete="off" spellCheck={false}
              aria-labelledby={id} aria-describedby={id + '-privacy ' + id + '-lifetime ' + id + '-count'}
              aria-invalid={tooLong || draft.includes('\0')}
              value={draft} onChange={event => setEdit({ ...edit, text: event.target.value })}
            />
            {tooLong && <span role="alert">{t('Shorten the note to fit the character limit.')}</span>}
            {conflict && (
              <div>
                <span role="alert">{t('This note changed elsewhere. Cancel to load the latest version.')}</span>
                {note && <p dir="auto">{note.text}</p>}
              </div>
            )}
            <div className="private-note__actions">
              <span id={id + '-count'} dir="ltr">{length} / {PRIVATE_NOTE_LIMIT}</span>
              <button type="button" className="private-note__save" disabled={!canSave} onClick={save}>
                {t('Save')}
              </button>
              {note && <button type="button" disabled={conflict} onClick={remove}>{t('Delete')}</button>}
              <button type="button" onClick={() => close()}>{t('Cancel')}</button>
            </div>
          </div>
        )}
      </div>
      <span className="private-note__status" role="status">{status}</span>
    </section>
  )
}
