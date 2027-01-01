import { useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { dryRunRule, RULE_ACTIONS, RULE_FIELDS, TEXT_OPERATORS, validateRule } from '../utils/ruleBuilderV2.js'
import './RuleBuilderModal.css'

function newCondition(field = 'from') {
  if (field === 'has_attachment') return { field, operator: 'equals', value: true }
  if (field === 'larger_than_mb') return { field, value: '' }
  return { field, operator: 'contains', value: '' }
}

function ConditionRow({ condition, number, onChange, onRemove, onlyRow }) {
  const { t } = useTranslation()
  const { field, operator, value } = condition
  const attachment = field === 'has_attachment'
  const size = field === 'larger_than_mb'

  return (
    <div className="rule-builder__row" role="group" aria-label={t('Condition {{number}}', { number })}>
      <select aria-label={t('Field')} value={field}
        onChange={(event) => onChange(newCondition(event.target.value))}>
        {Object.entries(RULE_FIELDS).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
      </select>
      {!attachment && !size && (
        <select aria-label={t('Operator')} value={operator}
          onChange={(event) => onChange({ ...condition, operator: event.target.value })}>
          {Object.entries(TEXT_OPERATORS).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
        </select>
      )}
      {attachment ? (
        <select className="rule-builder__value" aria-label={t('Has attachment')} value={String(value)}
          onChange={(event) => onChange({ ...condition, value: event.target.value === 'true' })}>
          <option value="true">{t('Yes')}</option>
          <option value="false">{t('No')}</option>
        </select>
      ) : (
        <input className="rule-builder__value" type={size ? 'number' : 'text'}
          aria-label={size ? t('Size in MB') : t('Value')} dir="auto" required value={value}
          placeholder={size ? t('More than 0') : t('Value')}
          min={size ? 0 : undefined} step={size ? 'any' : undefined}
          onChange={(event) => onChange({ ...condition, value: event.target.value })} />
      )}
      <button type="button" disabled={onlyRow} aria-label={t('Remove condition {{number}}', { number })}
        onClick={onRemove}>{t('Remove')}</button>
    </div>
  )
}

function Preview({ logic, conditions, cachedMails }) {
  const { t } = useTranslation()
  const { matchCount, sampleMatches } = useMemo(
    () => dryRunRule({ logic, conditions }, cachedMails),
    [logic, conditions, cachedMails],
  )
  return (
    <div className="rule-builder__preview">
      <p role="status" aria-atomic="true">
        {t('Dry-run preview: would match {{count}} cached messages', { count: matchCount })}
      </p>
      {sampleMatches.length > 0 && (
        <ul aria-label={t('Sample matches')}>
          {sampleMatches.map(({ subject, sender }, index) => (
            <li key={index}>
              <bdi>{subject || t('(no subject)')}</bdi>
              {sender && <bdi>{sender}</bdi>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// The parent owns persistence and closes the dialog on save or cancellation.
export default function RuleBuilderModal({ open = true, ...props }) {
  return open ? <RuleDialog {...props} /> : null
}

function RuleDialog({ cachedMails, onSave, onClose, onCancel = onClose }) {
  const { t } = useTranslation()
  const id = useId()
  const dialogRef = useRef(null)
  const nextRow = useRef(1)
  const focusRow = useRef(null)
  const [name, setName] = useState('')
  const [logic, setLogic] = useState('AND')
  const [rows, setRows] = useState(() => [{ key: 0, condition: newCondition() }])
  const [actions, setActions] = useState([])

  const cancelOnEscape = useEffectEvent(() => onCancel())
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    const release = createFocusTrap(dialog, { onEscape: cancelOnEscape })
    return () => {
      release()
      dialog.close()
    }
  }, [])

  useLayoutEffect(() => {
    if (focusRow.current === null) return
    const fields = dialogRef.current.querySelectorAll('.rule-builder__row > select:first-child')
    fields[focusRow.current]?.focus()
    focusRow.current = null
  }, [rows])

  function addRow() {
    focusRow.current = rows.length
    setRows([...rows, { key: nextRow.current++, condition: newCondition() }])
  }

  function removeRow(index) {
    focusRow.current = Math.min(index, rows.length - 2)
    setRows(rows.filter((_, i) => i !== index))
  }

  function toggleAction(type, field, checked) {
    if (checked) {
      setActions([...actions, field ? { type, [field]: '' } : { type }])
    } else {
      setActions(actions.filter((action) => action.type !== type))
    }
  }

  const conditions = useMemo(() => rows.map(({ condition }) => condition), [rows])
  const { valid, errors } = validateRule({ name, logic, conditions, actions })

  function save(event) {
    event.preventDefault()
    if (!valid) return
    onSave({
      name: name.trim(),
      logic,
      conditions: conditions.map((condition) => {
        const { field, value } = condition
        if (field === 'larger_than_mb') return { field, value: Number(value) }
        if (field === 'has_attachment') return { ...condition }
        return { ...condition, value: value.trim() }
      }),
      actions: actions.map(({ type, folder, label }) => {
        if (type === 'move_to_folder') return { type, folder: folder.trim() }
        if (type === 'add_label') return { type, label: label.trim() }
        return { type }
      }),
    })
  }

  return (
    <dialog className="rule-builder" ref={dialogRef} aria-modal="true" aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault()
        onCancel()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
      }}>
      <form onSubmit={save}>
        <div className="rule-builder__body">
          <h2 id={id}>{t('New mail rule')}</h2>
          <label className="rule-builder__name">{t('Rule name')}
            <input required dir="auto" value={name} onChange={(event) => setName(event.target.value)} />
          </label>

          <fieldset>
            <legend>{t('Conditions')}</legend>
            <div className="rule-builder__logic">
              {['AND', 'OR'].map((mode) => (
                <label key={mode}>
                  <input type="radio" name="logic" value={mode} checked={logic === mode}
                    onChange={() => setLogic(mode)} />
                  {mode === 'AND' ? t('AND (match all)') : t('OR (match any)')}
                </label>
              ))}
            </div>
            {rows.map(({ key, condition }, index) => (
              <ConditionRow key={key} number={index + 1} condition={condition} onlyRow={rows.length === 1}
                onChange={(updated) => setRows(rows.map((row) => row.key === key ? { key, condition: updated } : row))}
                onRemove={() => removeRow(index)} />
            ))}
            <button type="button" onClick={addRow}>{t('Add condition')}</button>
          </fieldset>

          <fieldset>
            <legend>{t('Actions')}</legend>
            <div className="rule-builder__actions">
              {RULE_ACTIONS.map(({ type, label, field }) => {
                const action = actions.find((item) => item.type === type)
                return (
                  <div key={type}>
                    <label>
                      <input type="checkbox" checked={Boolean(action)} value={type}
                        onChange={(event) => toggleAction(type, field, event.target.checked)} />
                      {t(label)}
                    </label>
                    {field && action && (
                      <input aria-label={field === 'folder' ? t('Folder name') : t('Label name')}
                        placeholder={field === 'folder' ? t('Folder name') : t('Label name')}
                        dir="auto" required value={action[field]}
                        onChange={(event) => setActions(actions.map((item) => item === action
                          ? { type, [field]: event.target.value } : item))} />
                    )}
                  </div>
                )
              })}
            </div>
          </fieldset>

          <Preview logic={logic} conditions={conditions} cachedMails={cachedMails} />
        </div>
        <footer>
          <span id={`${id}-hint`} aria-live="polite">{!valid && t(errors[0])}</span>
          <button type="button" onClick={() => onCancel()}>{t('Cancel')}</button>
          <button type="submit" aria-describedby={`${id}-hint`} disabled={!valid}>{t('Save')}</button>
        </footer>
      </form>
    </dialog>
  )
}
