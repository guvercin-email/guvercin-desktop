import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  buildTaskFromActionItem, exportMeetingNoteMarkdown, loadMeetingNote, meetingNoteKey, saveMeetingNote,
} from '../utils/meetingNotes.js'
import './MeetingNotesPanel.css'

// Keep the guard across a quick close/reopen. Only the originating editor's
// account and event are captured by the async operation.
const pending = new Set()
const changed = 'guvercin-meeting-notes-changed'

/** onCreateTask(card) returns the created Todo record or its ID, optionally via a Promise. */
export default function MeetingNotesPanel({ accountId, event, onCreateTask }) {
  const noteKey = meetingNoteKey(accountId, event)
  return <NoteEditor key={noteKey} noteKey={noteKey} accountId={accountId} event={event} onCreateTask={onCreateTask} />
}

function NoteEditor({ accountId, event, noteKey, onCreateTask }) {
  const { t } = useTranslation()
  const id = useId()
  const input = useRef(null)
  const draft = useRef(null)
  const [note, setNote] = useState(() => loadMeetingNote(accountId, event))
  const [text, setText] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    function refresh(e) {
      if (e.key && e.key !== noteKey) return
      if (!draft.current) setNote(loadMeetingNote(accountId, event))
    }
    window.addEventListener('storage', refresh)
    window.addEventListener(changed, refresh)
    return () => {
      window.removeEventListener('storage', refresh)
      window.removeEventListener(changed, refresh)
    }
  }, [accountId, event, noteKey])

  if (!note) return <p role="alert">{t('Meeting notes are unavailable.')}</p>

  // Re-read before applying a patch, especially after awaiting task creation.
  // A failed write keeps the draft (including any new task ID) for retry.
  function update(patch) {
    const current = draft.current ?? loadMeetingNote(accountId, event)
    if (!current) {
      setError(t('Meeting notes are unavailable.'))
      return false
    }
    const next = patch(current)
    setStatus('')
    try {
      saveMeetingNote(accountId, event, next)
    } catch (err) {
      if (err instanceof RangeError) {
        setError(t('Meeting notes are limited to 64 KiB and 200 action items.'))
        return false
      }
      draft.current = next
      setNote(next)
      setError(t('Changes could not be saved on this device.'))
      return true
    }
    draft.current = null
    setError('')
    window.dispatchEvent(new Event(changed))
    return true
  }

  function changeItem(item, changes) {
    return update(current => ({
      ...current,
      actionItems: current.actionItems.map(row => row.id === item.id ? { ...row, ...changes } : row),
    }))
  }

  function addItem() {
    if (!text.trim()) return
    const item = { id: crypto.randomUUID(), text: text.trim(), done: false, linkedTaskId: null }
    if (update(current => ({ ...current, actionItems: [...current.actionItems, item] }))) {
      setText('')
      input.current.focus()
    }
  }

  function deleteItem(item) {
    update(current => ({ ...current, actionItems: current.actionItems.filter(row => row.id !== item.id) }))
    input.current.focus()
  }

  async function createTask(item, actionKey) {
    if (!onCreateTask || draft.current || item.linkedTaskId != null || pending.has(actionKey)) return

    async function createOnce() {
      const latest = loadMeetingNote(accountId, event)?.actionItems.find(row => row.id === item.id)
      const task = buildTaskFromActionItem(event, latest)
      if (!task) return
      const result = await onCreateTask(task)
      const linkedTaskId = result?.id ?? result
      if (!Number.isSafeInteger(linkedTaskId) && !(typeof linkedTaskId === 'string' && linkedTaskId.trim())) {
        throw new TypeError('Missing task ID')
      }
      changeItem(item, { linkedTaskId })
      setStatus(t('Task added'))
    }

    pending.add(actionKey)
    window.dispatchEvent(new Event(changed))
    setStatus('')
    try {
      // Another calendar window may have clicked before the storage event.
      // Never queue a second creation behind a pending one.
      if (navigator.locks?.request) {
        await navigator.locks.request(actionKey, { ifAvailable: true }, lock => lock && createOnce())
      } else {
        await createOnce()
      }
    } catch {
      setStatus(t('Could not create the task.'))
    } finally {
      pending.delete(actionKey)
      window.dispatchEvent(new Event(changed))
    }
  }

  async function copyNote() {
    try {
      await navigator.clipboard.writeText(exportMeetingNoteMarkdown(event, note, t))
      setStatus(t('Copied'))
    } catch {
      setStatus(t('Could not copy to clipboard'))
    }
  }

  return (
    <section className="meeting-notes" aria-labelledby={id}>
      <header>
        <h4 id={id}>{t('Meeting notes')}</h4>
        <small>{t('Local only — not shared with attendees')}</small>
      </header>
      <label>
        {t('Agenda', { context: 'meeting' })}
        <textarea dir="auto" rows={3} value={note.agenda}
          onChange={e => update(current => ({ ...current, agenda: e.target.value }))} />
      </label>
      <label>
        {t('Decisions')}
        <textarea dir="auto" rows={3} value={note.decisions}
          onChange={e => update(current => ({ ...current, decisions: e.target.value }))} />
      </label>
      <div role="group" aria-labelledby={id + '-items'}>
        <h5 id={id + '-items'}>{t('Action Items')}</h5>
        <ul>
          {note.actionItems.map((item, index) => {
            const actionKey = JSON.stringify([noteKey, item.id])
            const busy = pending.has(actionKey)
            const linked = item.linkedTaskId != null
            const labelId = id + '-action-' + index
            return (
              <li key={item.id}>
                <label>
                  <input type="checkbox" checked={item.done}
                    onChange={e => changeItem(item, { done: e.target.checked })} />
                  <bdi id={labelId}>{item.text}</bdi>
                </label>
                <button type="button" aria-describedby={labelId} aria-busy={busy}
                  disabled={!onCreateTask || !!draft.current}
                  aria-disabled={busy || linked || !onCreateTask || !!draft.current}
                  onClick={() => createTask(item, actionKey)}>
                  {linked ? t('Task linked') : busy ? t('Saving…') : t('Create task')}
                </button>
                <button type="button" disabled={busy} aria-label={t('Delete {{name}}', { name: item.text })}
                  onClick={() => deleteItem(item)}>{t('Delete')}</button>
              </li>
            )
          })}
        </ul>
        <div className="meeting-notes-add">
          <input type="text" dir="auto" ref={input} aria-label={t('New action item')}
            value={text} onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
              e.preventDefault()
              addItem()
            }} />
          <button type="button" disabled={!text.trim()} onClick={addItem}>{t('Add')}</button>
        </div>
      </div>
      {error && <div role="alert">{error} {draft.current && (
        <button type="button" onClick={() => update(current => current)}>{t('Retry')}</button>
      )}</div>}
      <footer>
        <button type="button" onClick={copyNote}>{t('Copy as Markdown')}</button>
        <span role="status">{status}</span>
      </footer>
    </section>
  )
}
