import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getActiveAccountSessionId } from '../utils/accountStorage.js'
import { apiFetch, apiReady, apiUrl } from '../utils/api.js'
import { assistWithLocalAi, getLocalAiPreferences } from '../utils/localAiApi.js'
import LocalAiV2Actions from './LocalAiV2Actions.jsx'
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
        case 'source_not_cached':
            message = t('Message not downloaded for offline use.')
            break
        case 'source_unavailable':
            message = t('Message source could not be loaded.')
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

function selectedMessageIdentity(mail, content) {
    const accountId = Number(getActiveAccountSessionId() ?? localStorage.getItem('current_account_id'))
    const uid = String(mail?.id ?? '')
    const mailbox = mail?.mailbox
    if (!Number.isSafeInteger(accountId) || accountId <= 0 || !/^\d+$/.test(uid) || Number(uid) <= 0 || Number(uid) > 0xffffffff
        || typeof mailbox !== 'string' || !mailbox.trim() || String(content.id) !== uid) return null
    const uidValidity = Number(content.uid_validity ?? mail.uid_validity)
    return {
        account_id: accountId,
        mailbox,
        uid,
        ...(uidValidity > 0 && uidValidity <= 0xffffffff && Number.isInteger(uidValidity) && { uid_validity: uidValidity }),
    }
}

async function summarizeSelectedMessage(payload, identity, signal) {
    const path = '/api/local-ai/assist'
    const startupError = await apiReady
    signal.throwIfAborted()
    if (startupError) throw startupError
    const { enabled, endpoint_url, provider, model } = getLocalAiPreferences()
    const url = new URL(apiUrl(path))
    if (!enabled || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        throw new Error('server_error')
    }
    const response = await apiFetch(path, {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ endpoint_url: endpoint_url.trim(), provider, model, ...payload, ...identity }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || data?.task !== payload.task || typeof data.result !== 'string' || !data.result.trim()) {
        throw Object.assign(new Error('Local AI request failed'), {
            code: response.ok ? 'server_error' : data?.code || (response.status === 413 ? 'input_too_long' : 'server_error'),
        })
    }
    return data
}

export default function LocalAiPanel({ preferences, mail, content, onInsertReply, onCreateTask, onCreateEvent }) {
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

    const cancelRequest = useCallback(() => {
        requestRef.current?.abort()
        requestRef.current = null
        setPending(false)
    }, [])

    const closePanel = useCallback(() => {
        cancelRequest()
        setOpen(false)
        setResult(null)
        setError('')
    }, [cancelRequest])

    useEffect(() => {
        window.addEventListener('guvercin-account-session-changed', closePanel)
        return () => {
            window.removeEventListener('guvercin-account-session-changed', closePanel)
            requestRef.current?.abort()
            requestRef.current = null
        }
    }, [closePanel])

    const toggle = () => {
        if (open) closePanel()
        else setOpen(true)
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
            const payload = { task, tone, language }
            const identity = task === 'summarize' ? selectedMessageIdentity(mail, content) : null
            const data = identity
                ? await summarizeSelectedMessage(payload, identity, request.signal)
                : await assistWithLocalAi({
                    ...payload,
                    subject: content.subject || mail?.subject || '',
                    sender: content.from_address || mail?.address || '',
                    body: emailText(content),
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
    // The cited actions need Ollama. They replace the plain action item list.
    const citedActions = preferences.provider === 'ollama' && Boolean(preferences.model)
    const messageText = useMemo(() => open && citedActions ? emailText(content) : '', [open, citedActions, content])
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
                <section className="local-ai-panel" id={panelId} aria-label={t('Local AI')}>
                    <div className="local-ai-controls">
                        <button type="button" disabled={actionsDisabled} onClick={() => void runTask('summarize')}>{t('Summarize')}</button>
                        {!citedActions && (
                            <button type="button" disabled={actionsDisabled} onClick={() => void runTask('action_items')}>{t('Action Items')}</button>
                        )}
                        <label htmlFor={toneId}>{t('Reply tone')}</label>
                        <select id={toneId} value={tone} disabled={actionsDisabled} onChange={(event) => setTone(event.target.value)}>
                            <option value="concise">{t('Concise')}</option>
                            <option value="professional">{t('Professional')}</option>
                            <option value="friendly">{t('Friendly')}</option>
                        </select>
                        <button type="button" disabled={actionsDisabled} onClick={() => void runTask('draft_reply')}>{t('Draft Reply')}</button>
                    </div>
                    {!preferences.model && <p>{t('Load and select a model in Local AI settings.')}</p>}
                    <div className="local-ai-progress" hidden={!pending}>
                        <span className="local-ai-progress__spinner" aria-hidden="true" />
                        <p role="status">{pending && t('Running the local model. This can take a few minutes on a CPU.')}</p>
                        <button type="button" onClick={cancelRequest}>{t('Stop')}</button>
                    </div>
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
                    {citedActions && (
                        <LocalAiV2Actions
                            messageId={content.id}
                            text={messageText}
                            draft={result?.task === 'draft_reply' ? result.result : ''}
                            onCreateTask={onCreateTask}
                            onCreateEvent={onCreateEvent}
                            onApplyRewrite={onInsertReply}
                        />
                    )}
                </section>
            )}
        </div>
    )
}
