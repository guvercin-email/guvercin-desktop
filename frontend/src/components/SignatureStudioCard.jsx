import { useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import {
  buildSignatureExportPack,
  createEmptySignature,
  loadLocalSignatures,
  MAX_SIGNATURE_PACK_BYTES,
  parseDomainList,
  parseSignatureImportPack,
  renderSignatureTemplate,
  sanitizeSignatureHtml,
  saveLocalSignatures,
  SIGNATURE_VARIABLES,
} from '../utils/signatureStudio.js'
import './SignatureStudioCard.css'

const DEFAULT_PREVIEW_CONTEXT = Object.freeze({
  name: 'Alex Rivera',
  title: 'Staff Engineer',
  company: 'guvercin',
  email: 'alex@example.com',
  pgpFingerprint: '4F8A 91C2 E703 B6D1',
  pronouns: 'they/them',
})

function draftFromSignature(signature) {
  return {
    id: signature.id,
    name: signature.name || '',
    html: signature.html || '',
    text: signature.text || '',
    accountId: signature.accountId ?? null,
    domainsText: (signature.recipientDomains || []).join(', '),
    isAccountDefault: Boolean(signature.isAccountDefault),
    isGlobalDefault: Boolean(signature.isGlobalDefault),
    skipOnReply: Boolean(signature.skipOnReply),
    replySignatureId: signature.replySignatureId || '',
  }
}

export default function SignatureStudioCard({
  accountId = null,
  initialSignatures,
  signatures: controlledSignatures,
  onChange,
  previewContext,
}) {
  const { t } = useTranslation()
  const baseId = useId()
  const fieldId = (suffix) => `${baseId}-${suffix}`

  const isControlled = Array.isArray(controlledSignatures)
  const [localSignatures, setLocalSignatures] = useState(() => {
    if (Array.isArray(initialSignatures)) return initialSignatures
    return loadLocalSignatures()
  })
  const signatures = isControlled ? controlledSignatures : localSignatures

  const [selectedId, setSelectedId] = useState(() => signatures[0]?.id ?? null)
  const [draft, setDraft] = useState(null)
  const [isNewDraft, setIsNewDraft] = useState(false)
  const [previewMode, setPreviewMode] = useState('html')
  const [activeField, setActiveField] = useState('html')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const fileInputRef = useRef(null)
  const htmlTextareaRef = useRef(null)
  const textTextareaRef = useRef(null)

  const effectiveContext = useMemo(
    () => ({ ...DEFAULT_PREVIEW_CONTEXT, ...(previewContext || {}) }),
    [previewContext],
  )

  function commitSignatures(nextList) {
    if (!isControlled) {
      setLocalSignatures(nextList)
      saveLocalSignatures(nextList)
    }
    onChange?.(nextList)
  }

  function startCreate() {
    setError('')
    setStatus('')
    const empty = createEmptySignature({
      accountId,
      name: '',
    })
    setDraft(draftFromSignature(empty))
    setIsNewDraft(true)
    setActiveField('html')
  }

  function startEdit(signature) {
    setError('')
    setStatus('')
    setSelectedId(signature.id)
    setDraft(draftFromSignature(signature))
    setIsNewDraft(false)
    setActiveField('html')
  }

  function cancelEdit() {
    setDraft(null)
    setIsNewDraft(false)
    setError('')
  }

  function updateDraft(patch) {
    setError('')
    setDraft((current) => (current ? { ...current, ...patch } : current))
  }

  function insertVariable(token) {
    if (!draft) return
    const targetKey = activeField === 'text' ? 'text' : 'html'
    const ref = targetKey === 'text' ? textTextareaRef.current : htmlTextareaRef.current
    const currentValue = draft[targetKey] || ''

    if (ref && typeof ref.selectionStart === 'number') {
      const start = ref.selectionStart
      const end = ref.selectionEnd ?? start
      const nextValue = `${currentValue.slice(0, start)}${token}${currentValue.slice(end)}`
      updateDraft({ [targetKey]: nextValue })
      const nextCaret = start + token.length
      queueMicrotask(() => {
        if (ref.isConnected) {
          ref.focus()
          ref.setSelectionRange?.(nextCaret, nextCaret)
        }
      })
    } else {
      updateDraft({ [targetKey]: `${currentValue}${token}` })
    }
  }

  function handleSave(event) {
    event.preventDefault()
    if (!draft) return

    const trimmedName = draft.name.trim()
    if (!trimmedName) {
      setError(t('Enter a signature name before saving.'))
      return
    }

    const normalizedAccountId = draft.accountId ?? (accountId != null && accountId !== '' ? String(accountId) : null)
    const savedRecord = {
      id: draft.id,
      name: trimmedName,
      html: sanitizeSignatureHtml(draft.html),
      text: draft.text.replace(/\r\n?/g, '\n'),
      accountId: normalizedAccountId,
      recipientDomains: parseDomainList(draft.domainsText),
      isAccountDefault: Boolean(draft.isAccountDefault) && normalizedAccountId !== null,
      isGlobalDefault: Boolean(draft.isGlobalDefault),
      skipOnReply: Boolean(draft.skipOnReply),
      replySignatureId: draft.skipOnReply || !draft.replySignatureId || draft.replySignatureId === draft.id
        ? null
        : draft.replySignatureId,
    }

    // Keep global default and per-account default exclusive.
    const nextList = signatures.map((item) => {
      if (item.id === savedRecord.id) return savedRecord
      let updated = item
      if (savedRecord.isGlobalDefault && updated.isGlobalDefault) {
        updated = { ...updated, isGlobalDefault: false }
      }
      if (
        savedRecord.isAccountDefault
        && savedRecord.accountId !== null
        && updated.accountId === savedRecord.accountId
        && updated.isAccountDefault
      ) {
        updated = { ...updated, isAccountDefault: false }
      }
      return updated
    })

    if (!signatures.some((item) => item.id === savedRecord.id)) {
      nextList.push(savedRecord)
    }

    commitSignatures(nextList)
    setSelectedId(savedRecord.id)
    setDraft(null)
    setIsNewDraft(false)
    setError('')
    setStatus(t('Signature “{{name}}” saved locally.', { name: savedRecord.name }))
  }

  function handleDelete(signature) {
    setError('')
    const nextList = signatures
      .filter((item) => item.id !== signature.id)
      .map((item) => (
        item.replySignatureId === signature.id
          ? { ...item, replySignatureId: null }
          : item
      ))

    commitSignatures(nextList)
    if (draft?.id === signature.id) {
      setDraft(null)
      setIsNewDraft(false)
    }
    if (selectedId === signature.id) {
      setSelectedId(nextList[0]?.id ?? null)
    }
    setStatus(t('Signature “{{name}}” deleted.', { name: signature.name }))
  }

  async function handleExport() {
    if (busy || signatures.length === 0) return
    setBusy(true)
    setError('')
    setStatus('')
    try {
      const json = buildSignatureExportPack(signatures)
      const blob = new Blob([json], { type: 'application/json' })
      const filename = 'guvercin-signatures.json'
      if (isNativeDownloadAvailable()) {
        await saveNativeDownload(blob, filename)
      } else {
        downloadBlob(blob, filename)
      }
      setStatus(t('Exported {{count}} local signature(s) to JSON.', { count: signatures.length }))
    } catch {
      setError(t('Could not export signatures.'))
    } finally {
      setBusy(false)
    }
  }

  async function handleImportFile(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || busy) return

    setBusy(true)
    setError('')
    setStatus('')
    try {
      if (file.size > MAX_SIGNATURE_PACK_BYTES) {
        throw new Error('File too large')
      }
      const rawText = await file.text()
      const pack = parseSignatureImportPack(rawText)
      commitSignatures(pack.signatures)
      setDraft(null)
      setIsNewDraft(false)
      setSelectedId(pack.signatures[0]?.id ?? null)
      setStatus(t('Imported {{count}} sanitized signature(s) locally.', { count: pack.signatures.length }))
    } catch {
      setError(t('Signature JSON file is invalid or unsupported.'))
    } finally {
      setBusy(false)
    }
  }

  const previewSource = useMemo(() => {
    if (draft) {
      return { html: draft.html, text: draft.text }
    }
    return signatures.find((item) => item.id === selectedId) || signatures[0] || null
  }, [draft, signatures, selectedId])

  const renderedPreview = useMemo(
    () => (previewSource ? renderSignatureTemplate(previewSource, effectiveContext) : { html: '', text: '' }),
    [previewSource, effectiveContext],
  )

  const replyOptions = useMemo(
    () => signatures.filter((item) => item.id !== draft?.id),
    [signatures, draft?.id],
  )

  const hasAccountScope = Boolean(
    draft?.accountId ?? (accountId != null && accountId !== '' ? String(accountId) : null),
  )

  const variableLabels = {
    name: t('Name'),
    title: t('Title'),
    company: t('Company'),
    email: t('Email'),
    pgpFingerprint: t('PGP fingerprint'),
    pronouns: t('Pronouns'),
  }

  return (
    <section className="sig-studio" aria-labelledby={fieldId('title')}>
      <header className="sig-studio__header">
        <div className="sig-studio__intro">
          <h2 id={fieldId('title')}>{t('Signature studio')}</h2>
          <p className="sig-studio__subtitle">
            {t('100% local multi-identity signatures for guvercin. Scripts and remote images are stripped automatically.')}
          </p>
        </div>
        <div className="sig-studio__toolbar">
          <button type="button" className="sig-studio__btn sig-studio__btn--primary" onClick={startCreate} disabled={busy}>
            {t('New signature')}
          </button>
          <button
            type="button"
            className="sig-studio__btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
          >
            {t('Import JSON')}
          </button>
          <button
            type="button"
            className="sig-studio__btn"
            onClick={handleExport}
            disabled={busy || signatures.length === 0}
          >
            {t('Export JSON')}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            aria-label={t('Import signature JSON file')}
            hidden
            onChange={handleImportFile}
          />
        </div>
      </header>

      {status && (
        <p className="sig-studio__feedback sig-studio__feedback--status" role="status" aria-live="polite">
          {status}
        </p>
      )}
      {error && (
        <p className="sig-studio__feedback sig-studio__feedback--error" role="alert">
          {error}
        </p>
      )}

      <div className="sig-studio__grid">
        <div className="sig-studio__column">
          <div className="sig-studio__panel">
            <h3 className="sig-studio__panel-title">{t('Saved signatures')}</h3>
            {signatures.length === 0 ? (
              <p className="sig-studio__empty">
                {t('No signatures yet. Create a local signature or import a guvercin JSON pack.')}
              </p>
            ) : (
              <ul className="sig-studio__list" aria-label={t('Saved signatures')}>
                {signatures.map((sig) => {
                  const isActive = !draft && (selectedId === sig.id || (!selectedId && signatures[0]?.id === sig.id))
                  const replyTarget = sig.replySignatureId
                    ? signatures.find((item) => item.id === sig.replySignatureId)
                    : null
                  return (
                    <li
                      key={sig.id}
                      className={`sig-studio__item${isActive ? ' sig-studio__item--selected' : ''}`}
                    >
                      <button
                        type="button"
                        className="sig-studio__item-select"
                        aria-pressed={isActive}
                        onClick={() => {
                          setSelectedId(sig.id)
                          if (draft) cancelEdit()
                        }}
                      >
                        <strong className="sig-studio__item-name">{sig.name}</strong>
                        <span className="sig-studio__badges">
                          {sig.isAccountDefault && (
                            <span className="sig-studio__badge sig-studio__badge--accent">
                              {t('Account default')}
                            </span>
                          )}
                          {sig.isGlobalDefault && (
                            <span className="sig-studio__badge sig-studio__badge--accent">
                              {t('Global default')}
                            </span>
                          )}
                          {sig.recipientDomains?.length > 0 && (
                            <span className="sig-studio__badge">
                              {t('Domains: {{domains}}', { domains: sig.recipientDomains.join(', ') })}
                            </span>
                          )}
                          {sig.skipOnReply && (
                            <span className="sig-studio__badge">{t('Skip on reply')}</span>
                          )}
                          {!sig.skipOnReply && replyTarget && (
                            <span className="sig-studio__badge">
                              {t('Reply: {{name}}', { name: replyTarget.name })}
                            </span>
                          )}
                        </span>
                      </button>
                      <div className="sig-studio__item-actions">
                        <button
                          type="button"
                          className="sig-studio__btn sig-studio__btn--sm"
                          aria-label={t('Edit {{name}}', { name: sig.name })}
                          onClick={() => startEdit(sig)}
                          disabled={busy}
                        >
                          {t('Edit')}
                        </button>
                        <button
                          type="button"
                          className="sig-studio__btn sig-studio__btn--sm sig-studio__btn--danger"
                          aria-label={t('Delete {{name}}', { name: sig.name })}
                          onClick={() => handleDelete(sig)}
                          disabled={busy}
                        >
                          {t('Delete')}
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {draft && (
            <form
              className="sig-studio__panel sig-studio__form"
              onSubmit={handleSave}
              aria-label={isNewDraft ? t('Create signature') : t('Edit signature')}
            >
              <h3 className="sig-studio__panel-title">
                {isNewDraft ? t('Create signature') : t('Edit signature')}
              </h3>

              <div className="sig-studio__field">
                <label htmlFor={fieldId('name')}>{t('Signature name')}</label>
                <input
                  id={fieldId('name')}
                  type="text"
                  maxLength={100}
                  required
                  value={draft.name}
                  placeholder={t('Work, Personal, Security…')}
                  onChange={(event) => updateDraft({ name: event.target.value })}
                />
              </div>

              <div className="sig-studio__field">
                <span className="sig-studio__label" id={fieldId('vars-label')}>
                  {t('Insert variable')}
                </span>
                <div className="sig-studio__chips" role="group" aria-labelledby={fieldId('vars-label')}>
                  {SIGNATURE_VARIABLES.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className="sig-studio__chip"
                      title={variableLabels[item.key]}
                      onClick={() => insertVariable(item.token)}
                    >
                      {item.token}
                    </button>
                  ))}
                </div>
              </div>

              <div className="sig-studio__field">
                <label htmlFor={fieldId('html')}>{t('HTML template')}</label>
                <textarea
                  ref={htmlTextareaRef}
                  id={fieldId('html')}
                  rows={5}
                  spellCheck={false}
                  value={draft.html}
                  aria-describedby={fieldId('html-hint')}
                  onFocus={() => setActiveField('html')}
                  onChange={(event) => updateDraft({ html: event.target.value })}
                />
                <small id={fieldId('html-hint')} className="sig-studio__hint">
                  {t('Allowed tags: p, br, strong, em, a (https/mailto), span, small, ul, li.')}
                </small>
              </div>

              <div className="sig-studio__field">
                <label htmlFor={fieldId('text')}>{t('Plain text template (optional)')}</label>
                <textarea
                  ref={textTextareaRef}
                  id={fieldId('text')}
                  rows={4}
                  value={draft.text}
                  aria-describedby={fieldId('text-hint')}
                  onFocus={() => setActiveField('text')}
                  onChange={(event) => updateDraft({ text: event.target.value })}
                />
                <small id={fieldId('text-hint')} className="sig-studio__hint">
                  {t('Leave blank to auto-generate clean RFC 3676 plain text with the “-- ” delimiter.')}
                </small>
              </div>

              <fieldset className="sig-studio__rules">
                <legend>{t('Auto-selection & reply rules')}</legend>

                <div className="sig-studio__field">
                  <label htmlFor={fieldId('domains')}>{t('Recipient domains (comma-separated)')}</label>
                  <input
                    id={fieldId('domains')}
                    type="text"
                    dir="ltr"
                    value={draft.domainsText}
                    placeholder="example.com, *.partner.example"
                    onChange={(event) => updateDraft({ domainsText: event.target.value })}
                  />
                </div>

                <div className="sig-studio__checks">
                  {hasAccountScope && (
                    <label className="sig-studio__check">
                      <input
                        type="checkbox"
                        checked={draft.isAccountDefault}
                        onChange={(event) => updateDraft({ isAccountDefault: event.target.checked })}
                      />
                      <span>{t('Account default')}</span>
                    </label>
                  )}

                  <label className="sig-studio__check">
                    <input
                      type="checkbox"
                      checked={draft.isGlobalDefault}
                      onChange={(event) => updateDraft({ isGlobalDefault: event.target.checked })}
                    />
                    <span>{t('Global default')}</span>
                  </label>

                  <label className="sig-studio__check">
                    <input
                      type="checkbox"
                      checked={draft.skipOnReply}
                      onChange={(event) => updateDraft({ skipOnReply: event.target.checked })}
                    />
                    <span>{t('Skip signature on replies')}</span>
                  </label>
                </div>

                <div className="sig-studio__field">
                  <label htmlFor={fieldId('reply-sig')}>{t('Reply signature')}</label>
                  <select
                    id={fieldId('reply-sig')}
                    disabled={draft.skipOnReply}
                    value={draft.replySignatureId}
                    onChange={(event) => updateDraft({ replySignatureId: event.target.value })}
                  >
                    <option value="">{t('Use same signature on replies')}</option>
                    {replyOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.name}
                      </option>
                    ))}
                  </select>
                </div>
              </fieldset>

              <div className="sig-studio__form-actions">
                <button type="submit" className="sig-studio__btn sig-studio__btn--primary">
                  {t('Save signature')}
                </button>
                <button type="button" className="sig-studio__btn" onClick={cancelEdit}>
                  {t('Cancel')}
                </button>
              </div>
            </form>
          )}
        </div>

        <div className="sig-studio__panel sig-studio__preview-panel">
          <div className="sig-studio__preview-head">
            <h3 className="sig-studio__panel-title">{t('Live preview')}</h3>
            <div className="sig-studio__tabs" role="tablist" aria-label={t('Preview format')}>
              <button
                type="button"
                role="tab"
                id={fieldId('tab-html')}
                aria-selected={previewMode === 'html'}
                aria-controls={fieldId('panel-preview')}
                className={`sig-studio__tab${previewMode === 'html' ? ' sig-studio__tab--active' : ''}`}
                onClick={() => setPreviewMode('html')}
              >
                {t('HTML')}
              </button>
              <button
                type="button"
                role="tab"
                id={fieldId('tab-plain')}
                aria-selected={previewMode === 'plain'}
                aria-controls={fieldId('panel-preview')}
                className={`sig-studio__tab${previewMode === 'plain' ? ' sig-studio__tab--active' : ''}`}
                onClick={() => setPreviewMode('plain')}
              >
                {t('Plain text')}
              </button>
            </div>
          </div>

          <div
            id={fieldId('panel-preview')}
            role="tabpanel"
            aria-labelledby={previewMode === 'html' ? fieldId('tab-html') : fieldId('tab-plain')}
            className="sig-studio__preview-surface"
          >
            {!previewSource ? (
              <p className="sig-studio__empty">{t('Select or create a signature to preview it here.')}</p>
            ) : previewMode === 'html' ? (
              <div
                className="sig-studio__preview-html"
                onClick={(event) => {
                  if (event.target.closest('a')) event.preventDefault()
                }}
                dangerouslySetInnerHTML={{ __html: renderedPreview.html }}
              />
            ) : (
              <pre className="sig-studio__preview-plain">
                {renderedPreview.text || t('(Empty signature)')}
              </pre>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
