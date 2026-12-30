import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadBlob, isNativeDownloadAvailable, saveNativeDownload } from '../utils/api.js'
import { createFocusTrap } from '../utils/focusTrap.js'
import { MAX_PACK_BYTES, STARTER_PACKS, exportRulePack, validateRulePack } from '../utils/rulePacks.js'
import './RulePacksModal.css'

// Custom themes may override individual colors. Use the base theme's inverse
// button pair for unreadable or unmeasurable pairs, including translucent ones.
function observeContrast(dialog) {
  function update() {
    const tokens = getComputedStyle(document.documentElement)
    function luminance(token) {
      const hex = tokens.getPropertyValue(token).trim()
      if (!/^#[\da-f]{6}$/i.test(hex)) return NaN
      const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
        const c = parseInt(pair, 16) / 255
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return r * 0.2126 + g * 0.7152 + b * 0.0722
    }
    function contrast(a, b) {
      const first = luminance(a)
      const second = luminance(b)
      return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
    }
    dialog.toggleAttribute('data-safe-colors', !(contrast('--c-text-1', '--c-surface-1') >= 4.5
      && contrast('--c-primary', '--c-primary-contrast') >= 4.5
      && contrast('--c-focus-ring', '--c-surface-1') >= 3))
  }
  update()
  const observer = new MutationObserver(update)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme'] })
  return () => observer.disconnect()
}

/**
 * Supply the active account's rules and snippets. onImport receives one fully
 * validated batch for atomic persistence by the host, never individual writes.
 */
export default function RulePacksModal({ open = true, accountId, rules = [], snippets = [], onImport, onClose }) {
  return open && <PackDialog key={accountId} rules={rules} snippets={snippets} onImport={onImport} onClose={onClose} />
}

function PackDialog({ rules, snippets, onImport, onClose }) {
  const { t } = useTranslation()
  const id = useId()
  const dialogRef = useRef(null)
  const [tab, setTab] = useState(0)
  const [busy, setBusy] = useState(false)
  const tabs = [t('Starter Packs'), t('Import JSON'), t('Export Pack')]
  const title = t('Rule & Snippet Packs')
  const close = useEffectEvent(() => onClose())
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    const opener = document.activeElement
    dialog.showModal()
    const release = createFocusTrap(dialog, { onEscape: close })
    const disconnect = observeContrast(dialog)
    return () => {
      disconnect()
      release()
      dialog.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  function navigate(event) {
    const step = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1
    const next = { ArrowLeft: tab - step, ArrowRight: tab + step, Home: 0, End: tabs.length - 1 }[event.key]
    if (next === undefined || busy || event.isComposing) return
    event.preventDefault()
    const index = (next + tabs.length) % tabs.length
    setTab(index)
    event.currentTarget.children[index].focus()
  }

  return (
    <dialog className="rule-packs" ref={dialogRef} aria-modal="true" aria-labelledby={id}
      onCancel={event => { event.preventDefault(); onClose() }}
      onKeyDown={event => {
        if (event.key !== 'Tab' && event.key !== 'Escape') event.stopPropagation()
      }}>
      <header>
        <h2 id={id}>{title}</h2>
        <button type="button" onClick={onClose}>{t('Close')}</button>
      </header>
      <div role="tablist" aria-label={title} onKeyDown={navigate}>
        {tabs.map((label, index) => (
          <button type="button" key={index} id={id + '-tab-' + index} role="tab" tabIndex={index === tab ? 0 : -1}
            aria-controls={id + '-panel-' + index} aria-selected={index === tab} disabled={busy}
            onClick={() => setTab(index)}>{label}</button>
        ))}
      </div>
      {tabs.map((_, index) => (
        <section key={index} id={id + '-panel-' + index} role="tabpanel" hidden={index !== tab}
          aria-labelledby={id + '-tab-' + index}>
          {index === tab && (index === 2
            ? <ExportPanel rules={rules} snippets={snippets} />
            : <ImportPanel starters={index === 0} rules={rules} snippets={snippets}
                onImport={onImport} busy={busy} setBusy={setBusy} />)}
        </section>
      ))}
    </dialog>
  )
}

function Preview({ pack }) {
  const { t } = useTranslation()
  const labels = {
    star: t('Star'), mark_read: t('Mark as read'), add_label: t('Add label'), move_to_folder: t('Move to folder'),
  }
  return (
    <div className="rule-packs__preview">
      {pack.rules.length > 0 && <h3>{t('Rules')} ({pack.rules.length})</h3>}
      {pack.rules.map(rule => (
        <article key={rule.name}>
          <h4 dir="auto">{rule.name}</h4>
          <code dir="ltr">{rule.expression}</code>
          <ul>
            {rule.actions.map((action, index) => (
              <li key={index}>{labels[action.type]} <bdi>{action.label ?? action.folder}</bdi></li>
            ))}
            {rule.stop_processing && <li>{t('Stop here')}</li>}
          </ul>
        </article>
      ))}
      {pack.snippets.length > 0 && <h3>{t('Snippets')} ({pack.snippets.length})</h3>}
      {pack.snippets.map(snippet => (
        <article key={snippet.name}>
          <h4 dir="auto">{snippet.name}</h4>
          {snippet.shortcut && <code dir="ltr">{snippet.shortcut}</code>}
          {snippet.subject && <p><strong>{t('Subject')}</strong> <bdi>{snippet.subject}</bdi></p>}
          <p dir="auto" className="rule-packs__body">{snippet.plain}</p>
        </article>
      ))}
    </div>
  )
}

function ImportPanel({ starters, rules, snippets, onImport, busy, setBusy }) {
  const { t } = useTranslation()
  const [starter, setStarter] = useState(STARTER_PACKS[0])
  const [raw, setRaw] = useState('')
  const [review, setReview] = useState(() => starters ? validateRulePack(starter.json) : null)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const pendingFile = useRef(null)
  const starterNames = {
    developer: t('Developer'), freelancer: t('Freelancer'), 'calm-newsletters': t('Calm Newsletters'),
  }
  const paused = t('All imported rules start paused so you can review them first.')
  const conflict = review && (review.rules.some(item => rules.some(rule => rule.name === item.name))
    || review.snippets.some(item => snippets.some(snippet =>
      (snippet.kind !== 'signature' && snippet.name === item.name)
      || (item.shortcut && snippet.shortcut === item.shortcut))))
  const tooLarge = t('Packs must be 256 KiB or smaller.')

  function reset() {
    pendingFile.current = null
    setDone(false)
    setReview(null)
    setError('')
  }

  function preview(json) {
    reset()
    try {
      setReview(validateRulePack(json))
    } catch (failure) {
      setError(failure instanceof RangeError ? tooLarge : t('Invalid or unsupported pack. Check the JSON and try again.'))
    }
  }

  async function readFile(event) {
    const file = event.target.files[0]
    if (!file) return
    event.target.value = ''
    reset()
    setRaw('')
    if (file.size > MAX_PACK_BYTES) {
      setError(tooLarge)
      return
    }
    pendingFile.current = file
    try {
      const bytes = await file.arrayBuffer()
      if (pendingFile.current !== file) return
      const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      setRaw(json)
      preview(json)
    } catch {
      if (pendingFile.current === file) setError(t('Could not read this JSON file.'))
    }
  }

  async function install() {
    if (!review || busy || done || conflict || !onImport) return
    setBusy(true)
    setError('')
    try {
      // A failed host write may mutate its input. Rebuild a fresh paused
      // batch from the reviewed source for every attempt, including retries.
      await onImport(validateRulePack(starters ? starter.json : raw))
      setDone(true)
    } catch {
      setError(t('Import failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {starters ? (
        <div className="rule-packs__choices">
          {STARTER_PACKS.map(item => (
            <button type="button" key={item.id} aria-pressed={starter === item} disabled={busy}
              onClick={() => { setStarter(item); preview(item.json) }}>{starterNames[item.id]}</button>
          ))}
        </div>
      ) : (
        <>
          <label>{t('Choose a JSON file')}
            <input type="file" accept=".json,application/json" disabled={busy} onChange={readFile} />
          </label>
          <label>{t('Or paste pack JSON')}
            <textarea dir="ltr" spellCheck={false} autoComplete="off" rows={5} value={raw} disabled={busy}
              onChange={event => { reset(); setRaw(event.target.value) }} />
          </label>
          <button type="button" disabled={busy || !raw.trim()} onClick={() => preview(raw)}>{t('Preview')}</button>
        </>
      )}
      <p className="rule-packs__notice">{paused}</p>
      {review && <Preview pack={review} />}
      {review && /\{\{(manager|me|target)\}\}/.test(JSON.stringify(review.rules)) &&
        <p>{t('Replace address and folder placeholders in the rules before enabling them.')}</p>}
      {error && <p role="alert">{error}</p>}
      {conflict && !done && <p role="alert">{t('A name or shortcut is already in use. Rename it before importing.')}</p>}
      <div role="status">{busy ? t('Importing…') : done && t('Pack imported.')}</div>
      {review && !done && (
        <button className="rule-packs__primary" type="button" disabled={busy || conflict || !onImport}
          onClick={install}>{t('Import')}</button>
      )}
    </>
  )
}

function ExportPanel({ rules, snippets }) {
  const { t } = useTranslation()
  const [selected, setSelected] = useState(new Set())
  const [approved, setApproved] = useState('')
  const [failed, setFailed] = useState(false)
  const templates = snippets.filter(item => item.kind === 'template' || item.kind === undefined)
  const chosen = items => items.filter(item => selected.has(item))
  let json = ''
  if (selected.size) {
    try {
      json = exportRulePack({ rules: chosen(rules), snippets: chosen(templates) })
    } catch {
      // Never fall back to exporting the original records.
    }
  }

  function options(label, items) {
    return items.length > 0 && (
      <fieldset>
        <legend>{label}</legend>
        {items.map((item, index) => (
          <label className="rule-packs__check" key={index}>
            <input type="checkbox" checked={selected.has(item)} onChange={event => {
              const next = new Set(selected)
              if (event.target.checked) next.add(item)
              else next.delete(item)
              setSelected(next)
              setApproved('')
              setFailed(false)
            }} />
            <bdi>{item.name}</bdi>
          </label>
        ))}
      </fieldset>
    )
  }

  async function save() {
    if (!json || approved !== json) return
    setFailed(false)
    try {
      const blob = new Blob([json], { type: 'application/json' })
      const filename = 'rules.guvercin-pack.json'
      if (isNativeDownloadAvailable()) await saveNativeDownload(blob, filename)
      else downloadBlob(blob, filename)
    } catch {
      setFailed(true)
    }
  }

  return (
    <>
      <p>{t('Select rules and plain-text snippets to share. Signatures and HTML are excluded.')}</p>
      {options(t('Rules'), rules)}
      {options(t('Snippets'), templates)}
      {!rules.length && !templates.length && <p>{t('No rules or snippets to export.')}</p>}
      {selected.size > 0 && !json &&
        <p role="alert">{t('Cannot export this selection. Check for private data, unsupported actions or oversized items.')}</p>}
      {json && (
        <>
          <label>{t('Preview')}
            <textarea dir="ltr" readOnly rows={10} spellCheck={false} value={json} />
          </label>
          <p className="rule-packs__notice">{t('Check names, domains and free text for personal details before sharing.')}</p>
          <label className="rule-packs__check">
            <input type="checkbox" checked={approved === json} onChange={event => setApproved(event.target.checked ? json : '')} />
            {t('I reviewed the JSON for private information.')}
          </label>
          {failed && <p role="alert">{t('Download failed')}</p>}
          <button type="button" className="rule-packs__primary" disabled={approved !== json}
            onClick={save}>{t('Download')}</button>
        </>
      )}
    </>
  )
}
