import { useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
  MAX_BODY_LENGTH,
  MAX_IMPORT_BYTES,
  MAX_TITLE_LENGTH,
  SNIPPET_VARIABLES,
  duplicateSnippetRecord,
  expandSnippetBody,
  exportSnippetsJson,
  generateSnippetId,
  importSnippetsJson,
  loadSnippets,
  matchSnippets,
  normalizeSnippetTags,
  saveSnippets,
  validateSnippetShortcut,
} from '../utils/snippetExpander.js'
import './SnippetStudioModal.css'

const DEFAULT_SAMPLE_CONTEXT = Object.freeze({
  recipientFirstName: 'Ada',
  recipientEmail: 'ada@example.org',
  senderName: 'Deniz',
  subject: 'Quarterly roadmap',
})

function emptyDraft() {
  return {
    id: null,
    shortcut: '',
    title: '',
    tagsInput: '',
    body: '',
  }
}

function draftFromSnippet(snippet) {
  return {
    id: snippet.id,
    shortcut: snippet.shortcut ?? '',
    title: snippet.title ?? '',
    tagsInput: Array.isArray(snippet.tags) ? snippet.tags.join(', ') : '',
    body: snippet.body ?? '',
  }
}

function shortcutValidationMessage(result, t) {
  if (result.valid) return ''
  switch (result.error) {
    case 'required':
      return t('Shortcut is required.')
    case 'too_short':
      return t('Shortcut must be at least 2 characters.')
    case 'too_long':
      return t('Shortcut must be 32 characters or fewer.')
    case 'duplicate':
      return t('A snippet with this shortcut already exists.')
    default:
      return t('Use lowercase letters, numbers, dashes, or underscores only.')
  }
}

export default function SnippetStudioModal({
  open = true,
  accountId = 'default',
  initialSnippets,
  sampleContext,
  now,
  onSnippetsChange,
  onInsertSnippet,
  onClose,
}) {
  if (!open) return null
  return (
    <SnippetStudioDialog
      key={String(accountId ?? 'default')}
      accountId={accountId}
      initialSnippets={initialSnippets}
      sampleContext={sampleContext}
      now={now}
      onSnippetsChange={onSnippetsChange}
      onInsertSnippet={onInsertSnippet}
      onClose={onClose}
    />
  )
}

function SnippetStudioDialog({
  accountId,
  initialSnippets,
  sampleContext,
  now,
  onSnippetsChange,
  onInsertSnippet,
  onClose,
}) {
  const { t } = useTranslation()
  const baseId = useId()
  const titleId = `${baseId}-title`
  const descId = `${baseId}-desc`
  const dialogRef = useRef(null)
  const shortcutInputRef = useRef(null)
  const bodyInputRef = useRef(null)

  const [snippets, setSnippets] = useState(() => (
    Array.isArray(initialSnippets)
      ? initialSnippets.map((item) => ({ ...item, tags: [...(item.tags ?? [])] }))
      : loadSnippets(accountId)
  ))
  const [searchQuery, setSearchQuery] = useState('')
  const [activeTag, setActiveTag] = useState('')
  const [draft, setDraft] = useState(() => {
    const initialList = Array.isArray(initialSnippets) ? initialSnippets : loadSnippets(accountId)
    return initialList.length > 0 ? draftFromSnippet(initialList[0]) : emptyDraft()
  })
  const [pendingDeleteId, setPendingDeleteId] = useState(null)
  const [panelMode, setPanelMode] = useState('editor')
  const [importText, setImportText] = useState('')
  const [importMode, setImportMode] = useState('merge')
  const [statusMessage, setStatusMessage] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  const [previewContext, setPreviewContext] = useState(() => ({
    ...DEFAULT_SAMPLE_CONTEXT,
    ...(sampleContext && typeof sampleContext === 'object' ? sampleContext : {}),
  }))

  const closeOnEscape = useEffectEvent(() => onClose?.())

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    const release = createFocusTrap(dialog, { onEscape: closeOnEscape })
    return () => release()
  }, [])

  const allTags = useMemo(() => {
    const set = new Set()
    for (const snippet of snippets) {
      for (const tag of snippet.tags ?? []) {
        if (tag) set.add(tag)
      }
    }
    return [...set].sort()
  }, [snippets])

  const visibleSnippets = useMemo(() => {
    const tagFiltered = activeTag
      ? snippets.filter((snippet) => Array.isArray(snippet.tags) && snippet.tags.includes(activeTag))
      : snippets
    return matchSnippets(tagFiltered, searchQuery)
  }, [snippets, activeTag, searchQuery])

  const shortcutCheck = useMemo(
    () => validateSnippetShortcut(draft.shortcut, snippets, draft.id),
    [draft.shortcut, snippets, draft.id],
  )
  const shortcutError = draft.shortcut.length > 0 && !shortcutCheck.valid
    ? shortcutValidationMessage(shortcutCheck, t)
    : ''
  const canSave = shortcutCheck.valid && Boolean(draft.body.trim())

  const livePreview = useMemo(
    () => expandSnippetBody(draft.body, { ...previewContext, now }),
    [draft.body, previewContext, now],
  )

  const exportPayload = useMemo(() => exportSnippetsJson(snippets), [snippets])

  function commitSnippets(nextList, message) {
    setErrorMessage('')
    try {
      if (!Array.isArray(initialSnippets)) {
        saveSnippets(accountId, nextList)
      }
    } catch {
      setErrorMessage(t('Could not save snippets to local storage. Try again.'))
      return false
    }
    setSnippets(nextList)
    onSnippetsChange?.(nextList)
    if (message) setStatusMessage(message)
    return true
  }

  function startNewSnippet() {
    setPanelMode('editor')
    setPendingDeleteId(null)
    setErrorMessage('')
    setStatusMessage('')
    setDraft(emptyDraft())
    queueMicrotask(() => shortcutInputRef.current?.focus())
  }

  function selectSnippet(snippet) {
    setPanelMode('editor')
    setPendingDeleteId(null)
    setErrorMessage('')
    setDraft(draftFromSnippet(snippet))
  }

  function handleSaveSnippet(event) {
    event.preventDefault()
    if (!canSave) {
      setErrorMessage(
        !shortcutCheck.valid
          ? shortcutValidationMessage(shortcutCheck, t)
          : t('Snippet body cannot be empty.'),
      )
      return
    }

    const nowIso = new Date().toISOString()
    const tags = normalizeSnippetTags(draft.tagsInput)
    const title = draft.title.trim().slice(0, MAX_TITLE_LENGTH) || draft.shortcut
    const body = draft.body.slice(0, MAX_BODY_LENGTH)

    if (draft.id) {
      const nextList = snippets.map((item) => (
        item.id === draft.id
          ? {
              ...item,
              shortcut: draft.shortcut,
              title,
              body,
              tags,
              updatedAt: nowIso,
            }
          : item
      ))
      if (commitSnippets(nextList, t('Saved /{{shortcut}}.', { shortcut: draft.shortcut }))) {
        const updated = nextList.find((item) => item.id === draft.id)
        if (updated) setDraft(draftFromSnippet(updated))
      }
    } else {
      const created = {
        id: generateSnippetId(),
        shortcut: draft.shortcut,
        title,
        body,
        tags,
        usageCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      const nextList = [created, ...snippets]
      if (commitSnippets(nextList, t('Created /{{shortcut}}.', { shortcut: created.shortcut }))) {
        setDraft(draftFromSnippet(created))
      }
    }
  }

  function handleDuplicateSnippet(snippet) {
    const copy = duplicateSnippetRecord(snippet, snippets)
    const nextList = [copy, ...snippets]
    if (commitSnippets(nextList, t('Duplicated as /{{shortcut}}.', { shortcut: copy.shortcut }))) {
      setPanelMode('editor')
      setPendingDeleteId(null)
      setDraft(draftFromSnippet(copy))
    }
  }

  function handleConfirmDelete(snippet) {
    const nextList = snippets.filter((item) => item.id !== snippet.id)
    if (commitSnippets(nextList, t('Deleted /{{shortcut}}.', { shortcut: snippet.shortcut }))) {
      setPendingDeleteId(null)
      if (draft.id === snippet.id) {
        setDraft(nextList.length > 0 ? draftFromSnippet(nextList[0]) : emptyDraft())
      }
      if (activeTag && !nextList.some((item) => item.tags?.includes(activeTag))) {
        setActiveTag('')
      }
    }
  }

  function insertVariableToken(token) {
    const textarea = bodyInputRef.current
    const currentBody = draft.body
    const start = textarea && typeof textarea.selectionStart === 'number'
      ? textarea.selectionStart
      : currentBody.length
    const end = textarea && typeof textarea.selectionEnd === 'number'
      ? textarea.selectionEnd
      : currentBody.length
    const nextBody = currentBody.slice(0, start) + token + currentBody.slice(end)
    const nextPos = start + token.length

    setDraft((prev) => ({ ...prev, body: nextBody }))
    queueMicrotask(() => {
      if (bodyInputRef.current) {
        bodyInputRef.current.focus()
        bodyInputRef.current.setSelectionRange?.(nextPos, nextPos)
      }
    })
  }

  async function handleDownloadJson() {
    setErrorMessage('')
    try {
      const blob = new Blob([exportPayload], { type: 'application/json' })
      const filename = 'guvercin-snippets.json'
      if (isNativeDownloadAvailable()) {
        await saveNativeDownload(blob, filename)
      } else {
        downloadBlob(blob, filename)
      }
      setStatusMessage(t('Exported {{count}} snippets to JSON.', { count: snippets.length }))
    } catch {
      setErrorMessage(t('Could not export snippets JSON.'))
    }
  }

  async function handleCopyJson() {
    setErrorMessage('')
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(exportPayload)
        setStatusMessage(t('Copied snippets JSON to clipboard.'))
      } else {
        setErrorMessage(t('Clipboard is unavailable in this environment.'))
      }
    } catch {
      setErrorMessage(t('Could not copy snippets JSON.'))
    }
  }

  async function handleImportFile(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setErrorMessage('')
    if (file.size > MAX_IMPORT_BYTES) {
      setErrorMessage(t('JSON file must be 256 KiB or smaller.'))
      return
    }
    try {
      const raw = typeof file.text === 'function'
        ? await file.text()
        : new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      setImportText(raw)
      setStatusMessage(t('Loaded JSON file. Review and click Import snippets.'))
    } catch {
      setErrorMessage(t('Could not read the selected JSON file.'))
    }
  }

  function handleRunImport() {
    setErrorMessage('')
    const result = importSnippetsJson(importText, snippets, { mode: importMode })
    if (!result.ok) {
      switch (result.error) {
        case 'too_large':
          setErrorMessage(t('JSON payload must be 256 KiB or smaller.'))
          break
        case 'invalid_json':
          setErrorMessage(t('Invalid JSON syntax. Check the content and try again.'))
          break
        case 'invalid_format':
          setErrorMessage(t('Expected a guvercin snippet JSON file or array.'))
          break
        default:
          setErrorMessage(t('No valid new snippets found to import.'))
      }
      return
    }

    const message = result.skipped > 0
      ? t('Imported {{imported}} snippets ({{skipped}} skipped).', {
          imported: result.imported,
          skipped: result.skipped,
        })
      : t('Imported {{imported}} snippets.', { imported: result.imported })

    if (commitSnippets(result.nextSnippets, message)) {
      setImportText('')
      setPanelMode('editor')
      if (result.nextSnippets.length > 0) {
        setDraft(draftFromSnippet(result.nextSnippets[0]))
      }
    }
  }

  const parsedDraftTags = useMemo(() => normalizeSnippetTags(draft.tagsInput), [draft.tagsInput])
  const previewBeforeCaret = livePreview.text.slice(0, livePreview.cursorOffset)
  const previewAfterCaret = livePreview.text.slice(livePreview.cursorOffset)

  return (
    <div
      className="snippet-studio__backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose?.()
      }}
    >
      <section
        ref={dialogRef}
        className="snippet-studio"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' && event.key !== 'Tab') {
            event.stopPropagation()
          }
        }}
      >
        <header className="snippet-studio__header">
          <div className="snippet-studio__heading">
            <h2 id={titleId}>{t('Snippet Studio')}</h2>
            <p id={descId} className="snippet-studio__subtitle">
              {t('Local slash-command text expander and email macros in guvercin. Stored only on this device.')}
            </p>
          </div>
          <div className="snippet-studio__header-actions">
            <button
              type="button"
              className={`snippet-studio__btn${panelMode === 'transfer' ? ' snippet-studio__btn--active' : ''}`}
              aria-pressed={panelMode === 'transfer'}
              onClick={() => {
                setErrorMessage('')
                setPanelMode((prev) => (prev === 'transfer' ? 'editor' : 'transfer'))
              }}
            >
              {t('Import / Export')}
            </button>
            <button
              type="button"
              className="snippet-studio__btn snippet-studio__btn--primary"
              onClick={startNewSnippet}
            >
              {t('New snippet')}
            </button>
            <button
              type="button"
              className="snippet-studio__btn"
              aria-label={t('Close')}
              onClick={() => onClose?.()}
            >
              {t('Close')}
            </button>
          </div>
        </header>

        {errorMessage && (
          <div className="snippet-studio__banner snippet-studio__banner--error" role="alert">
            {errorMessage}
          </div>
        )}
        <div
          className={`snippet-studio__banner snippet-studio__banner--status${statusMessage ? '' : ' snippet-studio__sr-only'}`}
          role="status"
          aria-live="polite"
        >
          {statusMessage}
        </div>

        <div className="snippet-studio__workspace">
          <aside className="snippet-studio__sidebar" aria-label={t('Saved snippets')}>
            <div className="snippet-studio__search">
              <label htmlFor={`${baseId}-search`} className="snippet-studio__sr-only">
                {t('Search snippets')}
              </label>
              <input
                id={`${baseId}-search`}
                type="search"
                className="snippet-studio__input"
                placeholder={t('Filter by /shortcut, title, or tag…')}
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
              />
            </div>

            {allTags.length > 0 && (
              <div className="snippet-studio__tag-filter" role="group" aria-label={t('Filter by tag')}>
                <button
                  type="button"
                  className={`snippet-studio__chip${activeTag === '' ? ' snippet-studio__chip--selected' : ''}`}
                  aria-pressed={activeTag === ''}
                  onClick={() => setActiveTag('')}
                >
                  {t('All')} ({snippets.length})
                </button>
                {allTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`snippet-studio__chip${activeTag === tag ? ' snippet-studio__chip--selected' : ''}`}
                    aria-pressed={activeTag === tag}
                    onClick={() => setActiveTag((prev) => (prev === tag ? '' : tag))}
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            )}

            {visibleSnippets.length === 0 ? (
              <p className="snippet-studio__empty">
                {snippets.length === 0
                  ? t('No snippets yet. Create your first slash macro.')
                  : t('No snippets match your filter.')}
              </p>
            ) : (
              <ul className="snippet-studio__list">
                {visibleSnippets.map((snippet) => {
                  const isSelected = panelMode === 'editor' && draft.id === snippet.id
                  const isDeleting = pendingDeleteId === snippet.id
                  return (
                    <li
                      key={snippet.id}
                      className={`snippet-studio__item${isSelected ? ' snippet-studio__item--selected' : ''}`}
                    >
                      <button
                        type="button"
                        className="snippet-studio__item-main"
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => selectSnippet(snippet)}
                      >
                        <div className="snippet-studio__item-top">
                          <code className="snippet-studio__shortcut" dir="ltr">/{snippet.shortcut}</code>
                          <span className="snippet-studio__usage">
                            {t('{{count}} uses', { count: snippet.usageCount ?? 0 })}
                          </span>
                        </div>
                        <strong className="snippet-studio__item-title" dir="auto">{snippet.title}</strong>
                        {snippet.tags?.length > 0 && (
                          <div className="snippet-studio__item-tags">
                            {snippet.tags.map((tag) => (
                              <span key={tag} className="snippet-studio__tag-badge">#{tag}</span>
                            ))}
                          </div>
                        )}
                      </button>

                      {isDeleting ? (
                        <div className="snippet-studio__confirm-row">
                          <span>{t('Delete /{{shortcut}}?', { shortcut: snippet.shortcut })}</span>
                          <div className="snippet-studio__item-actions">
                            <button
                              type="button"
                              className="snippet-studio__btn snippet-studio__btn--sm"
                              onClick={() => setPendingDeleteId(null)}
                            >
                              {t('Cancel')}
                            </button>
                            <button
                              type="button"
                              className="snippet-studio__btn snippet-studio__btn--sm snippet-studio__btn--danger"
                              onClick={() => handleConfirmDelete(snippet)}
                            >
                              {t('Confirm delete')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="snippet-studio__item-actions">
                          <button
                            type="button"
                            className="snippet-studio__btn snippet-studio__btn--sm"
                            aria-label={t('Duplicate /{{shortcut}}', { shortcut: snippet.shortcut })}
                            onClick={() => handleDuplicateSnippet(snippet)}
                          >
                            {t('Duplicate')}
                          </button>
                          <button
                            type="button"
                            className="snippet-studio__btn snippet-studio__btn--sm snippet-studio__btn--danger-outline"
                            aria-label={t('Delete /{{shortcut}}', { shortcut: snippet.shortcut })}
                            onClick={() => setPendingDeleteId(snippet.id)}
                          >
                            {t('Delete')}
                          </button>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </aside>

          <main className="snippet-studio__main">
            {panelMode === 'transfer' ? (
              <div className="snippet-studio__transfer">
                <section className="snippet-studio__card">
                  <h3>{t('Export local library')}</h3>
                  <p className="snippet-studio__hint">
                    {t('Download or copy your guvercin snippets as portable local JSON.')}
                  </p>
                  <label htmlFor={`${baseId}-export-json`} className="snippet-studio__label">
                    {t('Export JSON preview')}
                  </label>
                  <textarea
                    id={`${baseId}-export-json`}
                    className="snippet-studio__textarea snippet-studio__textarea--mono"
                    dir="ltr"
                    readOnly
                    rows={7}
                    value={exportPayload}
                  />
                  <div className="snippet-studio__row-actions">
                    <button
                      type="button"
                      className="snippet-studio__btn snippet-studio__btn--primary"
                      onClick={handleDownloadJson}
                    >
                      {t('Download JSON')}
                    </button>
                    <button
                      type="button"
                      className="snippet-studio__btn"
                      onClick={handleCopyJson}
                    >
                      {t('Copy JSON')}
                    </button>
                  </div>
                </section>

                <section className="snippet-studio__card">
                  <h3>{t('Import local JSON')}</h3>
                  <p className="snippet-studio__hint">
                    {t('Import a guvercin snippet library from a local file or pasted JSON.')}
                  </p>
                  <div className="snippet-studio__field">
                    <label htmlFor={`${baseId}-import-file`} className="snippet-studio__label">
                      {t('Choose JSON file')}
                    </label>
                    <input
                      id={`${baseId}-import-file`}
                      type="file"
                      accept=".json,application/json"
                      className="snippet-studio__file"
                      onChange={handleImportFile}
                    />
                  </div>
                  <div className="snippet-studio__field">
                    <label htmlFor={`${baseId}-import-text`} className="snippet-studio__label">
                      {t('Or paste snippets JSON')}
                    </label>
                    <textarea
                      id={`${baseId}-import-text`}
                      className="snippet-studio__textarea snippet-studio__textarea--mono"
                      dir="ltr"
                      spellCheck={false}
                      rows={6}
                      placeholder='{"app":"guvercin","version":1,"snippets":[]}'
                      value={importText}
                      onChange={(event) => setImportText(event.target.value)}
                    />
                  </div>
                  <fieldset className="snippet-studio__mode-group">
                    <legend className="snippet-studio__label">{t('Import mode')}</legend>
                    <label className="snippet-studio__radio">
                      <input
                        type="radio"
                        name={`${baseId}-import-mode`}
                        value="merge"
                        checked={importMode === 'merge'}
                        onChange={() => setImportMode('merge')}
                      />
                      <span>{t('Merge with existing')}</span>
                    </label>
                    <label className="snippet-studio__radio">
                      <input
                        type="radio"
                        name={`${baseId}-import-mode`}
                        value="replace"
                        checked={importMode === 'replace'}
                        onChange={() => setImportMode('replace')}
                      />
                      <span>{t('Replace library')}</span>
                    </label>
                  </fieldset>
                  <div className="snippet-studio__row-actions">
                    <button
                      type="button"
                      className="snippet-studio__btn"
                      onClick={() => setPanelMode('editor')}
                    >
                      {t('Back to editor')}
                    </button>
                    <button
                      type="button"
                      className="snippet-studio__btn snippet-studio__btn--primary"
                      disabled={!importText.trim()}
                      onClick={handleRunImport}
                    >
                      {t('Import snippets')}
                    </button>
                  </div>
                </section>
              </div>
            ) : (
              <form className="snippet-studio__editor" onSubmit={handleSaveSnippet} noValidate>
                <div className="snippet-studio__editor-grid">
                  <div className="snippet-studio__field">
                    <label htmlFor={`${baseId}-shortcut`} className="snippet-studio__label">
                      {t('Slash shortcut')}
                    </label>
                    <div className="snippet-studio__shortcut-input-wrap">
                      <span className="snippet-studio__slash-prefix" aria-hidden="true">/</span>
                      <input
                        id={`${baseId}-shortcut`}
                        ref={shortcutInputRef}
                        type="text"
                        dir="ltr"
                        spellCheck={false}
                        autoComplete="off"
                        className="snippet-studio__input snippet-studio__input--shortcut"
                        placeholder="followup"
                        value={draft.shortcut}
                        aria-invalid={Boolean(shortcutError)}
                        aria-describedby={shortcutError ? `${baseId}-shortcut-error` : `${baseId}-shortcut-hint`}
                        onChange={(event) => {
                          const raw = event.target.value.replace(/^\/+/, '')
                          setDraft((prev) => ({ ...prev, shortcut: raw }))
                        }}
                      />
                    </div>
                    {shortcutError ? (
                      <span id={`${baseId}-shortcut-error`} className="snippet-studio__field-error" role="alert">
                        {shortcutError}
                      </span>
                    ) : (
                      <span id={`${baseId}-shortcut-hint`} className="snippet-studio__hint">
                        {t('2–32 lowercase letters, numbers, dashes, or underscores.')}
                      </span>
                    )}
                  </div>

                  <div className="snippet-studio__field">
                    <label htmlFor={`${baseId}-title-input`} className="snippet-studio__label">
                      {t('Title')}
                    </label>
                    <input
                      id={`${baseId}-title-input`}
                      type="text"
                      dir="auto"
                      className="snippet-studio__input"
                      maxLength={MAX_TITLE_LENGTH}
                      placeholder={t('Gentle follow-up')}
                      value={draft.title}
                      onChange={(event) => setDraft((prev) => ({ ...prev, title: event.target.value }))}
                    />
                  </div>
                </div>

                <div className="snippet-studio__field">
                  <label htmlFor={`${baseId}-tags`} className="snippet-studio__label">
                    {t('Tags (comma-separated)')}
                  </label>
                  <input
                    id={`${baseId}-tags`}
                    type="text"
                    dir="auto"
                    className="snippet-studio__input"
                    placeholder={t('work, follow-up, outreach')}
                    value={draft.tagsInput}
                    onChange={(event) => setDraft((prev) => ({ ...prev, tagsInput: event.target.value }))}
                  />
                  {parsedDraftTags.length > 0 && (
                    <div className="snippet-studio__item-tags" aria-label={t('Parsed tags')}>
                      {parsedDraftTags.map((tag) => (
                        <span key={tag} className="snippet-studio__tag-badge">#{tag}</span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="snippet-studio__field">
                  <div className="snippet-studio__label-row">
                    <label htmlFor={`${baseId}-body`} className="snippet-studio__label">
                      {t('Snippet body')}
                    </label>
                    <span className="snippet-studio__hint">
                      {t('Click a chip to insert a variable')}
                    </span>
                  </div>
                  <div className="snippet-studio__var-chips" role="group" aria-label={t('Insert variable')}>
                    {SNIPPET_VARIABLES.map((variable) => (
                      <button
                        key={variable.key}
                        type="button"
                        className="snippet-studio__var-chip"
                        title={t(variable.label)}
                        onClick={() => insertVariableToken(variable.token)}
                      >
                        {variable.token}
                      </button>
                    ))}
                  </div>
                  <textarea
                    id={`${baseId}-body`}
                    ref={bodyInputRef}
                    className="snippet-studio__textarea"
                    dir="auto"
                    rows={6}
                    maxLength={MAX_BODY_LENGTH}
                    placeholder={t('Hi {{recipientFirstName}},\n\n{{cursor}}\n\nBest,\n{{senderName}}', { skipInterpolation: true })}
                    value={draft.body}
                    onChange={(event) => setDraft((prev) => ({ ...prev, body: event.target.value }))}
                  />
                </div>

                <section className="snippet-studio__preview-card" aria-labelledby={`${baseId}-preview-title`}>
                  <div className="snippet-studio__preview-header">
                    <h3 id={`${baseId}-preview-title`}>{t('Live expansion preview')}</h3>
                    <span className="snippet-studio__hint">
                      {t('Caret offset: {{offset}}', { offset: livePreview.cursorOffset })}
                    </span>
                  </div>

                  <div className="snippet-studio__context-grid">
                    <label className="snippet-studio__context-field">
                      <span>{t('Recipient first name')}</span>
                      <input
                        type="text"
                        className="snippet-studio__input snippet-studio__input--sm"
                        value={previewContext.recipientFirstName}
                        onChange={(event) => setPreviewContext((prev) => ({
                          ...prev,
                          recipientFirstName: event.target.value,
                        }))}
                      />
                    </label>
                    <label className="snippet-studio__context-field">
                      <span>{t('Recipient email')}</span>
                      <input
                        type="text"
                        dir="ltr"
                        className="snippet-studio__input snippet-studio__input--sm"
                        value={previewContext.recipientEmail}
                        onChange={(event) => setPreviewContext((prev) => ({
                          ...prev,
                          recipientEmail: event.target.value,
                        }))}
                      />
                    </label>
                    <label className="snippet-studio__context-field">
                      <span>{t('Sender name')}</span>
                      <input
                        type="text"
                        className="snippet-studio__input snippet-studio__input--sm"
                        value={previewContext.senderName}
                        onChange={(event) => setPreviewContext((prev) => ({
                          ...prev,
                          senderName: event.target.value,
                        }))}
                      />
                    </label>
                    <label className="snippet-studio__context-field">
                      <span>{t('Subject')}</span>
                      <input
                        type="text"
                        className="snippet-studio__input snippet-studio__input--sm"
                        value={previewContext.subject}
                        onChange={(event) => setPreviewContext((prev) => ({
                          ...prev,
                          subject: event.target.value,
                        }))}
                      />
                    </label>
                  </div>

                  <div
                    className="snippet-studio__preview-output"
                    data-testid="snippet-live-preview"
                    aria-live="polite"
                  >
                    {draft.body ? (
                      <>
                        {previewBeforeCaret}
                        <span
                          className="snippet-studio__caret"
                          aria-label={t('Caret position')}
                          title={t('Caret position')}
                        >
                          |
                        </span>
                        {previewAfterCaret}
                      </>
                    ) : (
                      <span className="snippet-studio__hint">
                        {t('Type a snippet body to preview expanded variables and caret placement.')}
                      </span>
                    )}
                  </div>
                </section>

                <div className="snippet-studio__editor-footer">
                  {onInsertSnippet && canSave && (
                    <button
                      type="button"
                      className="snippet-studio__btn"
                      onClick={() => onInsertSnippet({
                        shortcut: draft.shortcut,
                        title: draft.title.trim() || draft.shortcut,
                        body: draft.body,
                        expanded: livePreview,
                      })}
                    >
                      {t('Insert into compose')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="snippet-studio__btn"
                    onClick={() => {
                      const existing = draft.id ? snippets.find((item) => item.id === draft.id) : null
                      setDraft(existing ? draftFromSnippet(existing) : emptyDraft())
                      setErrorMessage('')
                    }}
                  >
                    {t('Reset')}
                  </button>
                  <button
                    type="submit"
                    className="snippet-studio__btn snippet-studio__btn--primary"
                    disabled={!canSave}
                  >
                    {draft.id ? t('Save changes') : t('Create snippet')}
                  </button>
                </div>
              </form>
            )}
          </main>
        </div>
      </section>
    </div>
  )
}
