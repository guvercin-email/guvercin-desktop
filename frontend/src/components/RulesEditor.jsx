import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiFetch } from '../utils/api.js'
import { confirmDialog } from '../utils/dialog.js'
import { fetchMessagePage, MAX_PAGE_SIZE } from '../utils/listApi.js'
import { formatServerTimestamp } from '../utils/serverTime.js'
import { folderKind } from '../utils/threadApi.js'
import RuleBuilderModal from './RuleBuilderModal.jsx'
import './RulesEditor.css'

const ACTIONS = [
  { type: 'move_to_folder', label: 'Move to folder', field: 'folder' },
  { type: 'add_label', label: 'Add label', field: 'label' },
  { type: 'mark_read', label: 'Mark as read' },
  { type: 'star', label: 'Star' },
  { type: 'delete', label: 'Delete' },
]
const ACTIVITY_LIMIT = 20
const actionInfo = (type) => ACTIONS.find((action) => action.type === type)

// The activity log stores what a rule did as "move_to_folder:Archive,
// mark_read". Turns that back into actions, so it can be shown translated.
// Folder and label names may contain ", ", so only a known action starts a
// new entry. Unknown text is kept as it is.
const SUMMARY_SPLIT = new RegExp(`, (?=(?:${ACTIONS.map(({ type }) => type).join('|')})(?::|,|$))`)
export function parseActionSummary(summary) {
  return String(summary || '').split(SUMMARY_SPLIT).filter(Boolean).map((part) => {
    const separator = part.indexOf(':')
    const type = separator < 0 ? part : part.slice(0, separator)
    const info = actionInfo(type)
    if (!info || Boolean(info.field) !== separator >= 0) return { raw: part }
    return info.field ? { type, [info.field]: part.slice(separator + 1) } : { type }
  })
}

const BUILDER_TEXT_FIELDS = ['from', 'to', 'subject']
const quoted = (value) => `"${value.replace(/["\\]/g, '\\$&')}"`

// Turns a rule from the visual builder into one the rule engine can store. The
// engine only tests whether a field contains some text, so a condition it
// cannot express is refused: a looser one would act on the wrong messages.
// Returns either `rule` or the `error` to show.
export function ruleFromBuilder({ name, logic, conditions, actions }, archiveFolder) {
  const terms = []
  for (const { field, operator, value } of conditions) {
    if (field === 'has_attachment') {
      terms.push(value ? 'has:attachment' : 'NOT has:attachment')
    } else if (BUILDER_TEXT_FIELDS.includes(field) && ['contains', 'not_contains'].includes(operator)) {
      terms.push(`${operator === 'contains' ? '' : 'NOT '}${field}:${quoted(value)}`)
    } else {
      return { error: 'Inbox rules can only check whether From, To or Subject contains a text, and whether there is an attachment. Change the other conditions to save this rule.' }
    }
  }

  const stored = actions.filter(({ type }) => type !== 'archive' && type !== 'skip_inbox')
  const moves = stored.some(({ type }) => type === 'move_to_folder')
  const archives = actions.some(({ type }) => type === 'archive')
  if (moves && archives) return { error: 'A rule can move a message to one place only. Choose either “Archive” or “Move to folder”.' }
  // Skipping the inbox without another destination means archiving.
  if (!moves && stored.length < actions.length) {
    if (!archiveFolder) return { error: 'This account has no archive folder. Use “Move to folder” instead.' }
    stored.push({ type: 'move_to_folder', folder: archiveFolder })
  }
  return { rule: { name, expression: terms.join(` ${logic} `), actions: stored, stop_processing: false } }
}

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
// A new `revision` reads the rules again and keeps an unfinished draft.
export default function RulesEditor({ accountId, revision = 0 }) {
  return accountId ? <AccountRules key={accountId} accountId={accountId} revision={revision} /> : null
}

function AccountRules({ accountId, revision }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage || i18n.language
  const base = `/api/rules/${accountId}`
  const offlineBase = `/api/offline/${accountId}/rules`
  const [rules, setRules] = useState(null)
  const [draft, setDraft] = useState(emptyDraft)
  const [editingRule, setEditingRule] = useState(null)
  const ruleNameRef = useRef(null)
  const [preview, setPreview] = useState(null)
  const [applied, setApplied] = useState('')
  const [activity, setActivity] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [builder, setBuilder] = useState(null)

  useEffect(() => {
    let cancelled = false
    request(base)
      .then((data) => { if (!cancelled) setRules(data) })
      .catch((failure) => { if (!cancelled) setError(failure.message) })
    // The log is secondary: without it the rules stay usable.
    request(`${offlineBase}/activity?limit=${ACTIVITY_LIMIT}`)
      .then((data) => { if (!cancelled) setActivity(data) })
      .catch(() => { if (!cancelled) setActivity([]) })
    return () => { cancelled = true }
  }, [base, offlineBase, revision])

  const reloadActivity = async () => {
    try {
      setActivity(await request(`${offlineBase}/activity?limit=${ACTIVITY_LIMIT}`))
    } catch {
      // Keep what is shown.
    }
  }

  // One change at a time. The list is re-read afterwards, also on failure,
  // because a reorder can be applied only partly. Resolves to why the change
  // itself failed, or to ''.
  async function change(work) {
    setBusy(true)
    setError('')
    setPreview(null)
    setApplied('')
    let failed = ''
    try {
      await work()
    } catch (failure) {
      failed = failure.message
      setError(failed)
    }
    try {
      setRules(await request(base))
    } catch (failure) {
      setError(failure.message)
    }
    setBusy(false)
    return failed
  }

  const resetDraft = () => {
    setEditingRule(null)
    setDraft(emptyDraft())
    setPreview(null)
  }

  const startEdit = (rule) => {
    setEditingRule(rule)
    setDraft(ruleBody(rule))
    setPreview(null)
    setApplied('')
    setError('')
    ruleNameRef.current?.focus()
  }

  const saveRule = (rule, id, onSaved) => change(async () => {
    if (id) {
      await request(`${base}/${id}`, 'PUT', ruleBody(rule))
    } else {
      await request(base, 'POST', ruleBody(rule))
    }
    onSaved()
  })

  const save = (event) => {
    event.preventDefault()
    if (busy || !complete) return
    void saveRule(draft, editingRule?.id, resetDraft)
  }

  // The builder previews against the newest inbox headers and needs to know
  // where this account archives, so it opens once both are loaded. Its button
  // stays focusable meanwhile, for the dialog to return the focus to.
  const openBuilder = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const [{ rows }, { mailboxes = [], roles }] = await Promise.all([
        fetchMessagePage(accountId, { mailbox: 'INBOX', limit: MAX_PAGE_SIZE, includeTotal: false }),
        request(`/api/offline/${accountId}/local-mailboxes`),
      ])
      setBuilder({ mails: rows, archive: mailboxes.find((mailbox) => folderKind(mailbox, roles) === 'archive') })
    } catch (failure) {
      setError(failure.message)
    }
    setBusy(false)
  }

  // A rule that cannot be saved keeps the builder open, so that it can be
  // corrected there. The unfinished form below is never touched.
  const saveBuilt = async (built) => {
    if (busy) return
    const { rule, error: unsupported } = ruleFromBuilder(built, builder.archive)
    const problem = unsupported ? t(unsupported) : await saveRule(rule, null, () => setBuilder(null))
    if (problem && !await confirmDialog(`${problem}\n\n${t('Keep editing this rule?')}`)) setBuilder(null)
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

  // A dry run first, so that the confirmation names the exact number of
  // messages; only then is the rule applied for real.
  const applyToExisting = async (rule) => {
    setBusy(true)
    setError('')
    setPreview(null)
    setApplied('')
    try {
      const body = { rule_id: rule.id, mailbox: 'INBOX' }
      const dry = await request(`${offlineBase}/apply`, 'POST', { ...body, dry_run: true })
      if (!dry.matched) {
        setApplied(t('No downloaded inbox messages match “{{name}}”.', { name: rule.name }))
      } else {
        const samples = dry.samples.map((sample) => `• ${sample.subject || t('(no subject)')}`).join('\n')
        const question = t('Apply “{{name}}” to {{count}} existing inbox messages?', { name: rule.name, count: dry.matched })
        if (await confirmDialog(samples ? `${question}\n\n${samples}` : question)) {
          const result = await request(`${offlineBase}/apply`, 'POST', { ...body, dry_run: false })
          setApplied(t('“{{name}}” changed {{applied}} of {{matched}} matching messages.',
            { name: rule.name, applied: result.applied, matched: result.matched }))
          await reloadActivity()
        }
      }
    } catch (failure) {
      setError(failure.message)
    }
    setBusy(false)
  }

  const runPreview = async (rule, title) => {
    setBusy(true)
    setError('')
    setPreview(null)
    setApplied('')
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
    if (action.raw !== undefined) return action.raw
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
    <>
    <section className="rules-editor">
      <h3>{t('Inbox rules')}</h3>
      <p className="rules-hint">{t('Rules run automatically on new inbox mail as it is downloaded. Use “Apply to existing” for mail that is already here.')}</p>
      {error && <p className="rules-error" role="alert">{error}</p>}

      {!rules && !error && <p role="status">{t('Loading…')}</p>}
      {rules && !rules.length && <p>{t('No rules yet.')}</p>}
      <ol className="rules-list">
        {(rules || []).map((rule, index) => (
          <li key={rule.id} className={rule.enabled ? '' : 'rules-off'}>
            <input type="checkbox" checked={rule.enabled} disabled={busy || Boolean(editingRule)} onChange={() => void toggle(rule)}
              aria-label={t('Enable {{name}}', { name: rule.name })} />
            <div className="rules-summary">
              <strong dir="auto">{rule.name}</strong>
              <code dir="ltr">{rule.expression}</code>
              <small>{rule.actions.map(describe).join(', ')}{rule.stop_processing ? ` · ${t('Stop here')}` : ''}</small>
            </div>
            <div className="rules-row-actions">
              <button type="button" disabled={busy || Boolean(editingRule) || index === 0} onClick={() => void move(index, -1)}
                aria-label={t('Move {{name}} up', { name: rule.name })}>↑</button>
              <button type="button" disabled={busy || Boolean(editingRule) || index === rules.length - 1} onClick={() => void move(index, 1)}
                aria-label={t('Move {{name}} down', { name: rule.name })}>↓</button>
              <button type="button" disabled={busy} data-do="preview" onClick={() => void runPreview(rule, rule.name)}>{t('Preview')}</button>
              <button type="button" disabled={busy} data-do="apply" onClick={() => void applyToExisting(rule)}>{t('Apply to existing')}</button>
              <button type="button" disabled={busy || Boolean(editingRule)} onClick={() => startEdit(rule)}>{t('Edit')}</button>
              <button type="button" disabled={busy || Boolean(editingRule)} data-do="delete" className="rules-danger" onClick={() => void remove(rule)}>{t('Delete')}</button>
            </div>
          </li>
        ))}
      </ol>

      <div className="rules-buttons">
        <button type="button" data-do="builder" aria-haspopup="dialog"
          disabled={Boolean(editingRule)} aria-disabled={busy} onClick={() => void openBuilder()}>{t('Visual rule builder')}</button>
      </div>

      <form className="rules-form" onSubmit={save}>
        <h4>{editingRule ? t('Edit') : t('New rule')}</h4>
        <label>{t('Name')}
          <input ref={ruleNameRef} name="name" value={draft.name} maxLength={100} onChange={(event) => editDraft({ name: event.target.value })} />
        </label>
        <label>{t('Condition')}
          <input name="expression" dir="ltr" value={draft.expression} placeholder="from:news@example.com subject:offer"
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
          {editingRule && <button type="button" disabled={busy} onClick={resetDraft}>{t('Cancel')}</button>}
          <button type="submit" disabled={busy || !complete}>{editingRule ? t('Save') : t('Create rule')}</button>
        </div>
      </form>

      {applied && <p className="rules-applied" role="status">{applied}</p>}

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

      <div className="rules-activity">
        <h4>{t('Recent rule activity')}</h4>
        {!activity && <p role="status">{t('Loading…')}</p>}
        {activity && !activity.length && <p className="rules-hint">{t('No rule has run yet.')}</p>}
        {activity && activity.length > 0 && (
          <ul>
            {activity.map((entry) => (
              <li key={entry.id}>
                <span className="rules-activity-what">
                  <strong>{entry.rule_name}</strong> · {entry.subject || t('(no subject)')}
                </span>
                <small>
                  {parseActionSummary(entry.action_summary).map(describe).join(', ')}
                  {' · '}{entry.source === 'manual' ? t('Applied by hand') : t('Automatic')}
                  {' · '}<time dateTime={entry.applied_at}>{formatServerTimestamp(entry.applied_at, locale)}</time>
                </small>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
    <RuleBuilderModal open={Boolean(builder)} cachedMails={builder?.mails}
      onSave={(built) => void saveBuilt(built)} onClose={() => setBuilder(null)} />
    </>
  )
}
