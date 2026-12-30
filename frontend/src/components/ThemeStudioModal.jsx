import { useEffectEvent, useId, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import {
  buildTheme, editSwatch, evaluateContrast, exportThemeJson, importThemeJson,
  isHexColor, isThemeLabel, matchesBase, MAX_THEME_BYTES, SWATCH_TOKENS, themeName,
} from '../utils/themeStudio.js'
import './ThemeStudioModal.css'

// The parent owns persistence and closes the controlled dialog via onClose.
// onApply(theme) can return a promise. Reject it to keep the draft open.
export default function ThemeStudioModal({ open = true, initialBase, onApply, onClose }) {
  if (!open) return null
  const base = initialBase ?? document.documentElement.dataset.themeBase
  return <Studio base={base === 'dark' ? 'dark' : 'light'} onApply={onApply} onClose={onClose} />
}

function draftFor(theme) {
  return { theme, label: theme.label, hex: {} }
}

function history(state, action) {
  const { past, draft, future } = state
  if (action === 'undo') {
    return past.length ? { past: past.slice(0, -1), draft: past.at(-1), future: [draft, ...future] } : state
  }
  if (action === 'redo') {
    return future.length ? { past: [...past, draft], draft: future[0], future: future.slice(1) } : state
  }
  return { past: [...past.slice(-49), draft], draft: action, future: [] }
}

function InboxPreview({ theme }) {
  const { t } = useTranslation()
  return (
    <section className="theme-studio__preview" aria-label={t('Preview')} style={theme.vars}>
      <div className="theme-studio__bar">
        <strong>{t('Inbox')}</strong>
        <span className="theme-studio__compose">{t('Compose')}</span>
      </div>
      <div className="theme-studio__mail">
        <strong>{t('Design team')}</strong>
        <span>{t('Today')}</span>
      </div>
      <p>{t('The new icons are ready for review.')}</p>
    </section>
  )
}

function ContrastMeter({ checks, fieldId }) {
  const { t } = useTranslation()
  const rows = {
    text: [t('Primary text on background'), 'text'],
    muted: [t('Muted text on background'), 'muted'],
    button: [t('Button text on accent'), 'primary'],
    focus: [t('Focus ring on background'), 'primary'],
    surface: [t('Primary text on surface'), 'surface'],
  }
  return (
    <table aria-live="polite">
      <caption>{t('WCAG AA contrast')}</caption>
      <thead>
        <tr>
          <th scope="col">{t('Color pair')}</th>
          <th scope="col">{t('Ratio')}</th>
          <th scope="col">{t('Minimum')}</th>
          <th scope="col">{t('Status')}</th>
        </tr>
      </thead>
      <tbody>
        {checks.map(({ id, ratio, threshold, pass }) => {
          const [label, field] = rows[id]
          // A near miss must never read as a passing ratio.
          const rounded = ratio.toFixed(2)
          const display = !pass && Number(rounded) >= threshold ? `<${rounded}` : rounded
          return (
            <tr key={id}>
              <th scope="row">
                {pass ? label : (
                  <button type="button" onClick={() => document.getElementById(fieldId(field)).focus()}>
                    {label}
                  </button>
                )}
              </th>
              <td><bdi dir="ltr">{display}:1</bdi></td>
              <td><bdi dir="ltr">{threshold}:1</bdi></td>
              <td className={pass ? 'theme-studio__pass' : 'theme-studio__error'}>
                {pass ? t('Pass') : t('Fail')}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function Studio({ base, onApply, onClose }) {
  const { t } = useTranslation()
  const id = useId()
  const dialogRef = useRef(null)
  const fileRef = useRef(null)
  const [state, dispatch] = useReducer(history, base, initial => ({
    past: [], draft: draftFor(buildTheme({ base: initial, label: t('My theme') })), future: [],
  }))
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState('')
  const { draft } = state
  const { theme, label, hex } = draft
  const fields = {
    background: t('Background'), surface: t('Surface'), primary: t('Primary accent'),
    text: t('Primary text'), muted: t('Muted text'), border: t('Border'),
  }
  const fieldId = key => `${id}-${key}`
  const checks = evaluateContrast(theme)
  const passed = checks.filter(check => check.pass).length
  const invalidHex = Object.values(hex).some(value => !isHexColor(value))
  const invalidName = !isThemeLabel(label)
  const mismatch = !matchesBase(theme)
  const blocked = invalidHex || invalidName || mismatch || passed !== checks.length

  function close() {
    if (busy !== 'apply') onClose()
  }

  const escape = useEffectEvent(close)
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const previousFocus = document.activeElement
    dialog.showModal()
    const release = createFocusTrap(dialog, { onEscape: escape })
    return () => {
      release()
      dialog.close()
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [])

  function edit(next) {
    setError('')
    dispatch(next)
  }

  function reset(nextBase) {
    const next = buildTheme({ base: nextBase, label: theme.label })
    edit({ ...draftFor(next), label })
  }

  function changeColor(key, value) {
    // Retain the last valid paint while a hex value is being typed.
    edit({
      ...draft,
      hex: { ...hex, [key]: value },
      theme: isHexColor(value) ? editSwatch(theme, key, value) : theme,
    })
  }

  function keyDown(event) {
    if (event.key === 'Tab' || event.key === 'Escape') return
    event.stopPropagation()
    if (!busy && !event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey)
      && event.key.toLowerCase() === 'z' && !event.target.matches('input[type="text"]')) {
      event.preventDefault()
      edit(event.shiftKey ? 'redo' : 'undo')
    }
  }

  async function run(action, file) {
    if (busy || (action !== 'import' && blocked)) return
    setBusy(action)
    setError('')
    try {
      if (action === 'import') {
        if (file.size > MAX_THEME_BYTES) throw new Error('File too large')
        edit(draftFor(importThemeJson(await file.text())))
      } else if (action === 'export') {
        const blob = new Blob([exportThemeJson(theme)], { type: 'application/json' })
        const filename = `${theme.name}.guvercin-theme.json`
        if (isNativeDownloadAvailable()) await saveNativeDownload(blob, filename)
        else downloadBlob(blob, filename)
      } else {
        await onApply(theme)
        if (dialogRef.current) onClose()
      }
    } catch {
      setError(action === 'import' ? t('Theme file is invalid.')
        : action === 'export' ? t('Export failed') : t('Could not apply the theme.'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <dialog ref={dialogRef} className="theme-studio" aria-modal="true" aria-labelledby={fieldId('title')}
      onKeyDown={keyDown} onCancel={event => { event.preventDefault(); close() }}>
      <div className="theme-studio__bar">
        <h2 id={fieldId('title')}>{t('Theme studio')}</h2>
        <button type="button" disabled={!!busy} onClick={() => fileRef.current.click()}>
          {t('Import Theme')}
        </button>
        <input hidden type="file" accept=".json,application/json" ref={fileRef} onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) run('import', file)
        }} />
      </div>

      <fieldset className="theme-studio__body" disabled={!!busy}>
        <div className="theme-studio__editor">
          <label htmlFor={fieldId('name')}>{t('Theme name')}</label>
          <input type="text" dir="auto" id={fieldId('name')} value={label} autoComplete="off"
            aria-invalid={invalidName} aria-describedby={invalidName ? fieldId('name-error') : undefined}
            onChange={event => {
              const value = event.target.value
              const name = value.trim()
              edit({ ...draft, label: value, theme: isThemeLabel(value)
                ? { ...theme, label: name, name: themeName(name) } : theme })
            }} />
          {invalidName && <p role="alert" className="theme-studio__error" id={fieldId('name-error')}>
            {t('Enter a theme name with 1 to 80 visible characters.')}
          </p>}

          <fieldset className="theme-studio__base">
            <legend>{t('Base theme')}</legend>
            {['light', 'dark'].map(mode => (
              <label key={mode}>
                <input type="radio" name={fieldId('base')} value={mode} checked={mode === theme.base}
                  onChange={() => reset(mode)} />
                {mode === 'light' ? t('Light') : t('Dark')}
              </label>
            ))}
          </fieldset>

          {Object.entries(fields).map(([key, title]) => {
            const color = theme.vars[SWATCH_TOKENS[key]]
            const value = hex[key] ?? color
            const invalid = !isHexColor(value)
            return (
              <div key={key} className="theme-studio__swatch">
                <label htmlFor={fieldId(key)}>{title}</label>
                <input type="color" aria-label={title} value={color}
                  onChange={event => changeColor(key, event.target.value)} />
                <input type="text" id={fieldId(key)} dir="ltr" spellCheck={false}
                  aria-label={`${title} HEX`} aria-invalid={invalid || (key === 'background' && mismatch)}
                  aria-describedby={invalid || (key === 'background' && mismatch) ? fieldId('status') : undefined}
                  value={value} onChange={event => changeColor(key, event.target.value)} />
              </div>
            )
          })}
          <div className="theme-studio__tools">
            <button type="button" disabled={!state.past.length} onClick={() => edit('undo')}>{t('Undo')}</button>
            <button type="button" disabled={!state.future.length} onClick={() => edit('redo')}>{t('Redo')}</button>
            <button type="button" onClick={() => reset(theme.base)}>{t('Reset')}</button>
          </div>
        </div>

        <div className="theme-studio__results">
          <InboxPreview theme={theme} />
          <ContrastMeter checks={checks} fieldId={fieldId} />
          <p id={fieldId('status')} role="status"
            className={invalidHex || mismatch || passed !== checks.length ? 'theme-studio__error' : undefined}>
            {invalidHex ? t('Enter colors as #RRGGBB. The preview shows the last valid colors.')
              : mismatch ? t('Choose a background that matches the base theme.')
                : t('{{passed}} of {{total}} contrast checks passed.', { passed, total: checks.length })}
          </p>
        </div>
      </fieldset>

      {error && <p role="alert" className="theme-studio__error">{error}</p>}
      <footer>
        <button type="button" disabled={!!busy || blocked} onClick={() => run('export')}>{t('Export JSON')}</button>
        <button type="button" disabled={busy === 'apply'} onClick={close}>{t('Cancel')}</button>
        <button type="button" className="theme-studio__apply" disabled={!!busy || blocked}
          onClick={() => run('apply')}>{t('Apply')}</button>
      </footer>
    </dialog>
  )
}
