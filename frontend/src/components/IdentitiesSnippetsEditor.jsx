import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { confirmDialog } from '../utils/dialog.js'
import {
  createIdentity, createSnippet, deleteIdentity, deleteSnippet,
  listIdentities, listSnippets, updateIdentity, updateSnippet,
} from '../utils/identitiesApi.js'
import './IdentitiesSnippetsEditor.css'

const newIdentity = { address: '', display_name: '', reply_to: '', signature_id: null, is_default: false }
const newSnippet = { kind: 'template', name: '', subject: '', plain: '', html: '', shortcut: '' }

async function loadRecords(accountId) {
  const [identities, snippets] = await Promise.all([listIdentities(accountId), listSnippets(accountId)])
  return { identities, snippets }
}

export default function IdentitiesSnippetsEditor({ accountId }) {
  const { t } = useTranslation()
  return accountId ? <AccountEditor key={accountId} accountId={accountId} /> : (
    <section className="sp-section">
      <h2 className="sp-section__title">{t('Identities & Snippets')}</h2>
      <p>{t('Select an account to manage its identities and snippets.')}</p>
    </section>
  )
}

function AccountEditor({ accountId }) {
  const { t } = useTranslation()
  const headingId = useId()
  const mounted = useRef(false)
  const working = useRef(false)
  const [records, setRecords] = useState(null)
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    mounted.current = true
    let active = true
    loadRecords(accountId).then((data) => {
      if (active) setRecords(data)
    }).catch((failure) => {
      if (active) setError(failure.message || t('Could not load identities and snippets.'))
    })
    return () => {
      active = false
      mounted.current = false
    }
  }, [accountId, reload, t])

  async function change(work, success) {
    if (working.current) return
    working.current = true
    setBusy(true)
    setStatus('')
    setError('')
    let saved = false
    try {
      if (await work() === false || !mounted.current) return
      saved = true
      setDraft(null)
      setStatus(success)
      setRecords(null)
      const updated = await loadRecords(accountId)
      if (mounted.current) setRecords(updated)
    } catch (failure) {
      if (mounted.current) {
        setError(saved ? t('Changes were saved, but the list could not be refreshed.')
          : failure.message || t('Could not save the change.'))
      }
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const edit = (type, record) => {
    setError('')
    setStatus('')
    setDraft({ type, record })
  }

  const updateDraft = (patch) => setDraft((current) => ({
    ...current, record: { ...current.record, ...patch },
  }))

  const saveIdentity = (event) => {
    event.preventDefault()
    const { id, address, display_name, reply_to, signature_id, is_default } = draft.record
    const body = {
      address: address.trim(), display_name: display_name.trim(), reply_to: reply_to?.trim() || null,
      signature_id, is_default,
    }
    void change(() => id ? updateIdentity(accountId, id, body) : createIdentity(accountId, body),
      t('Sender identity saved.'))
  }

  const saveSnippet = (event) => {
    event.preventDefault()
    const { id, kind, name, subject, plain, html, shortcut } = draft.record
    const body = { kind, name: name.trim(), subject, plain, html, shortcut: shortcut?.trim() || null }
    void change(() => id ? updateSnippet(accountId, id, body) : createSnippet(accountId, body),
      t('Snippet saved.'))
  }

  const remove = (type, record) => {
    const identity = type === 'identity'
    const message = identity
      ? t('Delete the sender identity “{{address}}”?', { address: record.address })
      : t('Delete the snippet “{{name}}”?', { name: record.name })
    void change(async () => {
      if (!await confirmDialog(message) || !mounted.current) return false
      return identity ? deleteIdentity(accountId, record.id) : deleteSnippet(accountId, record.id)
    }, identity ? t('Sender identity deleted.') : t('Snippet deleted.'))
  }

  const identities = records?.identities || []
  const signatures = records?.snippets.filter((snippet) => snippet.kind === 'signature') || []
  const locked = busy || Boolean(draft)
  const buttons = (type, record) => (
    <div className="ise-actions">
      <button type="button" disabled={locked} onClick={() => edit(type, record)}>{t('Edit')}</button>
      <button type="button" className="ise-delete" disabled={locked}
        onClick={() => remove(type, record)}>{t('Delete')}</button>
    </div>
  )
  const formButtons = (canSave) => (
    <div className="ise-actions">
      <button className="sp-save-btn" type="submit" disabled={!canSave}>{t('Save')}</button>
      <button type="button" onClick={() => { setDraft(null); setError('') }}>{t('Cancel')}</button>
    </div>
  )
  const identity = draft?.type === 'identity' ? draft.record : null
  const snippet = draft?.type === 'snippet' ? draft.record : null

  return (
    <section className="sp-section identities-snippets-editor" aria-labelledby={headingId}>
      <h2 className="sp-section__title" id={headingId}>{t('Identities & Snippets')}</h2>
      {status && <p className="sp-form-message sp-form-message--success" role="status">{status}</p>}
      {error && <p className="sp-form-message sp-form-message--error" role="alert">{error}</p>}
      {!records && !error && <p role="status">{t('Loading…')}</p>}
      {!records && error && <button type="button" disabled={busy} onClick={() => {
        setError('')
        setReload((value) => value + 1)
      }}>{t('Try again')}</button>}

      {records && (
        <>
          <section className="ise-group">
            <div className="ise-heading">
              <h3>{t('Sender identities')}</h3>
              <button type="button" disabled={locked}
                onClick={() => edit('identity', { ...newIdentity, is_default: !identities.length })}>
                {t('Add sender identity')}
              </button>
            </div>
            {identities.length === 0 && <p>{t('No sender identities yet.')}</p>}
            <ul className="ise-list">
              {identities.map((record) => {
                const signature = signatures.find(({ id }) => id === record.signature_id)
                return (
                  <li key={record.id}>
                    <div className="ise-summary">
                      <strong>{record.display_name ? `${record.display_name} <${record.address}>` : record.address}</strong>
                      {record.is_default && <small>{t('Default sender')}</small>}
                      {record.reply_to && <small>{t('Reply-to: {{address}}', { address: record.reply_to })}</small>}
                      {signature && <small>{t('Signature: {{name}}', { name: signature.name })}</small>}
                    </div>
                    {buttons('identity', record)}
                  </li>
                )
              })}
            </ul>
            {identity && (
              <form onSubmit={saveIdentity} aria-label={identity.id ? t('Edit sender identity') : t('Add sender identity')}>
                <fieldset className="ise-form" disabled={busy}>
                  <label>
                    {t('Sender email address')}
                    <input type="email" name="address" required autoFocus value={identity.address}
                      onChange={(event) => updateDraft({ address: event.target.value })} />
                  </label>
                  <label>
                    {t('Display name')}
                    <input name="display_name" value={identity.display_name} maxLength={998}
                      onChange={(event) => updateDraft({ display_name: event.target.value })} />
                  </label>
                  <label>
                    {t('Reply-to address')}
                    <input type="email" name="reply_to" value={identity.reply_to ?? ''}
                      onChange={(event) => updateDraft({ reply_to: event.target.value })} />
                  </label>
                  <label>
                    {t('Signature')}
                    <select name="signature_id" value={identity.signature_id ?? ''}
                      onChange={(event) => updateDraft({ signature_id: Number(event.target.value) || null })}>
                      <option value="">{t('No signature')}</option>
                      {signatures.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </select>
                  </label>
                  <label className="ise-check">
                    <input type="checkbox" name="is_default" checked={identity.is_default}
                      disabled={identities.length === 0 || identities.some(({ id, is_default }) => id === identity.id && is_default)}
                      onChange={(event) => updateDraft({ is_default: event.target.checked })} />
                    {t('Default sender')}
                  </label>
                  {formButtons(Boolean(identity.address.trim()))}
                </fieldset>
              </form>
            )}
          </section>
          <section className="ise-group">
            <div className="ise-heading">
              <h3>{t('Templates and signatures')}</h3>
              <div className="ise-actions">
                <button type="button" disabled={locked} onClick={() => edit('snippet', newSnippet)}>{t('Add template')}</button>
                <button type="button" disabled={locked}
                  onClick={() => edit('snippet', { ...newSnippet, kind: 'signature' })}>{t('Add signature')}</button>
              </div>
            </div>
            {records.snippets.length === 0 && <p>{t('No templates or signatures yet.')}</p>}
            <ul className="ise-list">
              {records.snippets.map((record) => (
                <li key={record.id}>
                  <div className="ise-summary">
                    <strong>{record.name}</strong>
                    <small>
                      {record.kind === 'template' ? t('Template') : t('Signature')}
                      {record.shortcut && ` · ${t('Shortcut: {{shortcut}}', { shortcut: record.shortcut })}`}
                    </small>
                  </div>
                  {buttons('snippet', record)}
                </li>
              ))}
            </ul>
            {snippet && (
              <form onSubmit={saveSnippet} aria-label={snippet.kind === 'template' ? t('Template') : t('Signature')}>
                <fieldset className="ise-form" disabled={busy}>
                  <label>
                    {snippet.kind === 'template' ? t('Template name') : t('Signature name')}
                    <input required autoFocus name="name" maxLength={100} value={snippet.name}
                      onChange={(event) => updateDraft({ name: event.target.value })} />
                  </label>
                  {snippet.kind === 'template' && (
                    <label>
                      {t('Subject')}
                      <input name="subject" maxLength={998} value={snippet.subject}
                        onChange={(event) => updateDraft({ subject: event.target.value })} />
                    </label>
                  )}
                  <label>
                    {t('Plain text')}
                    <textarea name="plain" rows={4} value={snippet.plain}
                      onChange={(event) => updateDraft({ plain: event.target.value })} />
                  </label>
                  <label>
                    {t('HTML source')}
                    <textarea name="html" rows={4} spellCheck={false} value={snippet.html}
                      onChange={(event) => updateDraft({ html: event.target.value })} />
                  </label>
                  <label>
                    {t('Shortcut (no spaces)')}
                    <input name="shortcut" maxLength={100} pattern={'\\S*'} value={snippet.shortcut ?? ''}
                      onChange={(event) => updateDraft({ shortcut: event.target.value })} />
                  </label>
                  {formButtons(Boolean(snippet.name.trim()))}
                </fieldset>
              </form>
            )}
          </section>
        </>
      )}
    </section>
  )
}
