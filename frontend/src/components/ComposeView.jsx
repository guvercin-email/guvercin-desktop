import { confirmDialog, promptDialog } from '../utils/dialog.js'
import { lazy, Suspense, useCallback, useEffectEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ComposeIcon from './ComposeIcon.jsx'
import { OfficeAttachmentContents } from './OfficeAttachmentPreview.jsx'
import { canPreviewOffice } from '../utils/officePreview.js'
import { buildComposePreviewDocument, escapeHtml, htmlToPlainText, seedHtmlFromPlainText } from '../utils/composeHtml.js'
import { composeRecipientsToString, editorDraftKey, ensureHtmlDraftSeed, hasOpenRecipientToken, sendLaterPresets, shouldCommitRecipientDraft, splitRecipientList } from '../utils/compose.js'
import { fetchContacts, displayNameOf } from '../utils/contactsApi.js'
import { apiFetch } from '../utils/api.js'
import { buildNewMailFields, getComposeSettings } from '../utils/composeSettings.js'
import { formatFreeSlots } from '../utils/freeSlotsFormat.js'
import { extractTemplateVariables, STARTER_TEMPLATES } from '../utils/templateVariables.js'
import { applySnippetExpansion, detectSlashTrigger, expandSnippetBody, loadSnippets, matchSnippets } from '../utils/snippetExpander.js'
import { loadLocalSignatures, renderSignatureTemplate, selectSignatureForCompose } from '../utils/signatureStudio.js'
import TemplateFillModal from './TemplateFillModal.jsx'
import { expandSnippetVariables, listIdentities, listSnippets } from '../utils/identitiesApi.js'
import {
    checkEmptySubject,
    checkExternalReplyAll,
    checkForgottenAttachment,
    checkSimilarRecipients,
    suggestRecipientDomain,
} from '../utils/preSendChecks.js'
import { notifyWarning } from '../utils/notify.js'
import {
    ATTACHMENT_LIMIT,
    attachmentBytes,
    checkAttachmentTotal,
    createAttachmentReservations,
    dragHasFiles,
    formatAttachmentSize,
    isComposeSendShortcut,
    prepareComposeAttachments,
    wasJpegCleaned,
} from '../utils/composeAttachments.js'
import './ComposeView.css'
import '../pages/dashboard/ComposeWorkspace.css'

// The rich editor pulls in ProseMirror; loading it on first compose keeps it
// off the startup path.
const SnippetStudioModal = lazy(() => import('./SnippetStudioModal.jsx'))
const ComposeEditor = lazy(() => import('./ComposeEditor.jsx'))
// Load Monaco only when the source view renders.
const ComposeSourceEditor = lazy(() => import('./ComposeSourceEditor.jsx'))

const PREVIEW_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])

function currentSlashToken(editor) {
    const selection = editor?.ownerDocument.getSelection()
    if (!selection?.isCollapsed || !editor.contains(selection.anchorNode)) return null
    const prefix = selection.anchorNode.nodeValue?.slice(0, selection.anchorOffset) || ''
    return detectSlashTrigger(prefix, prefix.length)
}

// ProseMirror finishes a command with the selection at the end of the insert.
// Studio snippets use a single paragraph with hard breaks, each worth one offset.
function positionSnippetCaret(editor, trailingLength) {
    const selection = editor?.ownerDocument.getSelection()
    if (!selection?.isCollapsed || !editor.contains(selection.anchorNode)) return
    let node = selection.anchorNode
    let offset = selection.anchorOffset
    if (node.nodeType !== Node.TEXT_NODE) {
        node = node.childNodes[offset - 1]
        offset = node?.length || 0
    }
    while (node) {
        if (node.nodeType === Node.TEXT_NODE) {
            if (trailingLength <= offset) {
                selection.collapse(node, offset - trailingLength)
                return
            }
            trailingLength -= offset
        } else if (node.nodeName === 'BR') {
            if (!trailingLength) return
            trailingLength--
        } else return
        node = node.previousSibling
        offset = node?.length || 0
    }
}

function expandSnippet(snippet, variables) {
    const html = expandSnippetVariables(snippet.html, variables, { html: true }).trim()
    const plainBody = expandSnippetVariables(snippet.plain, variables).trim() || htmlToPlainText(html)
    return {
        subject: expandSnippetVariables(snippet.subject, variables),
        plainBody,
        htmlBody: html || (plainBody ? seedHtmlFromPlainText(plainBody) : ''),
    }
}

// Saved templates with {{fields}} join the starters. The form fills plain text,
// and only the HTML body of a saved template is sure to be current.
function variableTemplates(saved) {
    const own = saved.map((entry) => ({
        id: `saved:${entry.name}`,
        name: entry.name,
        subject: entry.subject,
        body: entry.htmlBody ? htmlToPlainText(entry.htmlBody) : entry.plainBody,
    }))
    return [...own.filter((entry) => extractTemplateVariables(entry).length), ...STARTER_TEMPLATES]
}

function stripSignature(body, signature) {
    const trimmed = body.trimEnd()
    return signature && trimmed.endsWith(signature)
        ? trimmed.slice(0, -signature.length).trimEnd()
        : body
}

function toDateTimeInput(isoDate) {
    const date = new Date(isoDate)
    if (!Number.isFinite(date.getTime())) return ''
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

// The clock half of the split Send button: pick a sending time without
// opening Advanced. Choosing one turns Send into "Schedule send".
function ComposeSendLater({ scheduleDate, scheduledIso, onSchedule }) {
    const { t, i18n } = useTranslation()
    const detailsRef = useRef(null)
    const summaryRef = useRef(null)
    const [presets, setPresets] = useState(() => sendLaterPresets())
    const formatWhen = (date) => {
        try {
            return new Intl.DateTimeFormat(i18n.language || undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date)
        } catch {
            return date.toLocaleString()
        }
    }
    const close = (refocus = false) => {
        if (detailsRef.current) detailsRef.current.open = false
        if (refocus) summaryRef.current?.focus()
    }
    const pick = (date) => {
        onSchedule(date ? date.toISOString() : '')
        close(true)
    }
    const scheduledLabel = useMemo(() => {
        const instant = new Date(scheduledIso)
        if (!scheduledIso || !Number.isFinite(instant.getTime())) return undefined
        const options = { dateStyle: 'medium', timeStyle: 'short' }
        const local = new Intl.DateTimeFormat(i18n.language, options)
        const utc = new Intl.DateTimeFormat(i18n.language, { ...options, timeZone: 'UTC' })
        return t('{{zone}} · {{localTime}} / UTC · {{utcTime}}', {
            zone: local.resolvedOptions().timeZone,
            localTime: local.format(instant),
            utcTime: utc.format(instant),
        })
    }, [i18n.language, scheduledIso, t])
    return (
        <details
            ref={detailsRef}
            className={`cv-send-later${scheduleDate ? ' is-scheduled' : ''}`}
            onToggle={(event) => { if (event.currentTarget.open) setPresets(sendLaterPresets()) }}
            onBlur={(event) => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close()
            }}
            onKeyDown={(event) => {
                if (event.key === 'Escape' && detailsRef.current?.open) {
                    event.preventDefault()
                    event.stopPropagation()
                    close(true)
                }
            }}
        >
            <summary ref={summaryRef} className="cv-send-later__toggle" aria-label={t('Send later')} title={scheduledLabel || t('Send later')} aria-description={scheduledLabel}>
                <ComposeIcon name="clock" />
            </summary>
            <div className="cv-send-later__panel" role="group" aria-label={t('Send later')}>
                {presets.map((preset) => (
                    <button key={preset.key} type="button" className="cv-send-later__preset" onClick={() => pick(preset.date)}>
                        <span>{t(preset.label)}</span>
                        <span className="cv-send-later__when">{formatWhen(preset.date)}</span>
                    </button>
                ))}
                <label className="cv-send-later__custom">
                    <span>{t('Scheduled time')}</span>
                    <input type="datetime-local" value={scheduleDate}
                        onChange={(event) => {
                            const date = new Date(event.target.value)
                            onSchedule(Number.isFinite(date.getTime()) ? date.toISOString() : '')
                        }} />
                </label>
                {scheduledLabel && <output className="cv-schedule-preview">{scheduledLabel}</output>}
                {scheduleDate && (
                    <button type="button" className="cv-send-later__clear" onClick={() => pick(null)}>
                        {t('Cancel scheduled send')}
                    </button>
                )}
            </div>
        </details>
    )
}

function readSnippets(accountId, kind) {
    try {
        const entries = JSON.parse(localStorage.getItem(`compose_${kind}_${accountId}`) || '[]')
        return Array.isArray(entries) ? entries : []
    } catch {
        return []
    }
}

function ComposeSnippets({ accountId, banks, onBanksChange, draft, onApply, onError }) {
    const { t } = useTranslation()
    const writeBank = (kind, entries) => {
        try {
            localStorage.setItem(`compose_${kind}_${accountId}`, JSON.stringify(entries))
            onBanksChange({ ...banks, [kind]: entries })
        } catch {
            onError(t('Could not save the text.'))
        }
    }

    const save = async (kind) => {
        const name = (await promptDialog(t(kind === 'templates' ? 'Template name' : 'Signature name')))?.trim()
        if (!name) return
        const signature = kind === 'signatures' ? await promptDialog(t('Signature text')) : null
        if (kind === 'signatures' && !signature?.trim()) return
        const entry = kind === 'templates'
            ? { name, subject: draft?.subject || '', plainBody: draft?.plainBody || '', htmlBody: (draft?.htmlBody || '').replace(/<img\b[^>]*\bsrc=["']cid:[^"']+["'][^>]*>/gi, '') }
            : { name, plainBody: signature }
        if (banks[kind].some((item) => item.name === name) && !await confirmDialog(t('Replace the existing item?'))) return
        writeBank(kind, [...banks[kind].filter((item) => item.name !== name), entry])
    }

    return (
        <div className="cv-snippets">
            {!!banks.templates.length && (
                <select value="" aria-label={t('Insert quick reply')} onChange={(event) => {
                    const entry = banks.templates[Number(event.target.value)]
                    if (entry) onApply(entry, 'quick_reply')
                }}>
                    <option value="" disabled>{t('Insert quick reply')}</option>
                    {banks.templates.map((entry, index) => <option key={entry.name} value={index}>{entry.name}</option>)}
                </select>
            )}
            {Object.entries(banks).map(([kind, entries]) => (
                <div key={kind} className="cv-snippets__group">
                    <select value="" aria-label={t(kind === 'templates' ? 'Templates' : 'Signatures')} onChange={(event) => {
                        const entry = entries[Number(event.target.value)]
                        if (entry) onApply(entry, kind)
                    }}>
                        <option value="" disabled>{t(kind === 'templates' ? 'Templates' : 'Signatures')}</option>
                        {entries.map((entry, index) => <option key={entry.name} value={index}>{entry.name}</option>)}
                    </select>
                    <button type="button" onClick={() => save(kind)}>
                        {t(kind === 'templates' ? 'Save as template' : 'New signature')}
                    </button>
                    {!!entries.length && <button type="button" onClick={async () => {
                        const name = (await promptDialog(t(kind === 'templates' ? 'Template name' : 'Signature name')))?.trim()
                        if (name && entries.some((entry) => entry.name === name) && await confirmDialog(t('Delete the saved item?'))) {
                            writeBank(kind, entries.filter((entry) => entry.name !== name))
                        }
                    }}>{t(kind === 'templates' ? 'Delete template' : 'Delete signature')}</button>}
                </div>
            ))}
        </div>
    )
}

function createClientId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}-${crypto.randomUUID()}`
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
            const result = typeof reader.result === 'string' ? reader.result : ''
            const base64 = result.includes(',') ? result.split(',')[1] : result
            resolve(base64)
        }
        reader.onerror = () => reject(reader.error || new Error('File could not be read'))
        reader.readAsDataURL(file)
    })
}

function splitRecipientDraft(value) {
    return splitRecipientList(value)
}

function SegmentSwitch({ value, options, onChange }) {
    return (
        <div className="cv-segment" role="group">
            {options.map((option) => (
                <button
                    key={option.value}
                    type="button"
                    className={`cv-segment__item ${value === option.value ? 'is-active' : ''}`}
                    aria-pressed={value === option.value}
                    onClick={() => onChange(option.value)}
                >
                    {option.label}
                </button>
            ))}
        </div>
    )
}

const PREVIEW_TEXT_TYPES = new Set(['application/json', 'application/xml', 'application/x-yaml', 'application/yaml'])
const isTextPreview = (type) => type?.startsWith('text/') || PREVIEW_TEXT_TYPES.has(type)
const canPreviewAttachment = ({ base64, mimeType, name }) => base64 &&
    (PREVIEW_IMAGE_TYPES.has(mimeType) || mimeType === 'application/pdf' || isTextPreview(mimeType) || canPreviewOffice(name))

function AttachmentPreview({ attachment }) {
    const { t } = useTranslation()
    const [pdfUrl, setPdfUrl] = useState('')
    const { base64, mimeType, name } = attachment
    useEffect(() => {
        if (mimeType !== 'application/pdf') return
        let url
        try {
            const bytes = Uint8Array.from(atob(base64), (value) => value.charCodeAt(0))
            url = URL.createObjectURL(new Blob([bytes], { type: mimeType }))
            setPdfUrl(url)
        } catch { /* The error message below handles invalid attachments. */ }
        return () => { if (url) URL.revokeObjectURL(url) }
    }, [base64, mimeType])

    if (PREVIEW_IMAGE_TYPES.has(mimeType)) {
        return <img className="cv-attachments__preview" src={`data:${mimeType};base64,${base64}`} alt={name} />
    }
    if (mimeType === 'application/pdf' && pdfUrl) {
        return (
            <div className="cv-attachments__preview-document">
                <iframe title={name} src={pdfUrl} sandbox="" />
                <a href={pdfUrl} download={name}>{t('Download PDF')}</a>
            </div>
        )
    }
    if (canPreviewOffice(name)) return <OfficeAttachmentContents name={name} base64={base64} />
    if (isTextPreview(mimeType)) {
        let text
        try {
            const sample = atob(base64.slice(0, 131072))
            text = new TextDecoder().decode(Uint8Array.from(sample, (value) => value.charCodeAt(0)))
        } catch { /* The error message below handles invalid attachments. */ }
        if (text != null) {
            return <pre className="cv-attachments__preview-document">{text}{base64.length > 131072 ? '\n…' : ''}</pre>
        }
    }
    return <div role="status">{t('Preview unavailable.')}</div>
}

function SenderAliases({ accountId, accountEmail, value, onChange, onError }) {
    const { t } = useTranslation()
    const key = `compose_sender_aliases_${accountId}`
    const [aliases, setAliases] = useState(() => readSnippets(accountId, 'sender_aliases')
        .filter((entry) => typeof entry === 'string'))
    const save = (next) => {
        try {
            localStorage.setItem(key, JSON.stringify(next))
            setAliases(next)
        } catch {
            onError(t('Could not save the sender address.'))
        }
    }
    const current = (value || '').trim()
    const existing = aliases.find((address) => address.toLowerCase() === current.toLowerCase())
    const alternate = current && current.toLowerCase() !== (accountEmail || '').toLowerCase()
    return (
        <div className="cv-snippets__group">
            <input className="cv-input" type="email" aria-label={t('From')}
                title={t('Use an address authorized by your mail provider.')}
                placeholder={accountEmail || ''} value={value || ''} onChange={(event) => onChange(event.target.value)} />
            {!!aliases.length && <select aria-label={t('Saved sender addresses')} value={existing || (alternate ? '' : 'default')}
                onChange={(event) => onChange(event.target.value === 'default' ? accountEmail || '' : event.target.value)}>
                <option value="" disabled>{t('Saved sender addresses')}</option>
                <option value="default">{accountEmail || t('Default sender')}</option>
                {aliases.map((address) => <option key={address} value={address}>{address}</option>)}
            </select>}
            {alternate && !existing && <button type="button" onClick={() => {
                if (!/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(current)) {
                    onError(t('Check the sender address.'))
                    return
                }
                save([...aliases, current])
            }}>{t('Save sender address')}</button>}
            {existing && <button type="button" onClick={() => save(aliases.filter((address) => address !== existing))}>
                {t('Remove saved sender')}
            </button>}
        </div>
    )
}

function ComposeAttachmentList({ attachments, totalBytes, onRemove }) {
    const { t, i18n } = useTranslation()
    const [previewId, setPreviewId] = useState(null)
    if (attachments.length === 0 && totalBytes === 0) return null
    const { total, limit, exceeds, nearLimit, ratio, remainingBytes } = checkAttachmentTotal(totalBytes)
    const size = formatAttachmentSize(Math.abs(remainingBytes), i18n.language)
    const quotaState = exceeds ? 'over' : nearLimit ? 'near' : 'ok'

    return (
        <div className="cv-attachments">
            <div className="cv-attachments__header">
                {t('Attachments')}
                <span className={`cv-attachments__quota cv-attachments__quota--${quotaState}`} role="status">
                    {formatAttachmentSize(total, i18n.language)} / {formatAttachmentSize(limit, i18n.language)}
                    {' · '}{exceeds ? t('{{size}} over limit', { size }) : t('{{size}} remaining', { size })}
                </span>
            </div>
            <div className={`cv-attachments__meter cv-attachments__meter--${quotaState}`} aria-hidden="true">
                <span style={{ width: `${Math.min(100, Math.round(ratio * 100))}%` }} />
            </div>
            {exceeds && <p className="cv-attachments__over" role="alert">{t('Attachments may total up to 20 MiB.')}</p>}
            <div className="cv-attachments__list">
                {attachments.map((attachment) => (
                    <div key={attachment.id} className="cv-attachments__item">
                        <div className="cv-attachments__meta">
                            <div className="cv-attachments__name">{attachment.name}</div>
                            <div className="cv-attachments__details">
                                {attachment.mimeType} · {formatAttachmentSize(attachment.size, i18n.language)}
                                {wasJpegCleaned(attachment) && (
                                    <span className="cv-attachments__privacy">{t('Metadata removed')}</span>
                                )}
                            </div>
                        </div>
                        {canPreviewAttachment(attachment) && (
                            <button type="button" className="cv-attachments__preview-btn"
                                aria-expanded={previewId === attachment.id}
                                onClick={() => setPreviewId(previewId === attachment.id ? null : attachment.id)}>
                                {t('Preview')}
                            </button>
                        )}
                        <button
                            type="button"
                            className="cv-attachments__remove"
                            onClick={() => onRemove(attachment.id)}
                        >
                            {t('Remove')}
                        </button>
                        {previewId === attachment.id && canPreviewAttachment(attachment) && (
                            <AttachmentPreview attachment={attachment} />
                        )}
                    </div>
                ))}
                {attachments.some(wasJpegCleaned) && (
                    <span className="cv-attachments__details" role="status">
                        {t('Removing EXIF can change photo orientation. Check the preview before sending.')}
                    </span>
                )}
            </div>
        </div>
    )
}

function ExternalAddresses({ addresses }) {
    return addresses.map((address, index) => (
        <span key={address}>{index > 0 && ', '}<bdi>{address}</bdi></span>
    ))
}

function RecipientField({ label, recipients, recipientCount, onChange, placeholder, trailingActions = null, suggestions = [] }) {
    const { t } = useTranslation()
    const [draftToken, setDraftToken] = useState('')
    const [dismissedFor, setDismissedFor] = useState(null)
    const address = recipientCount === 1 ? recipients[0] : null
    const correction = address && !draftToken && dismissedFor !== address && suggestRecipientDomain(address)
    useEffect(() => setDismissedFor(null), [address])
    const [hoveredIndex, setHoveredIndex] = useState(null)
    const [activeSuggestion, setActiveSuggestion] = useState(0)
    const inputRef = useRef(null)

    const focusInput = useCallback(() => {
        inputRef.current?.focus()
    }, [])

    const commitRecipients = useCallback((nextRecipients) => {
        onChange(nextRecipients)
    }, [onChange])

    const finalizeToken = useCallback((rawValue = draftToken) => {
        const parts = splitRecipientDraft(rawValue)
        if (parts.length === 0) {
            setDraftToken('')
            return
        }

        commitRecipients([...recipients, ...parts])
        setDraftToken('')
    }, [commitRecipients, draftToken, recipients, setDraftToken])

    const matches = useMemo(() => draftToken.trim() ? suggestions.filter((item) => `${item.name} ${item.email}`.toLocaleLowerCase().includes(draftToken.trim().toLocaleLowerCase())).slice(0, 6) : [], [draftToken, suggestions])
    const chooseSuggestion = useCallback((item) => {
        if (!item?.email) return
        commitRecipients([...recipients, item.email])
        setDraftToken('')
        setActiveSuggestion(0)
        inputRef.current?.focus()
    }, [commitRecipients, recipients, setDraftToken, setActiveSuggestion])

    const handleKeyDown = useCallback((event) => {
        if (matches.length && event.key === 'ArrowDown') {
            event.preventDefault()
            setActiveSuggestion((index) => (index + 1) % matches.length)
            return
        }
        if (matches.length && event.key === 'ArrowUp') {
            event.preventDefault()
            setActiveSuggestion((index) => (index - 1 + matches.length) % matches.length)
            return
        }
        if (matches.length && event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            chooseSuggestion(matches[activeSuggestion] || matches[0])
            return
        }
        if (event.key === 'Enter' || event.key === 'Tab' || event.key === ',' || event.key === ';') {
            // A comma inside `"Doe, Jane"` or `<…>` is part of the recipient.
            if ((event.key === ',' || event.key === ';') && hasOpenRecipientToken(draftToken)) return
            if (draftToken.trim()) {
                event.preventDefault()
                finalizeToken()
            }
            return
        }

        if (event.key === 'Backspace' && !draftToken) {
            event.preventDefault()
            if (recipients.length > 0) {
                // Don't drop the chip outright — pull the last one back into the
                // input as editable text so it can be corrected.
                const last = recipients[recipients.length - 1] || ''
                commitRecipients(recipients.slice(0, -1))
                setDraftToken(last)
            }
        }
    }, [activeSuggestion, chooseSuggestion, commitRecipients, draftToken, finalizeToken, matches, recipients, setActiveSuggestion])

    const handleChange = useCallback((event) => {
        const nextValue = event.target.value
        if (shouldCommitRecipientDraft(nextValue)) {
            finalizeToken(nextValue)
            return
        }

        setDraftToken(nextValue)
    }, [finalizeToken, setDraftToken])

    const handleBlur = useCallback(() => {
        if (draftToken.trim()) {
            finalizeToken()
        }
    }, [draftToken, finalizeToken])

    const handleChipClick = useCallback((index) => {
        // Clicking a chip deletes it and drops its address back into the input as
        // free-form text so it can be edited. Any half-typed token already in the
        // input is committed first so it isn't lost. The chip button's mousedown
        // is prevented from stealing focus, so the input never blurs mid-swap.
        const clicked = recipients[index] || ''
        const remaining = recipients.filter((_, recipientIndex) => recipientIndex !== index)
        const pending = splitRecipientDraft(draftToken)
        commitRecipients([...remaining, ...pending])
        setDraftToken(clicked)
        focusInput()
    }, [commitRecipients, draftToken, focusInput, recipients, setDraftToken])

    const handleRemove = useCallback((index) => {
        const nextRecipients = recipients.filter((_, recipientIndex) => recipientIndex !== index)
        commitRecipients(nextRecipients)
        focusInput()
    }, [commitRecipients, focusInput, recipients])

    return (
        <div className="cv-field cv-field--recipients">
            <label className="cv-label">{label}</label>
            <div className="cv-recipient-wrap" onClick={focusInput}>
                <div className="cv-recipient-list">
                    {recipients.map((recipient, index) => (
                        <button
                            key={`${recipient}-${index}`}
                            type="button"
                            className="cv-recipient-chip"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => handleChipClick(index)}
                            onMouseEnter={() => setHoveredIndex(index)}
                            onMouseLeave={() => setHoveredIndex((current) => (current === index ? null : current))}
                        >
                            <span className="cv-recipient-chip__label">{recipient}</span>
                            <span
                                className={`cv-recipient-chip__remove ${hoveredIndex === index ? 'is-visible' : ''}`}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={(event) => {
                                    event.stopPropagation()
                                    handleRemove(index)
                                }}
                            >
                                <ComposeIcon name="close" size={12} />
                            </span>
                        </button>
                    ))}
                    <input
                        ref={inputRef}
                        className="cv-recipient-input"
                        type="text"
                        value={draftToken}
                        placeholder={recipients.length === 0 ? placeholder : ''}
                        onChange={handleChange}
                        onKeyDown={handleKeyDown}
                        onBlur={handleBlur}
                    />
                </div>
            </div>
            {correction && (
                <div className="cv-domain-suggestion">
                    <bdi>{t('Did you mean {{address}}?', { address: correction })}</bdi>
                    <button type="button" onClick={() => {
                        if (recipients[0] === address) commitRecipients([correction])
                    }}>{t('Use suggestion')}</button>
                    <button type="button" onClick={() => setDismissedFor(address)}>{t('Keep address')}</button>
                </div>
            )}
            {matches.length > 0 && (
                <div className="cv-recipient-suggestions" role="listbox" aria-label={`${label} suggestions`}>
                    {matches.map((item, index) => <button key={`${item.email}-${index}`} type="button" role="option" aria-selected={index === activeSuggestion} className={`cv-recipient-suggestion${index === activeSuggestion ? ' is-active' : ''}`} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSuggestion(item)}>
                        <span>{item.name || item.email}</span><small>{item.email}</small>
                    </button>)}
                </div>
            )}
            {trailingActions}
        </div>
    )
}

export default function ComposeView({ draft, onDraftChange, onSend, onDiscard, accountEmail, accountId, sending = false, linkedEditor = false, linkedTab = false }) {
    const { t, i18n } = useTranslation()
    const [error, setError] = useState('')
    const [accountResources, setAccountResources] = useState({})
    const [updatedBanks, setUpdatedBanks] = useState(null)
    const banks = useMemo(() => {
        if (updatedBanks && updatedBanks.accountId === accountId) return updatedBanks.banks
        return { templates: readSnippets(accountId, 'templates'), signatures: readSnippets(accountId, 'signatures') }
    }, [accountId, updatedBanks])
    const draftKey = draft?.syncId || draft?.[editorDraftKey] || draft?.draftId
    const [selectedIdentity, setSelectedIdentity] = useState(null)
    const [studioOpen, setStudioOpen] = useState(false)
    const [studioBank, setStudioBank] = useState(null)
    const [slashQuery, setSlashQuery] = useState('')
    const studioCommands = useMemo(() => {
        const local = studioBank && studioBank.accountId === accountId ? studioBank.items : loadSnippets(accountId)
        const matches = matchSnippets(local, slashQuery)
        // Keep all entries available for the editor's /snippet category alias.
        const ranked = matches.length ? matches : matchSnippets(local)
        return ranked.map((item) => ({
            id: `studio-${item.id}`, name: item.title, shortcut: item.shortcut, studio: item,
        }))
    }, [accountId, studioBank, slashQuery])
    useEffect(() => {
        if (!accountId) return
        let live = true
        Promise.allSettled([listIdentities(accountId), listSnippets(accountId)]).then(([identities, snippets]) => {
            if (!live) return
            setAccountResources({
                accountId,
                identities: identities.status === 'fulfilled' ? identities.value : [],
                snippets: snippets.status === 'fulfilled' ? snippets.value : [],
            })
            if (identities.status === 'rejected' || snippets.status === 'rejected') {
                setError(t('Could not load sender identities or snippets.'))
            }
        })
        return () => { live = false }
    }, [accountId, t])

    const { identities = [], snippets = [] } = accountResources?.accountId === accountId ? accountResources : {}
    const activeIdentity = selectedIdentity && selectedIdentity.accountId === accountId && selectedIdentity.draftKey === draftKey && selectedIdentity.address === draft?.from
        ? selectedIdentity
        : null
    const [addressSuggestions, setAddressSuggestions] = useState([])
    useEffect(() => {
        if (!accountId) return
        let live = true
        fetchContacts(accountId).then((cards) => {
            if (!live) return
            const contacts = (Array.isArray(cards) ? cards : []).flatMap((record) => {
                const card = record?.card || record
                return (card.emails || []).map((entry) => ({ name: displayNameOf(card), email: `${entry.value || ''}`.trim() }))
            })
            let recent = []
            try { recent = JSON.parse(localStorage.getItem(`recent_recipients_${accountId}`) || '[]') } catch { /* ignore */ }
            const unique = new Map()
            ;[...contacts, ...(Array.isArray(recent) ? recent : [])].forEach((item) => { if (item?.email && !unique.has(item.email.toLowerCase())) unique.set(item.email.toLowerCase(), item) })
            setAddressSuggestions([...unique.values()])
        }).catch((err) => console.warn('[ComposeView] Async operation failed:', err))
        return () => { live = false }
    }, [accountId])
    const forwardCount = Array.isArray(draft?.forwardTargets) ? draft.forwardTargets.length : 0
    const isForwardMode = forwardCount > 0
    const bulkReplyCount = Array.isArray(draft?.bulkReplyTargets) ? draft.bulkReplyTargets.length : 0
    const isBulkReplyMode = bulkReplyCount > 0
    const from = !isBulkReplyMode && !isForwardMode ? (draft?.from || '').trim() || accountEmail : accountEmail
    const externalRecipients = useMemo(() => {
        if (isBulkReplyMode) return []
        return checkExternalReplyAll(from, draft?.toRecipients, draft?.ccRecipients).externalRecipients
    }, [draft?.ccRecipients, draft?.toRecipients, from, isBulkReplyMode])
    const visibleRecipients = useMemo(() => [
        ...(draft?.toRecipients ?? []), ...(draft?.ccRecipients ?? []),
    ], [draft?.ccRecipients, draft?.toRecipients])
    const recipients = useMemo(() => [...visibleRecipients, ...(draft?.bccRecipients ?? [])], [draft?.bccRecipients, visibleRecipients])
    const recipientCount = recipients.length
    const manualAttachments = (draft?.attachments || []).filter((attachment) => attachment.disposition !== 'inline')
    const totalAttachmentBytes = attachmentBytes(draft?.attachments)
    const attachmentSession = useRef(null)
    const [readingAttachments, setReadingAttachments] = useState(false)
    const [stripMetadata, setStripMetadata] = useState(true)
    const [fillingTemplate, setFillingTemplate] = useState(false)
    useLayoutEffect(() => {
        // A pending read or an opt-out belongs only to the current draft.
        attachmentSession.current = createAttachmentReservations()
        setReadingAttachments(false)
        setStripMetadata(true)
        setFillingTemplate(false)
        setStudioOpen(false)
        setSlashQuery('')
        return () => { attachmentSession.current = null }
    }, [accountId, draftKey])
    const fileInputRef = useRef(null)
    const inlineImageInputRef = useRef(null)
    const monacoRef = useRef(null)
    const editorWrapRef = useRef(null)
    const richEditorRef = useRef(null)
    const slotsRequestRef = useRef(null)
    const [slotsStatus, setSlotsStatus] = useState('')
    const [showForwardAdvanced, setShowForwardAdvanced] = useState(false)

    useLayoutEffect(() => {
        setSlotsStatus('')
        return () => {
            slotsRequestRef.current?.abort()
            slotsRequestRef.current = null
        }
    }, [accountId, draftKey, draft?.draftId, sending])

    const patchDraft = useCallback((patch) => {
        if (!onDraftChange) return
        if (typeof patch === 'function') {
            onDraftChange((currentDraft) => patch(currentDraft || {}))
            return
        }
        onDraftChange((currentDraft) => ({ ...(currentDraft || {}), ...patch }))
    }, [onDraftChange])

    function expandSignature(identity, bank) {
        const linked = bank.find((snippet) => snippet.kind === 'signature' && snippet.id === identity.signature_id)
        return linked ? expandSnippet(linked, {
            name: identity.display_name || undefined,
            email: identity.address,
            date: new Date().toLocaleDateString(i18n.language),
        }) : null
    }

    // Re-evaluate domain rules while the generated body is still untouched.
    const applyDefaultIdentity = useEffectEvent(() => {
        if (!accountId || accountResources.accountId !== accountId || linkedEditor || sending
            || !draft || draft.draftId || isForwardMode || isBulkReplyMode) return
        const isReply = draft.source === 'reply'
        if (!isReply && draft.source && draft.source !== 'new') return
        const prefs = getComposeSettings(accountId)
        const blank = buildNewMailFields(prefs)
        const previous = draft.autoIdentity
        const plain = draft.plainBody || ''
        const html = draft.htmlBody || ''
        const identity = identities.find((item) => item.is_default)
        const untouched = !isReply && !draft.subject?.trim() && !recipientCount && !draft.attachments?.length
            && (!draft.from || draft.from === accountEmail)
        if (previous) {
            if (isReply || previous.from !== draft.from || plain !== (previous.plainBody || '')
                || html !== (previous.htmlBody || '')) return
        } else if (isReply) {
            if (html || prefs.signature.trim() || (plain && !(prefs.replyQuotePosition === 'bottom'
                ? plain.endsWith('\n\n') : plain.startsWith('\n\n')))) return
        } else if ((plain.trim() && plain.trim() !== blank.plainBody.trim())
            || (html.trim() && html.trim() !== blank.htmlBody.trim())) return

        const sender = untouched && !previous && identity ? identity.address : from
        const chosen = identities.find((item) => item.address === sender)
        let signature = chosen && expandSignature(chosen, snippets)
        if (!signature && !prefs.signature.trim()) {
            const local = selectSignatureForCompose(loadLocalSignatures(), { accountId, recipientDomains: recipients, isReply })
            if (local) {
                const rendered = renderSignatureTemplate(local, { name: chosen?.display_name, email: sender })
                signature = { local: true, plainBody: rendered.text, htmlBody: rendered.html || seedHtmlFromPlainText(rendered.text) }
            }
        }
        if (!signature && previous?.htmlBody && activeIdentity?.signature?.local) {
            setSelectedIdentity({ ...activeIdentity, signature: null })
            patchDraft({ ...blank, autoIdentity: { from: sender, ...blank } })
            return
        }
        if (!signature && (!untouched || !identity || previous)) return
        const filled = { from: sender }
        if (signature?.htmlBody) {
            const bottom = isReply && prefs.replyQuotePosition === 'bottom'
            const quote = isReply && plain.trim() ? seedHtmlFromPlainText(plain) : ''
            filled.plainBody = bottom ? plain + '\n' + signature.plainBody : '\n\n' + signature.plainBody + (isReply ? plain : '')
            filled.htmlBody = (bottom ? quote : '') + '<p></p>' + signature.htmlBody + (bottom ? '' : quote)
            filled.format = 'html'
        }
        if (previous && previous.htmlBody === filled.htmlBody && previous.plainBody === filled.plainBody) return
        setSelectedIdentity({ accountId, draftKey, id: chosen?.id, address: sender, signature })
        patchDraft({ ...filled, autoIdentity: filled })
    })
    const recipientKey = recipients.join(',')
    useEffect(() => {
        applyDefaultIdentity()
    }, [accountResources, accountId, draftKey, recipientKey])

    const changeSender = (from, identity) => {
        const signature = identity ? expandSignature(identity, snippets) : null
        const previous = activeIdentity?.signature
        setSelectedIdentity(identity ? { accountId, draftKey, id: identity.id, address: from, signature } : null)
        patchDraft((current) => {
            if (!signature?.htmlBody && !previous?.htmlBody) return { ...current, from }
            const plainBody = stripSignature(current.plainBody || '', previous?.plainBody)
            const htmlBody = stripSignature(current.htmlBody || seedHtmlFromPlainText(current.plainBody || ''), previous?.htmlBody)
            return {
                ...current,
                from,
                plainBody: [plainBody, signature?.plainBody].filter(Boolean).join('\n\n'),
                htmlBody: htmlBody + (signature?.htmlBody || ''),
                format: 'html',
            }
        })
    }

    const firstRecipient = draft?.toRecipients?.[0]
    const contact = firstRecipient && addressSuggestions.find((item) => item.email.toLowerCase() === firstRecipient.toLowerCase())
    const templateContext = {
        recipient: contact || firstRecipient,
        sender: { name: identities.find((item) => item.id === activeIdentity?.id)?.display_name, email: from },
    }

    const snippetContext = { ...templateContext, subject: draft?.subject || '' }
    const slashSnippets = useMemo(() => [...snippets, ...studioCommands], [snippets, studioCommands])

    const expandForRecipient = (snippet) => {
        return expandSnippet(snippet, {
            name: contact?.name || undefined,
            email: firstRecipient,
            date: new Date().toLocaleDateString(i18n.language),
        })
    }

    const insertEntry = (entry) => {
        const signature = activeIdentity?.signature
        patchDraft((current) => {
            const html = current.htmlBody || (current.plainBody ? seedHtmlFromPlainText(current.plainBody) : '')
            const plain = current.plainBody || ''
            const bodyHtml = stripSignature(html, signature?.htmlBody)
            const bodyPlain = stripSignature(plain, signature?.plainBody)
            return {
                ...current,
                subject: current.subject || entry.subject,
                plainBody: [bodyPlain, entry.plainBody, plain.trimEnd().slice(bodyPlain.length).trimStart()].filter(Boolean).join('\n\n'),
                htmlBody: bodyHtml + entry.htmlBody + html.trimEnd().slice(bodyHtml.length),
                format: 'html',
            }
        })
    }

    const patchRecipients = useCallback((field, recipients) => {
        const nextRecipients = recipients.map((entry) => `${entry || ''}`.trim()).filter(Boolean)
        const textValue = composeRecipientsToString(nextRecipients)
        const patch = { [`${field}Recipients`]: nextRecipients, [field]: textValue }

        if (field === 'cc') {
            patch.showCc = nextRecipients.length > 0 || draft?.showCc
        }
        if (field === 'bcc') {
            patch.showBcc = nextRecipients.length > 0 || draft?.showBcc
        }

        patchDraft(patch)
    }, [draft?.showBcc, draft?.showCc, patchDraft])

    const canSetSendOptions = !isBulkReplyMode && !isForwardMode
    const scheduleDate = toDateTimeInput(draft?.scheduledSendAt)
    const handleSend = useCallback(async () => {
        setError('')
        const scheduled = canSetSendOptions && draft?.scheduledSendAt ? new Date(draft.scheduledSendAt) : null
        if (scheduled && !(scheduled.getTime() > Date.now())) {
            setError(t('Choose a future sending time.'))
            return
        }
        if (checkAttachmentTotal(totalAttachmentBytes).exceeds) {
            setError(t('Attachments may total up to 20 MiB.'))
            notifyWarning(t('Attachments may total up to 20 MiB.'))
            return
        }
        if (!isBulkReplyMode && recipientCount === 0) return
        if (from && !/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(from)) {
            setError(t('Check the sender address.'))
            return
        }
        const invalid = recipients.find((entry) => !/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(`${entry || ''}`.trim()))
        if (invalid) {
            setError(t('Check the recipient address: {{address}}', { address: invalid }))
            return
        }
        const nonInlineAttachmentsCount = (draft?.attachments || []).filter((attachment) => attachment.disposition !== 'inline').length
        const bodyForAttachmentCheck = `${draft?.plainBody || ''}\n${draft?.htmlBody || ''}`
        if (checkForgottenAttachment(bodyForAttachmentCheck, nonInlineAttachmentsCount)) {
            if (!await confirmDialog(t('Your message mentions an attachment, but no file is attached. Send anyway?'))) return
        }
        if (checkEmptySubject(draft?.subject) && !await confirmDialog(t('The subject is empty. Send anyway?'))) return
        if (!isBulkReplyMode) {
            if (externalRecipients.length && !await confirmDialog(t('These addresses use a different domain: {{addresses}}. Send anyway?', {
                addresses: externalRecipients.join(', '),
            }))) return
            const similarPairs = checkSimilarRecipients(recipients)
            if (similarPairs.length > 0) {
                const pairList = similarPairs.map(([a, b]) => `${a} / ${b}`).join(', ')
                if (!await confirmDialog(t('Some recipients look very similar ({{pairs}}). Send anyway?', { pairs: pairList }))) return
            }
        }
        const sent = await onSend?.({
            ...draft,
            from: from || '',
            scheduledSendAt: scheduled ? scheduled.toISOString() : '',
            requestDeliveryReceipt: canSetSendOptions && draft?.requestDeliveryReceipt === true,
            requestReadReceipt: canSetSendOptions && draft?.requestReadReceipt === true,
        })
        if (sent && accountId && visibleRecipients.length) {
            try {
                const key = `recent_recipients_${accountId}`
                const previous = JSON.parse(localStorage.getItem(key) || '[]')
                const current = visibleRecipients.map((email) => ({ name: '', email: `${email}`.trim() }))
                const seen = new Set()
                localStorage.setItem(key, JSON.stringify([...current, ...(Array.isArray(previous) ? previous : [])].filter((entry) => {
                    const normalized = `${entry.email || ''}`.toLowerCase()
                    if (!normalized || seen.has(normalized)) return false
                    seen.add(normalized)
                    return true
                }).slice(0, 30)))
            } catch { /* recent recipient history is best effort */ }
        }
    }, [accountId, canSetSendOptions, draft, externalRecipients, from, isBulkReplyMode, onSend, recipientCount, recipients, t, totalAttachmentBytes, visibleRecipients])

    const previewDocument = useMemo(
        () => buildComposePreviewDocument(draft?.htmlBody || ''),
        [draft?.htmlBody],
    )

    // The normal writing surface ("rich") is a WYSIWYG editor that sends HTML,
    // Gmail/Outlook-style. The "html" view is the raw HTML source editor.
    // Normalized legacy HTML drafts can have 'edit' as their default mode.
    // Require a choice in this composer before mounting the source editor.
    const [sourceRequested, setSourceRequested] = useState(false)
    const isSourceView = sourceRequested && draft?.htmlMode === 'edit'
    const isPreviewView = draft?.htmlMode === 'preview'
    const bodyView = draft?.format === 'html' && (isSourceView || isPreviewView) ? 'html' : 'rich'

    const richInitialContent = useMemo(() => {
        const html = `${draft?.htmlBody || ''}`
        if (html.trim()) return html
        return seedHtmlFromPlainText(draft?.plainBody || '')
    }, [draft?.htmlBody, draft?.plainBody])

    const handleRichChange = useCallback((html, normalizeHtml, command) => {
        const previousHtml = activeIdentity?.signature?.htmlBody
        if (command?.kind === 'signature') {
            setSelectedIdentity({
                ...activeIdentity, accountId, draftKey, address: draft?.from,
                signature: { ...command.entry, htmlBody: command.htmlBody },
            })
        } else if (previousHtml && !html.endsWith(previousHtml)) {
            const signatureHtml = normalizeHtml(previousHtml)
            if (signatureHtml !== previousHtml && html.endsWith(signatureHtml)) {
                setSelectedIdentity({
                    ...activeIdentity,
                    signature: { ...activeIdentity.signature, htmlBody: signatureHtml },
                })
            }
        }
        if (command?.kind === 'snippet' && command.entry.trailingLength > 0) {
            positionSnippetCaret(editorWrapRef.current, command.entry.trailingLength)
        }
        // Rich edits promote the draft to HTML so formatting survives sending.
        patchDraft({
            htmlBody: html, format: 'html', htmlMode: 'rich',
            ...(command?.kind === 'template' && { subject: command.entry.subject || '' }),
            ...(command && { plainBody: command.plainBody }),
        })
    }, [accountId, activeIdentity, draft?.from, draftKey, patchDraft])

    const loadFreeSlots = async (signal) => {
        const response = await apiFetch(`/api/calendar/${encodeURIComponent(accountId)}/free-slots?days=5&duration_mins=30`, {
            cache: 'no-store',
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        })
        if (!response.ok) throw new Error('Calendar availability request failed')
        const result = await response.json()
        return formatFreeSlots(Array.isArray(result) ? result : result?.slots, i18n.language)
    }

    const resolveCommand = async ({ kind, entry, source }, signal) => {
        if (kind === 'slots') return { plainBody: await loadFreeSlots(signal) }
        if (kind === 'template' && !await confirmDialog(t('Replace the subject and message body?'))) return null
        if (entry?.studio) {
            // The editor owns range replacement and undo. Expand only its slash token.
            const trigger = currentSlashToken(editorWrapRef.current)
            const expanded = expandSnippetBody(entry.studio.body, snippetContext)
            if (!trigger) return { plainBody: expanded.text }
            const { raw } = trigger
            const { nextText, nextCursorPos } = applySnippetExpansion(raw, raw.length, { start: 0, end: raw.length }, expanded)
            return {
                plainBody: nextText,
                htmlBody: `<p>${escapeHtml(nextText).replace(/\r?\n/g, '<br>')}</p>`,
                trailingLength: nextText.length - nextCursorPos,
            }
        }
        if (source === 'local') return entry
        if (kind !== 'signature') return expandForRecipient(entry)
        const identity = identities.find((item) => item.id === activeIdentity?.id)
        return expandSnippet(entry, {
            name: identity?.display_name || undefined, email: from,
            date: new Date().toLocaleDateString(i18n.language),
        })
    }

    const insertFreeSlots = async () => {
        if (!accountId || sending || slotsRequestRef.current) return
        const request = new AbortController()
        slotsRequestRef.current = request
        setSlotsStatus('Loading…')

        try {
            const text = await loadFreeSlots(request.signal)
            if (request.signal.aborted) return
            if (!text) {
                setSlotsStatus('No results found.')
                return
            }

            const wrap = editorWrapRef.current
            const rich = richEditorRef.current
            const source = monacoRef.current
            if (rich) {
                rich.insertSlots(text)
            } else if (source?.getDomNode() && wrap?.contains(source.getDomNode())) {
                source.pushUndoStop()
                source.executeEdits('free-slots', [{ range: source.getSelection(), text: seedHtmlFromPlainText(text) }])
                source.pushUndoStop()
                source.focus()
            } else if (wrap?.querySelector('.cv-preview-frame')) {
                patchDraft((current) => {
                    const html = current.htmlBody || seedHtmlFromPlainText(current.plainBody)
                    return { ...current, htmlBody: seedHtmlFromPlainText(text) + html }
                })
            } else {
                setSlotsStatus('Unavailable')
                return
            }
            setSlotsStatus('Free slots inserted')
        } catch {
            if (!request.signal.aborted) {
                setSlotsStatus(navigator.onLine === false ? 'Offline' : 'Could not load events.')
            }
        } finally {
            if (slotsRequestRef.current === request) {
                slotsRequestRef.current = null
                setSlotsStatus((status) => status === 'Loading…' ? '' : status)
            }
        }
    }

    const handleBodyViewChange = useCallback((nextView) => {
        setSourceRequested(nextView === 'html')
        if (nextView === 'html') {
            const seeded = ensureHtmlDraftSeed(draft)
            onDraftChange?.({
                ...seeded,
                format: 'html',
                htmlMode: 'edit',
            })
            return
        }

        // Switch to the rich WYSIWYG surface. Seed HTML from plain text if the
        // draft has no HTML body yet so nothing the user typed is lost.
        const seeded = ensureHtmlDraftSeed(draft)
        onDraftChange?.({
            ...seeded,
            format: 'html',
            htmlMode: 'rich',
        })
    }, [draft, onDraftChange])

    const patchForwardOptions = useCallback((patch) => {
        const current = draft?.forwardOptions || { subjectPrefix: 'Fwd:', forwardStyle: 'copy' }
        patchDraft({ forwardOptions: { ...current, ...patch } })
    }, [draft?.forwardOptions, patchDraft])

    const patchBulkReplyOptions = useCallback((patch) => {
        const current = draft?.bulkReplyOptions || { mode: 'reply', includeQuote: true }
        patchDraft({ bulkReplyOptions: { ...current, ...patch } })
    }, [draft?.bulkReplyOptions, patchDraft])

    const handleFilesSelected = useCallback(async (fileList, disposition) => {
        const files = Array.from(fileList || [])
        const session = attachmentSession.current
        if (!session || sending || files.length === 0) return

        const incoming = files.reduce((total, file) => total + (file.size || 0), 0)
        const release = session.reserve(totalAttachmentBytes, incoming)
        if (!release) {
            setError(t('Attachments may total up to 20 MiB.'))
            notifyWarning(t('Attachments may total up to 20 MiB.'))
            return
        }
        setError('')
        setReadingAttachments(true)
        const read = await Promise.all(files.map(async (file) => {
            const base64 = await readFileAsBase64(file)
            const contentId = disposition === 'inline' ? createClientId('cid') : undefined
            return {
                id: createClientId('attachment'),
                name: file.name || 'attachment',
                mimeType: file.type || 'application/octet-stream',
                size: file.size || 0,
                base64,
                disposition,
                contentId,
                source: disposition === 'inline' ? 'html-inline' : 'manual',
            }
        })).catch(() => null).finally(release)
        if (session !== attachmentSession.current) return
        setReadingAttachments(session.pendingBytes > 0)
        if (!read) {
            setError(t('Could not read the selected attachments.'))
            return
        }
        const { attachments: prepared, skipped } = prepareComposeAttachments(read, stripMetadata)
        if (skipped.length) {
            setError(t('Skipped {{names}} because JPEG metadata could not be removed.', { names: skipped.join(', ') }))
        }
        if (!prepared.length) return

        if (disposition !== 'inline') {
            patchDraft((currentDraft) => ({
                ...currentDraft,
                attachments: [...(currentDraft?.attachments || []), ...prepared],
            }))
            return
        }

        const snippets = prepared
            .map((attachment) => `<img src="cid:${attachment.contentId}" alt="${escapeHtml(attachment.name)}">`)
            .join('\n')

        const editor = monacoRef.current
        let nextHtmlBody = ''
        if (editor) {
            const selection = editor.getSelection()
            const range = selection || undefined
            editor.executeEdits('inline-image', [{
                range,
                text: snippets,
                forceMoveMarkers: true,
            }])
            editor.focus()
            nextHtmlBody = editor.getValue()
        }

        patchDraft((currentDraft) => ({
            ...currentDraft,
            attachments: [...(currentDraft?.attachments || []), ...prepared],
            htmlBody: editor
                ? nextHtmlBody
                : `${currentDraft?.htmlBody || ''}${currentDraft?.htmlBody ? '\n' : ''}${snippets}`,
        }))
    }, [patchDraft, sending, stripMetadata, t, totalAttachmentBytes])

    const handleAttachmentInput = useCallback(async (event, disposition) => {
        const input = event.target
        try {
            await handleFilesSelected(input.files, disposition)
        } finally {
            input.value = ''
        }
    }, [handleFilesSelected])

    const handleRemoveAttachment = useCallback((attachmentId) => {
        patchDraft({
            attachments: (draft?.attachments || []).filter((attachment) => attachment.id !== attachmentId),
        })
    }, [draft?.attachments, patchDraft])

    // Drag enter/leave fire for every child the pointer crosses; a depth
    // counter keeps the overlay steady instead of flickering between them.
    const dragDepthRef = useRef(0)
    const [dragActive, setDragActive] = useState(false)
    const resetDrag = useCallback(() => {
        dragDepthRef.current = 0
        setDragActive(false)
    }, [])
    const handleDragEnter = useCallback((event) => {
        if (linkedEditor || !dragHasFiles(event.dataTransfer)) return
        event.preventDefault()
        dragDepthRef.current += 1
        setDragActive(true)
    }, [linkedEditor])
    const handleDragOver = useCallback((event) => {
        if (linkedEditor || !dragHasFiles(event.dataTransfer)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
    }, [linkedEditor])
    const handleDragLeave = useCallback((event) => {
        if (!dragHasFiles(event.dataTransfer)) return
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
        if (dragDepthRef.current === 0) setDragActive(false)
    }, [])
    const handleDrop = useCallback((event) => {
        const files = event.dataTransfer?.files
        resetDrag()
        if (linkedEditor || !files?.length) return
        event.preventDefault()
        event.stopPropagation()
        void handleFilesSelected(files, 'attachment')
    }, [handleFilesSelected, linkedEditor, resetDrag])
    // A drag cancelled outside the window (Esc, drop elsewhere) never sends
    // dragleave to us, so clear the overlay on the window-level end events.
    useEffect(() => {
        if (!dragActive) return undefined
        window.addEventListener('dragend', resetDrag)
        window.addEventListener('drop', resetDrag)
        return () => {
            window.removeEventListener('dragend', resetDrag)
            window.removeEventListener('drop', resetDrag)
        }
    }, [dragActive, resetDrag])

    const sendDisabled = linkedEditor || sending || readingAttachments || (!isBulkReplyMode && recipientCount === 0)
    // The mail ribbon lives outside this component and normally queues
    // directly. Catch its Send activation (including keyboard clicks) before
    // the ribbon's React handler, so it uses the same draft and confirmations.
    const sendFromRibbon = useEffectEvent(() => {
        if (!sendDisabled) void handleSend()
    })
    useEffect(() => {
        if (linkedEditor || draft?.composeSurface === 'window') return
        const onRibbonClick = (event) => {
            const button = event.target.closest?.('.db-mail-ribbon .db-submenu-main-btn')
            if (!button || button.closest('[inert]') || button.getAttribute('aria-label') !== t('Send')) return
            event.preventDefault()
            event.stopPropagation()
            sendFromRibbon()
        }
        document.addEventListener('click', onRibbonClick, true)
        return () => document.removeEventListener('click', onRibbonClick, true)
    }, [draft?.composeSurface, linkedEditor, t])

    // Cmd/Ctrl+Enter sends from anywhere in the composer, through the same
    // checks as the Send button. preventDefault stops the window-level
    // shortcut handler from sending a second time without those checks.
    const handleComposeKeyDown = useCallback((event) => {
        if (!isComposeSendShortcut(event)) return
        event.preventDefault()
        event.stopPropagation()
        if (sendDisabled) return
        void handleSend()
    }, [handleSend, sendDisabled])

    return (<>
        {/* Outside the composer, so its send shortcut cannot fire from the form. */}
        {studioOpen && (
            <Suspense fallback={null}>
                <SnippetStudioModal accountId={accountId} sampleContext={snippetContext}
                    onSnippetsChange={(items) => setStudioBank({ accountId, items })}
                    onClose={() => setStudioOpen(false)}
                    onInsertSnippet={({ body }) => {
                        const { text } = expandSnippetBody(body, snippetContext)
                        insertEntry({ subject: '', plainBody: text, htmlBody: seedHtmlFromPlainText(text) })
                        setStudioOpen(false)
                    }}
                />
            </Suspense>
        )}
        {fillingTemplate && (
            <TemplateFillModal
                templates={variableTemplates(banks.templates)}
                context={templateContext}
                onInsert={({ subject, body }) => insertEntry({
                    subject, plainBody: body, htmlBody: seedHtmlFromPlainText(body),
                })}
                onClose={() => setFillingTemplate(false)}
            />
        )}
        <div className={`compose-view${dragActive ? ' compose-view--dragging' : ''}`}
            onKeyDownCapture={handleComposeKeyDown}
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}>
            {dragActive && (
                <div className="cv-dropzone" aria-hidden="true">
                    <div className="cv-dropzone__panel">
                        <ComposeIcon name="attachment" />
                        <span className="cv-dropzone__title">{t('Drop files to attach')}</span>
                        <span className="cv-dropzone__hint">
                            {t('Up to {{limit}} in total', { limit: formatAttachmentSize(ATTACHMENT_LIMIT, i18n.language) })}
                        </span>
                    </div>
                </div>
            )}
            {error && (
                <div className="cv-banner cv-banner--warning cv-error-banner">
                    <span role="alert">{error}</span>
                    <button type="button" className="cv-toggle-btn" onClick={() => setError('')}>{t('Dismiss')}</button>
                </div>
            )}
            <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={(event) => handleAttachmentInput(event, 'attachment')}
            />
            <input
                ref={inlineImageInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(event) => handleAttachmentInput(event, 'inline')}
            />

            {isForwardMode && (
                <div className="cv-banner">
                <div className="cv-banner__title">{forwardCount === 1 ? t('Forwarding message') : t('Forwarding {{count}} messages', { count: forwardCount })}</div>
                    <div className="cv-banner__row">
                        <button
                            type="button"
                            className="cv-toggle-btn"
                            onClick={() => setShowForwardAdvanced((prev) => !prev)}
                        >
                            {showForwardAdvanced ? t('Hide advanced') : t('Advanced')}
                        </button>
                    </div>
                    {showForwardAdvanced && (
                        <div className="cv-forward-advanced">
                            <label className="cv-banner__label">
                                {t('Style')}
                                <select
                                    className="cv-input"
                                    value={draft?.forwardOptions?.forwardStyle || 'copy'}
                                    onChange={(e) => patchForwardOptions({ forwardStyle: e.target.value })}
                                >
                                    <option value="copy">{t('Inline (body + attachments)')}</option>
                                    <option value="eml">{t('Attach original email')}</option>
                                </select>
                            </label>
                            <label className="cv-banner__label">
                                {t('Subject prefix')}
                                <input
                                    className="cv-input"
                                    type="text"
                                    value={draft?.forwardOptions?.subjectPrefix || 'Fwd:'}
                                    onChange={(e) => patchForwardOptions({ subjectPrefix: e.target.value })}
                                />
                            </label>
                        </div>
                    )}
                    <div className="cv-banner__hint">
                        {(draft?.subject || '').trim() ? t('Subject overrides the original subject.') : t('Leave Subject empty to keep the original subject.')}
                    </div>
                </div>
            )}

            {isBulkReplyMode && (
                <div className="cv-banner cv-banner--warning">
                    <div className="cv-banner__title">{t('Sending {{count}} separate replies', { count: bulkReplyCount })}</div>
                    <div className="cv-banner__row">
                        <label className="cv-banner__label">
                            {t('Mode')}
                            <select
                                className="cv-input"
                                value={draft?.bulkReplyOptions?.mode || 'reply'}
                                onChange={(e) => patchBulkReplyOptions({ mode: e.target.value })}
                            >
                                <option value="reply">{t('Reply')}</option>
                            </select>
                        </label>
                        <label className="cv-banner__label cv-banner__checkbox">
                            <input
                                type="checkbox"
                                checked={draft?.bulkReplyOptions?.includeQuote !== false}
                                onChange={(e) => patchBulkReplyOptions({ includeQuote: e.target.checked })}
                            />
                            {t('Include quoted original')}
                        </label>
                    </div>
                    <div className="cv-banner__hint">
                        {t('The message you write below will be sent to each selected email as a separate reply.')}
                    </div>
                </div>
            )}

            <div className="cv-header">
                <div className="cv-field">
                    <label className="cv-label">{t('From')}</label>
                    {isBulkReplyMode || isForwardMode
                        ? <div className="cv-from-value">{accountEmail || '—'}</div>
                        : <>
                            {!!identities.length && (
                                <select className="cv-input" aria-label={t('From identity')}
                                    value={activeIdentity?.id ?? ''} onChange={(event) => {
                                        const identity = identities.find((item) => String(item.id) === event.target.value)
                                        changeSender(identity?.address || accountEmail || '', identity)
                                    }}>
                                    <option value="">{t('Choose sender identity')}</option>
                                    {identities.map((identity) => (
                                        <option key={identity.id} value={identity.id}>
                                            {identity.display_name ? `${identity.display_name} <${identity.address}>` : identity.address}
                                        </option>
                                    ))}
                                </select>
                            )}
                            <SenderAliases key={accountId} accountId={accountId} accountEmail={accountEmail}
                                value={draft?.from} onChange={changeSender} onError={setError} />
                        </>}
                </div>
                {!isBulkReplyMode && (
                    <>
                        <RecipientField
                            label={t('To')}
                            key={`to-${draftKey}`}
                            recipientCount={recipientCount}
                            recipients={draft?.toRecipients || []}
                            onChange={(recipients) => patchRecipients('to', recipients)}
                            placeholder={t('recipient@example.com')}
                            suggestions={addressSuggestions}
                            trailingActions={(
                                <>
                                    {!draft?.showCc && (
                                        <button type="button" className="cv-toggle-btn" onClick={() => patchDraft({ showCc: true })}>{t('CC')}</button>
                                    )}
                                    {!draft?.showBcc && (
                                        <button type="button" className="cv-toggle-btn" onClick={() => patchDraft({ showBcc: true })}>{t('BCC')}</button>
                                    )}
                                </>
                            )}
                        />
                        {draft?.showCc && (
                            <RecipientField
                                label={t('CC')}
                                key={`cc-${draftKey}`}
                                recipientCount={recipientCount}
                                recipients={draft?.ccRecipients || []}
                                onChange={(recipients) => patchRecipients('cc', recipients)}
                                placeholder={t('cc@example.com')}
                                suggestions={addressSuggestions}
                            />
                        )}
                        {draft?.showBcc && (
                            <RecipientField
                                label={t('BCC')}
                                key={`bcc-${draftKey}`}
                                recipientCount={recipientCount}
                                recipients={draft?.bccRecipients || []}
                                onChange={(recipients) => patchRecipients('bcc', recipients)}
                                placeholder={t('bcc@example.com')}
                                suggestions={addressSuggestions}
                            />
                        )}
                    </>
                )}
                {externalRecipients.length > 0 && (
                    <div className="cv-external" role="status">
                        {externalRecipients.length > 3 ? (
                            <details>
                                <summary>{t('Recipients on other domains')} ({externalRecipients.length})</summary>
                                <ExternalAddresses addresses={externalRecipients} />
                            </details>
                        ) : (
                            <>{t('Recipients on other domains')} · <ExternalAddresses addresses={externalRecipients} /></>
                        )}
                    </div>
                )}
                {!isBulkReplyMode && (
                    <div className="cv-field">
                        <label className="cv-label">{t('Subject')}</label>
                        <input
                            className="cv-input"
                            type="text"
                            placeholder={t('Subject')}
                            value={draft?.subject || ''}
                            onChange={(e) => patchDraft({ subject: e.target.value })}
                        />
                    </div>
                )}
            </div>

            <div className="cv-editor-wrap" ref={editorWrapRef}
                onInput={bodyView === 'rich' ? (event) => setSlashQuery(currentSlashToken(event.currentTarget)?.query || '') : undefined}>
                {bodyView === 'rich' ? (
                    <Suspense fallback={<div className="cv-editor-loading" role="status" aria-label={t('Loading...')} />}>
                        <ComposeEditor
                            key={`${accountId}-${draftKey}`}
                            ref={richEditorRef}
                            accountId={accountId}
                            draftId={draft?.draftId || draftKey}
                            slash={sending ? null : { snippets: slashSnippets, banks, resolveCommand, signature: activeIdentity?.signature }}
                            initialContent={richInitialContent}
                            onChange={handleRichChange}
                            toolbarVisible={false}
                        />
                    </Suspense>
                ) : isPreviewView ? (
                    <iframe
                        title={t('Message preview')}
                        className="cv-preview-frame"
                        /* No `allow-scripts`, so nothing in the previewed HTML
                           can run. `allow-same-origin` only lets the app reach
                           into the frame — which is what installs the
                           context-menu guard from main.jsx inside it, so the
                           preview behaves like the rest of the app on every
                           platform instead of showing the webview's own menu. */
                        sandbox="allow-same-origin"
                        /* The preview document carries a strict CSP (local,
                           data: and blob: images only) and no-referrer meta;
                           mirror the referrer policy on the frame itself. */
                        referrerPolicy="no-referrer"
                        srcDoc={previewDocument}
                    />
                ) : (
                    <Suspense fallback={<div className="cv-editor-loading" role="status">{t('Loading...')}</div>}>
                        <ComposeSourceEditor
                            height="100%"
                            defaultLanguage="html"
                            value={draft?.htmlBody || ''}
                            onChange={(value) => patchDraft({ htmlBody: value || '' })}
                            onMount={(editor) => {
                                monacoRef.current = editor
                            }}
                            options={{
                                automaticLayout: true,
                                wordWrap: 'on',
                                minimap: { enabled: false },
                                lineNumbers: 'on',
                                scrollBeyondLastLine: false,
                                tabSize: 2,
                            }}
                        />
                    </Suspense>
                )}
            </div>

            <ComposeAttachmentList attachments={manualAttachments} totalBytes={totalAttachmentBytes} onRemove={handleRemoveAttachment} />

            <div className="cv-actions">
                <button
                    type="button"
                    className="cv-toolbar-btn"
                    onClick={() => fileInputRef.current?.click()}
                >
                    <ComposeIcon name="attachment" />
                    {t('Add attachment')}
                </button>
                <label className="cv-privacy-toggle" title={t('Applies to new JPEG attachments only.')}>
                    <input type="checkbox" checked={stripMetadata}
                        onChange={(event) => setStripMetadata(event.target.checked)} />
                    {t('Strip photo metadata (EXIF/GPS)')}
                </label>
                {accountId && (
                    <button
                        type="button"
                        className="cv-toolbar-btn cv-free-slots"
                        aria-disabled={sending || slotsStatus === 'Loading…'}
                        onClick={insertFreeSlots}
                    >
                        <img src="/img/icons/calendar.svg" className="svg-icon-inline" alt="" />
                        {t('Insert free slots')}
                    </button>
                )}
                <button
                    type="button"
                    className="cv-toolbar-btn"
                    aria-haspopup="dialog"
                    disabled={sending}
                    onClick={() => setFillingTemplate(true)}
                >
                    {t('Variable templates')}
                </button>
                {bodyView === 'html' && isSourceView && (
                    <button
                        type="button"
                        className="cv-toolbar-btn"
                        onClick={() => inlineImageInputRef.current?.click()}
                    >
                        <ComposeIcon name="image" />
                        {t('Insert image')}
                    </button>
                )}
                {/* Everything that is not needed for an ordinary message. */}
                <details className="cv-options" onBlur={(event) => {
                    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
                }}>
                    <summary className="cv-toolbar-btn">{t('Advanced')}</summary>
                    <div className="cv-options__panel" tabIndex={-1}>
                        <div className="cv-options__modes">
                            <SegmentSwitch
                                value={bodyView}
                                onChange={handleBodyViewChange}
                                options={[
                                    { value: 'rich', label: t('Text') },
                                    { value: 'html', label: t('HTML') },
                                ]}
                            />
                            {bodyView === 'html' && (
                                <SegmentSwitch
                                    value={draft?.htmlMode || 'edit'}
                                    onChange={(value) => {
                                        setSourceRequested(value === 'edit')
                                        patchDraft({ htmlMode: value })
                                    }}
                                    options={[
                                        { value: 'edit', label: t('Edit') },
                                        { value: 'preview', label: t('Preview') },
                                    ]}
                                />
                            )}
                        </div>
                        {!linkedEditor && canSetSendOptions && (
                            <label>
                                <input type="checkbox" checked={draft?.requestReadReceipt === true}
                                    onChange={(event) => patchDraft({ requestReadReceipt: event.target.checked })} />
                                {t('Request read receipt')}
                            </label>
                        )}
                        {!linkedEditor && canSetSendOptions && (
                            <label>
                                <input type="checkbox" checked={draft?.requestDeliveryReceipt === true}
                                    onChange={(event) => patchDraft({ requestDeliveryReceipt: event.target.checked })} />
                                {t('Request delivery receipt')}
                            </label>
                        )}
                        <div className="cv-snippets">
                            <button type="button" disabled={sending} onClick={() => setStudioOpen(true)}>
                                {t('Snippets')}
                            </button>
                        </div>
                        {!!snippets.length && (
                            <div className="cv-snippets">
                                <select value="" aria-label={t('Insert snippet')} onChange={(event) => {
                                    const snippet = snippets.find((item) => String(item.id) === event.target.value)
                                    if (snippet) insertEntry(expandForRecipient(snippet))
                                }}>
                                    <option value="" disabled>{t('Insert snippet')}</option>
                                    {snippets.map((snippet) => <option key={snippet.id} value={snippet.id}>{snippet.name}</option>)}
                                </select>
                            </div>
                        )}
                        {accountId && <ComposeSnippets key={accountId} accountId={accountId} banks={banks}
                            onBanksChange={(banks) => setUpdatedBanks({ accountId, banks })} draft={draft} onError={setError} onApply={async (entry, kind) => {
                            const html = entry.htmlBody || seedHtmlFromPlainText(entry.plainBody || '')
                            if (kind === 'templates') {
                                if ((draft?.subject || draft?.plainBody || draft?.htmlBody) &&
                                    !await confirmDialog(t('Replace the subject and message body?'))) return
                                patchDraft({ subject: entry.subject, plainBody: entry.plainBody, htmlBody: html })
                            } else {
                                patchDraft({
                                    plainBody: [draft?.plainBody, entry.plainBody].filter(Boolean).join('\n\n'),
                                    htmlBody: (draft?.htmlBody || '') + html,
                                })
                            }
                        }} />}
                    </div>
                </details>
                <span className="cv-actions__spacer" />
                <button
                    type="button"
                    className="cv-discard-btn"
                    onClick={onDiscard}
                >
                    <ComposeIcon name="discard" /> {t(linkedTab ? 'Close linked tab' : linkedEditor ? 'Close linked window' : 'Discard')}
                </button>
                <div className={`cv-send-split${!linkedEditor && canSetSendOptions ? ' cv-send-split--later' : ''}`}>
                    <button
                        type="button"
                        className="cv-send-btn"
                        onClick={handleSend}
                        disabled={sendDisabled}
                        aria-keyshortcuts="Meta+Enter Control+Enter"
                    >
                        {sending ? <><ComposeIcon name="clock" /> {t('Sending...')}</>
                            : isBulkReplyMode
                                ? <><ComposeIcon name="reply" /> {t('Send replies ({{count}})', { count: bulkReplyCount })}</>
                                : isForwardMode
                                    ? <><ComposeIcon name="forward" /> {t('Forward')}</>
                                    : <><ComposeIcon name="send" /> {t(scheduleDate ? 'Schedule send' : 'Send')}</>}
                    </button>
                    {!linkedEditor && canSetSendOptions && (
                        <ComposeSendLater
                            scheduleDate={scheduleDate}
                            scheduledIso={draft?.scheduledSendAt}
                            onSchedule={(scheduledSendAt) => patchDraft({ scheduledSendAt })}
                        />
                    )}
                </div>
                <span className="cv-free-slots-status" role="status">{slotsStatus && t(slotsStatus)}</span>
            </div>
        </div>
    </>)
}
