import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { confirmDialog } from '../utils/dialog.js'
import './RulesEditor.css'

const ACTIONS = [
  { type: 'move_to_folder', label: 'Move to folder', field: 'folder' },
  { type: 'add_label', label: 'Add label', field: 'label' },
  { type: 'mark_read', label: 'Mark as read' },
  { type: 'star', label: 'Star' },
  { type: 'delete', label: 'Delete' },
]
const actionInfo = (type) => ACTIONS.find((action) => action.type === type)

const emptyDraft = () => ({ name: '', expression: '', actions: [{ type: 'mark_read' }], stop_processing: false })

// The fields the backend accepts when a rule is created or replaced.
const ruleBody = ({ name, enabled = true, position, expression, actions, stop_processing }) =>
  ({ name, enabled, position, expression, actions, stop_processing })

async function request(path, method = 'GET', body) {
  const response = await apiFetch(path, {
    method,
    cache: 'no-store',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new Error(data?.message || `HTTP ${response.status}`)
  return data
}

// Keyed by account so that nothing loaded for one is ever shown for another.
export default function RulesEditor({ accountId }) {
  return accountId ? <AccountRules key={accountId} accountId={accountId} /> : null
}

function AccountRules({ accountId }) {
  const { t } = useTranslation()
  const base = `/api/rules/${accountId}`
  const [rules, setRules] = useState(null)
  const [draft, setDraft] = useState(emptyDraft)
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    request(base)
      .then((data) => { if (!cancelled) setRules(data) })
      .catch((failure) => { if (!cancelled) setError(failure.message) })
    return () => { cancelled = true }
  }, [base])

  // One change at a time. The list is re-read afterwards, also on failure,
  // because a reorder can be applied only partly.
  async function change(work) {
    setBusy(true)
    setError('')
    setPreview(null)
    try {
      await work()
    } catch (failure) {
      setError(failure.message)
    }
    try {
      setRules(await request(base))
    } catch (failure) {
      setError(failure.message)
    }
    setBusy(false)
  }

  const create = (event) => {
    event.preventDefault()
    void change(async () => {
      await request(base, 'POST', ruleBody(draft))
      setDraft(emptyDraft())
    })
  }

  const toggle = (rule) => change(() =>
    request(`${base}/${rule.id}`, 'PUT', ruleBody({ ...rule, enabled: !rule.enabled })))

  const move = (index, step) => change(async () => {
    const next = [...rules]
    const [moved] = next.splice(index, 1)
    next.splice(index + step, 0, moved)
    // Renumber, since stored positions may repeat or have gaps.
    for (const [position, rule] of next.entries()) {
      if (rule.position !== position) {
        await request(`${base}/${rule.id}`, 'PUT', ruleBody({ ...rule, position }))
      }
    }
  })

  const remove = async (rule) => {
    if (!await confirmDialog(t('Delete the rule “{{name}}”?', { name: rule.name }))) return
    await change(() => request(`${base}/${rule.id}`, 'DELETE'))
  }

  const runPreview = async (rule, title) => {
    setBusy(true)
    setError('')
    setPreview(null)
    try {
      const result = await request(`${base}/preview`, 'POST', { rule: ruleBody(rule) })
      setPreview({ ...result, title })
    } catch (failure) {
      setError(failure.message)
    }
    setBusy(false)
  }

  // An edited form no longer matches what was previewed.
  const editDraft = (patch) => {
    setDraft((current) => ({ ...current, ...patch }))
    setPreview(null)
  }
  const editAction = (index, action) =>
    editDraft({ actions: draft.actions.map((old, at) => (at === index ? action : old)) })

  const describe = (action) => {
    const info = actionInfo(action.type)
    if (!info) return action.type
    return info.field ? `${t(info.label)}: ${action[info.field]}` : t(info.label)
  }

  const complete = draft.name.trim() && draft.expression.trim()
    && draft.actions.every((action) => {
      const { field } = actionInfo(action.type)
      return !field || action[field]?.trim()
    })

  return (
    <section className="rules-editor">
      <h3>{t('Inbox rules')}</h3>
      <p className="rules-hint">{t('Rules can be saved and previewed here. They are not applied to mail automatically yet.')}</p>
      {error && <p className="rules-error" role="alert">{error}</p>}

      {!rules && !error && <p role="status">{t('Loading…')}</p>}
      {rules && !rules.length && <p>{t('No rules yet.')}</p>}
      <ol className="rules-list">
        {(rules || []).map((rule, index) => (
          <li key={rule.id} className={rule.enabled ? '' : 'rules-off'}>
            <input type="checkbox" checked={rule.enabled} disabled={busy} onChange={() => void toggle(rule)}
              aria-label={t('Enable {{name}}', { name: rule.name })} />
            <div className="rules-summary">
              <strong>{rule.name}</strong>
              <code>{rule.expression}</code>
              <small>{rule.actions.map(describe).join(', ')}{rule.stop_processing ? ` · ${t('Stop here')}` : ''}</small>
            </div>
            <button type="button" disabled={busy || index === 0} onClick={() => void move(index, -1)}
              aria-label={t('Move {{name}} up', { name: rule.name })}>↑</button>
            <button type="button" disabled={busy || index === rules.length - 1} onClick={() => void move(index, 1)}
              aria-label={t('Move {{name}} down', { name: rule.name })}>↓</button>
            <button type="button" disabled={busy} data-do="preview" onClick={() => void runPreview(rule, rule.name)}>{t('Preview')}</button>
            <button type="button" disabled={busy} data-do="delete" className="rules-danger" onClick={() => void remove(rule)}>{t('Delete')}</button>
          </li>
        ))}
      </ol>

      <form className="rules-form" onSubmit={create}>
        <h4>{t('New rule')}</h4>
        <label>{t('Name')}
          <input name="name" value={draft.name} maxLength={100} onChange={(event) => editDraft({ name: event.target.value })} />
        </label>
        <label>{t('Condition')}
          <input name="expression" value={draft.expression} placeholder="from:news@example.com subject:offer"
            onChange={(event) => editDraft({ expression: event.target.value })} />
        </label>
        {draft.actions.map((action, index) => {
          const { field } = actionInfo(action.type)
          return (
            <div className="rules-action" key={index}>
              <select value={action.type} aria-label={t('Action')}
                onChange={(event) => editAction(index, { type: event.target.value })}>
                {ACTIONS.map(({ type, label }) => <option key={type} value={type}>{t(label)}</option>)}
              </select>
              {field && <input value={action[field] || ''} aria-label={t(field === 'folder' ? 'Folder name' : 'Label name')}
                placeholder={t(field === 'folder' ? 'Folder name' : 'Label name')}
                onChange={(event) => editAction(index, { type: action.type, [field]: event.target.value })} />}
              {draft.actions.length > 1 && <button type="button"
                onClick={() => editDraft({ actions: draft.actions.filter((_, at) => at !== index) })}>{t('Remove')}</button>}
            </div>
          )
        })}
        <button type="button" disabled={draft.actions.length >= 16}
          onClick={() => editDraft({ actions: [...draft.actions, { type: 'mark_read' }] })}>{t('Add action')}</button>
        <label className="rules-check">
          <input type="checkbox" checked={draft.stop_processing}
            onChange={(event) => editDraft({ stop_processing: event.target.checked })} />
          {t('Do not run later rules on matching messages')}
        </label>
        <div className="rules-buttons">
          <button type="button" data-do="preview-draft" disabled={busy || !complete}
            onClick={() => void runPreview(draft, draft.name)}>{t('Preview')}</button>
          <button type="submit" disabled={busy || !complete}>{t('Create rule')}</button>
        </div>
      </form>

      {preview && (
        <div className="rules-preview" role="status">
          <strong>{preview.title}: {t('{{matched}} of {{scanned}} inbox messages match.', { matched: preview.matches.length, scanned: preview.scanned })}</strong>
          <ul>
            {preview.matches.map((match) => (
              <li key={match.uid}>{match.subject || t('(no subject)')} <small>{match.sender_address}</small></li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
