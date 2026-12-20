import React, { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { assistWithLocalAi } from '../utils/localAiApi.js'
import './LocalAiPanel.css'

export function LocalAiError({ code }) {
    const { t } = useTranslation()
    if (!code) return null
    let message
    switch (code) {
        case 'invalid_endpoint':
            message = t('Enter an HTTP address for localhost or a loopback IP with an explicit port.')
            break
        case 'input_too_long':
            message = t('This email exceeds the Local AI limit of 24,000 characters.')
            break
        case 'model_unavailable':
            message = t('The selected model is unavailable. Load the models again in Settings.')
            break
        case 'timeout':
            message = t('The local AI server took too long to respond.')
            break
        case 'insert_failed':
            message = t('Could not open the reply composer.')
            break
        case 'save_failed':
            message = t('Could not save Local AI preferences.')
            break
        default:
            message = t('Could not get a response from the local AI server.')
    }
    return <p className="local-ai-error" role="alert">{message}</p>
}

function emailText(content) {
    if (content.plain_body?.trim()) return content.plain_body
    if (!content.html_body) return ''
    // A template keeps email markup inert, including images and iframes.
    const template = document.createElement('template')
    template.innerHTML = content.html_body
    template.content.querySelectorAll('script, style, noscript').forEach((element) => element.remove())
    template.content.querySelectorAll('br, p, div, li, tr, blockquote').forEach((element) => element.after('\n'))
    return template.content.textContent.trim()
}

export default function LocalAiPanel({ preferences, mail, content, onInsertReply }) {
    const { t, i18n } = useTranslation()
    const panelId = useId()
    const toneId = useId()
    const [open, setOpen] = useState(false)
    const [tone, setTone] = useState('professional')
    const [pending, setPending] = useState(false)
    const [inserting, setInserting] = useState(false)
    const [error, setError] = useState('')
    const [result, setResult] = useState(null)
    const requestRef = useRef(null)
    const insertionRef = useRef(false)

    useEffect(() => () => requestRef.current?.abort(), [])

    const toggle = () => {
        if (open) {
            requestRef.current?.abort()
            requestRef.current = null
            setPending(false)
            setResult(null)
            setError('')
        }
        setOpen(!open)
    }

    const runTask = async (task) => {
        if (requestRef.current || insertionRef.current) return
        const request = new AbortController()
        requestRef.current = request
        setPending(true)
        setError('')
        setResult(null)
        try {
            const language = i18n.resolvedLanguage || i18n.language || 'en'
            const data = await assistWithLocalAi({
                task,
                tone,
                subject: content.subject || mail.subject || '',
                sender: content.from_address || mail.address || '',
                body: emailText(content),
                language,
            }, { signal: request.signal })
            if (!request.signal.aborted) setResult(data)
        } catch (failure) {
            if (!request.signal.aborted) setError(failure.code || 'server_error')
        } finally {
            if (requestRef.current === request) {
                requestRef.current = null
                setPending(false)
            }
        }
    }

    const insertReply = async () => {
        if (insertionRef.current || requestRef.current || !result) return
        insertionRef.current = true
        setInserting(true)
        setError('')
        try {
            await onInsertReply(result.result)
        } catch {
            setError('insert_failed')
        } finally {
            insertionRef.current = false
            setInserting(false)
        }
    }

    const actionsDisabled = pending || inserting || !preferences.model
    return (
        <div className="local-ai-reader">
            <button
                type="button"
                className={`db-mail-action-btn db-mail-action-btn--text ${open ? 'is-active' : ''}`}
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                disabled={inserting}
                onClick={toggle}
            >
                {t('Local AI')}
            </button>
            {open && (
                <section className="local-ai-panel" id={panelId} aria-label={t('Local AI')} aria-busy={pending || inserting}>
                    <div className="local-ai-controls">
                        <button type="button" disabled={actionsDisabled} onClick={() => void runTask('summarize')}>{t('Summarize')}</button>
                        <button type="button" disabled={actionsDisabled} onClick={() => void runTask('action_items')}>{t('Action Items')}</button>
                        <label htmlFor={toneId}>{t('Reply tone')}</label>
                        <select id={toneId} value={tone} disabled={actionsDisabled} onChange={(event) => setTone(event.target.value)}>
                            <option value="concise">{t('Concise')}</option>
                            <option value="professional">{t('Professional')}</option>
                            <option value="friendly">{t('Friendly')}</option>
                        </select>
                        <button type="button" disabled={actionsDisabled} onClick={() => void runTask('draft_reply')}>{t('Draft Reply')}</button>
                    </div>
                    {!preferences.model && <p>{t('Load and select a model in Local AI settings.')}</p>}
                    {pending && <p role="status">{t('Waiting for the local AI model…')}</p>}
                    <LocalAiError code={error} />
                    {result && (
                        <>
                            <div className="local-ai-result" aria-live="polite">{result.result}</div>
                            {result.task === 'draft_reply' && (
                                <button type="button" disabled={pending || inserting} onClick={() => void insertReply()}>
                                    {t('Insert into reply')}
                                </button>
                            )}
                        </>
                    )}
                </section>
            )}
        </div>
    )
}
