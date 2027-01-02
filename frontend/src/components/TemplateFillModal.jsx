import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createFocusTrap } from '../utils/focusTrap.js'
import { renderTemplate, resolveTemplateVariables, STARTER_TEMPLATES } from '../utils/templateVariables.js'
import './TemplateFillModal.css'

function templateId(template) {
    return String(template.id ?? template.name)
}

function fieldLabel(key, t) {
    switch (key) {
        case 'recipient_first_name': return t('Recipient first name')
        case 'recipient_email': return t('Recipient email address')
        case 'sender_name': return t('Sender name')
        case 'sender_email': return t('Sender email address')
        case 'today': return t('Today')
        default: return key.replace(/[_-]+/g, ' ').trim().replace(/^./u, (letter) => letter.toUpperCase()) || key
    }
}

function TemplateForm({ template, context, onInsert, onClose }) {
    const { t, i18n } = useTranslation()
    const [edits, setEdits] = useState({})
    const previewId = useId()
    const { variables, values, missing } = resolveTemplateVariables(template, {
        locale: i18n.language, ...context,
    }, edits)
    const preview = renderTemplate(template, values)
    const canInsert = !missing.length && Boolean(preview.subject.trim() || preview.body.trim())

    function insert(event) {
        event.preventDefault()
        event.stopPropagation()
        if (!canInsert) return
        onInsert(preview)
        onClose()
    }

    return (
        <form onSubmit={insert} autoComplete="off">
            {variables.length > 0 && (
                <fieldset>
                    <legend>{t('All fields are required.')}</legend>
                    <div className="template-fill__fields">
                        {variables.map((key) => (
                            <label key={key}>
                                <bdi>{fieldLabel(key, t)}</bdi>
                                <input
                                    type="text"
                                    dir="auto"
                                    required
                                    data-missing={!values[key].trim() || undefined}
                                    value={values[key]}
                                    onChange={(event) => setEdits({ ...edits, [key]: event.target.value })}
                                />
                            </label>
                        ))}
                    </div>
                </fieldset>
            )}
            <section className="template-fill__preview" aria-labelledby={previewId}>
                <h3 id={previewId}>{t('Preview')}</h3>
                <div aria-live="polite">
                    <p className="template-fill__subject">
                        {t('Subject:')} <bdi>{preview.subject}</bdi>
                    </p>
                    <p dir="auto">{preview.body}</p>
                </div>
            </section>
            <div className="template-fill__actions">
                <button type="button" onClick={onClose}>{t('Cancel')}</button>
                <button type="submit" disabled={!canInsert}>{t('Insert into draft')}</button>
            </div>
        </form>
    )
}

/**
 * Mount while open. Pass plain-text templates { id, name, subject, body } and
 * draft context as accepted by resolveTemplateVariables. onInsert receives
 * plain text, then onClose asks the parent to dismiss the dialog. Saved
 * templates without IDs must have unique names.
 */
export default function TemplateFillModal({ templates = STARTER_TEMPLATES, context, onInsert, onClose }) {
    const { t } = useTranslation()
    const titleId = useId()
    const dialogRef = useRef(null)
    const [selectedId, setSelectedId] = useState('')
    const options = templates.length ? templates : STARTER_TEMPLATES
    const template = options.find((item) => templateId(item) === selectedId) ?? options[0]
    const escape = useEffectEvent(() => onClose())

    useLayoutEffect(() => {
        const dialog = dialogRef.current
        dialog.showModal()
        const release = createFocusTrap(dialog, { onEscape: escape })
        return () => {
            release()
            dialog.close()
        }
    }, [])

    return (
        <dialog
            ref={dialogRef}
            aria-modal="true"
            aria-labelledby={titleId}
            className="template-fill"
            onCancel={(event) => {
                event.preventDefault()
                onClose()
            }}
            onKeyDown={(event) => {
                if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
            }}
        >
            <h2 id={titleId}>{t('Templates')}</h2>
            <label>
                {t('Template')}
                <select dir="auto" value={templateId(template)} onChange={(event) => setSelectedId(event.target.value)}>
                    {options.map((item) => (
                        <option key={templateId(item)} value={templateId(item)} dir="auto">{item.name}</option>
                    ))}
                </select>
            </label>
            <TemplateForm key={templateId(template)} template={template} context={context} onInsert={onInsert} onClose={onClose} />
        </dialog>
    )
}
