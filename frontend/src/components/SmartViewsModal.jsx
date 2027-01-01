import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
  countSmartView, deleteSmartView, isStarterView, loadSmartViews, saveSmartView,
  setSmartViewPinned, validateSmartView,
} from '../utils/smartViews.js'
import './SmartViewsModal.css'

function displayName(view, t) {
  switch (view.id) {
    case 'unread-week': return t('Unread this week')
    case 'large-attachments': return t('Large attachments')
    case 'starred': return t('Starred')
    case 'action-needed': return t('Action needed')
    default: return view.name
  }
}

function countsLabel(t, { total, unread }) {
  return t('{{total}} total · {{unread}} unread', { total, unread })
}

// Remount on account changes so drafts and cached counts cannot leak across accounts.
export default function SmartViewsModal({ open = true, accountId, ...props }) {
  if (!open || accountId == null || !String(accountId).trim()) return null
  return <ViewsDialog key={accountId} accountId={accountId} {...props} />
}

function ViewsDialog({ accountId, mails, onApplyView, onClose, onViewsChange }) {
  const { t } = useTranslation()
  const titleId = useId()
  const dialogRef = useRef(null)
  const newRef = useRef(null)
  const cancelRef = useRef(null)
  const trigger = useRef(null)
  const [views, setViews] = useState(() => loadSmartViews(accountId))
  const [editing, setEditing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(Date.now)

  const closeOnEscape = useEffectEvent(() => onClose?.())
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previous = dialog.ownerDocument.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
    newRef.current.focus()
    return () => {
      release()
      dialog.close?.()
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    const refresh = () => setNow(Date.now())
    const timer = setInterval(refresh, 30000)
    window.addEventListener('focus', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  useLayoutEffect(() => {
    if (deleting) cancelRef.current.focus()
    else if (!editing && trigger.current) {
      const button = [...dialogRef.current.querySelectorAll('[data-action]')]
        .find((node) => node.dataset.action === trigger.current)
      const target = button ?? newRef.current
      target.focus()
      trigger.current = null
    }
  }, [editing, deleting])

  const cache = useMemo(() => (Array.isArray(mails) ? mails : []).filter((mail) => {
    const owner = mail?.account_id ?? mail?.accountId
    return owner == null || String(owner) === String(accountId)
  }), [accountId, mails])

  function begin(action, view) {
    trigger.current = action + '-' + view.id
    setFailed(false)
    if (action === 'delete') setDeleting(view)
    else setEditing(view)
  }

  function reset() {
    setEditing(null)
    setDeleting(null)
    setFailed(false)
  }

  function update(change) {
    let next
    try {
      next = change()
    } catch {
      setFailed(true)
      return
    }
    setViews(next)
    reset()
    onViewsChange?.(next)
  }

  return (
    <dialog ref={dialogRef} className="smart-views" aria-labelledby={titleId} aria-modal="true"
      onCancel={(event) => { event.preventDefault(); onClose?.() }}
      onKeyDown={(event) => {
        if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
      }}>
      <header>
        <h2 id={titleId}>{editing ? (editing.id ? t('Edit smart view') : t('New smart view')) : t('Smart views')}</h2>
        <button type="button" onClick={() => onClose?.()}>{t('Close')}</button>
      </header>
      {failed && <p role="alert">{t('Could not save smart views. Try again.')}</p>}
      {editing ? (
        <ViewEditor initial={editing} views={views} mails={cache} now={now} onCancel={reset}
          onSave={(draft) => update(() => saveSmartView(accountId, draft))} />
      ) : deleting ? (
        <section aria-labelledby={titleId + '-confirm'}>
          <p id={titleId + '-confirm'}>{t('Delete the smart view “{{name}}”?', { name: deleting.name })}</p>
          <div className="smart-views__actions">
            <button type="button" ref={cancelRef} aria-describedby={titleId + '-confirm'} onClick={reset}>{t('Cancel')}</button>
            <button type="button" onClick={() => update(() => deleteSmartView(accountId, deleting.id))}>{t('Delete')}</button>
          </div>
        </section>
      ) : (
        <>
          <button type="button" ref={newRef} className="smart-views__primary"
            onClick={() => {
              trigger.current = 'new'
              setFailed(false)
              setEditing({ name: '', query: '' })
            }}>{t('New smart view')}</button>
          <ul>
            {views.map((view) => (
              <ViewRow key={view.id} view={view} mails={cache} now={now}
                onApplyView={onApplyView} onAction={begin}
                onPin={() => update(() => setSmartViewPinned(accountId, view.id, !view.pinned))} />
            ))}
          </ul>
        </>
      )}
    </dialog>
  )
}

function ViewRow({ view, mails, now, onApplyView, onPin, onAction }) {
  const { t } = useTranslation()
  const name = displayName(view, t)
  const counts = useMemo(() => countSmartView(view.query, mails, now), [view.query, mails, now])
  return (
    <li>
      <button type="button" className="smart-views__apply" onClick={() => onApplyView?.(view)}>
        <strong dir="auto">{name}</strong>
        <code dir="ltr">{view.query}</code>
        <span>{countsLabel(t, counts)}</span>
      </button>
      <div className="smart-views__actions">
        <button type="button" onClick={onPin}
          aria-label={view.pinned ? t('Unpin {{name}}', { name }) : t('Pin {{name}}', { name })}>
          {view.pinned ? t('Unpin') : t('Pin')}
        </button>
        {!isStarterView(view.id) && (
          <>
            <button type="button" data-action={'edit-' + view.id} aria-label={t('Edit {{name}}', { name })}
              onClick={() => onAction('edit', view)}>{t('Edit')}</button>
            <button type="button" data-action={'delete-' + view.id} aria-label={t('Delete {{name}}', { name })}
              onClick={() => onAction('delete', view)}>{t('Delete')}</button>
          </>
        )}
      </div>
    </li>
  )
}

function ViewEditor({ initial, views, mails, now, onSave, onCancel }) {
  const { t } = useTranslation()
  const id = useId()
  const nameRef = useRef(null)
  const [name, setName] = useState(initial.name)
  const [query, setQuery] = useState(initial.query)
  const draft = { id: initial.id, name, query }
  const error = validateSmartView(draft, views)
  const preview = useMemo(() => countSmartView(query, mails, now), [query, mails, now])
  const nameError = error === 'duplicate' ? t('A smart view with this name already exists.')
    : name && error === 'name' ? t('Name must be between 1 and 100 characters.') : ''
  const queryError = query && !preview.valid
  useLayoutEffect(() => { nameRef.current.focus() }, [])

  return (
    <form onSubmit={(event) => {
      event.preventDefault()
      if (!error) onSave(draft)
    }}>
      <label htmlFor={id + '-name'}>{t('Name')}</label>
      <input id={id + '-name'} ref={nameRef} dir="auto" required value={name}
        aria-invalid={Boolean(nameError)} aria-describedby={nameError ? id + '-error' : undefined}
        onChange={(event) => setName(event.target.value)} />
      {nameError && <span id={id + '-error'} role="alert">{nameError}</span>}
      <label htmlFor={id + '-query'}>{t('Search query')}</label>
      <textarea id={id + '-query'} dir="ltr" rows={3} required spellCheck={false} value={query}
        aria-invalid={Boolean(queryError)} aria-describedby={id + '-preview'}
        placeholder={'from:"Ada Yılmaz" has:attachment larger:5m'}
        onChange={(event) => setQuery(event.target.value)} />
      <div role="status" id={id + '-preview'} aria-atomic="true">
        {queryError ? t('Enter a valid search query of at most 16 KiB.')
          : preview.valid ? countsLabel(t, preview) : t('Preview matches in cached mail as you type.')}
      </div>
      <details>
        <summary>{t('Search examples')}</summary>
        <code dir="ltr">from:"Ada Yılmaz" to:team subject:"project update"</code>
        <code dir="ltr">is:unread is:starred newer:7d</code>
        <code dir="ltr">has:attachment larger:5m older:30d</code>
      </details>
      <div className="smart-views__actions">
        <button type="button" onClick={onCancel}>{t('Cancel')}</button>
        <button type="submit" className="smart-views__primary" disabled={Boolean(error)}>{t('Save')}</button>
      </div>
    </form>
  )
}
