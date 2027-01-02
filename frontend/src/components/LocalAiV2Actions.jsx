import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocalAiPreferences } from '../utils/localAiApi.js'
import { localAiV2ConfigError, runLocalAiV2 } from '../utils/localAiV2.js'
import './LocalAiV2Actions.css'

function ActionButton({ label, success, description, onApply, value }) {
    const { t } = useTranslation()
    const locked = useRef(false)
    const [state, setState] = useState('idle')
    if (!onApply) return null

    async function apply() {
        if (locked.current) return
        locked.current = true
        setState('saving')
        try {
            // false means the suggestion was only handed to an editor, not saved.
            const saved = await onApply(value)
            locked.current = saved !== false
            setState(locked.current ? 'done' : 'idle')
        } catch {
            locked.current = false
            setState('error')
        }
    }

    return (
        <>
            <button type="button" aria-describedby={description} aria-busy={state === 'saving'}
                disabled={state === 'saving' || state === 'done'} onClick={apply}>
                {state === 'done' ? success : label}
            </button>
            {state === 'error' && <p role="alert">{t('Something went wrong. Please try again.')}</p>}
        </>
    )
}

function Results({ result, onCreateTask, onCreateEvent, onApplyRewrite }) {
    const { t } = useTranslation()
    const id = useId()
    switch (result.action) {
        case 'extract_actions':
            if (!result.tasks.length) return <p>{t('No action items found.')}</p>
            return (
                <ul className="lai-v2__cards">
                    {result.tasks.map((task, index) => (
                        <li key={index}>
                            <strong id={`${id}-${index}`} dir="auto">{task.title}</strong>
                            {task.assignee_hint && <p>{t('Assignee')} · <bdi>{task.assignee_hint}</bdi></p>}
                            {task.due_hint && <p>{t('Due date')} · <bdi>{task.due_hint}</bdi></p>}
                            <blockquote dir="auto">{task.quote_snippet}</blockquote>
                            <ActionButton description={`${id}-${index}`} onApply={onCreateTask} value={task}
                                label={t('Add to Todo')} success={t('Task added')} />
                        </li>
                    ))}
                </ul>
            )
        case 'extract_meeting':
            if (!result.proposals.length) return <p>{t('No proposed meetings found.')}</p>
            return (
                <ul className="lai-v2__cards">
                    {result.proposals.map((event, index) => (
                        <li key={index}>
                            <div id={`${id}-${index}`}>
                                <strong dir="auto">{event.title}</strong>
                                <p><bdi>{event.date_hint || t('Time not specified')}</bdi>
                                    {event.duration_minutes && <> · {t('{{minutes}} min', { minutes: event.duration_minutes })}</>}
                                </p>
                            </div>
                            {event.participants.length > 0 && <p dir="auto">{event.participants.join(', ')}</p>}
                            <ActionButton description={`${id}-${index}`} onApply={onCreateEvent} value={event}
                                label={t('Add to Calendar')} success={t('Event added')} />
                        </li>
                    ))}
                </ul>
            )
        case 'cited_summary':
            return (
                <>
                    {result.bullets.length ? (
                        <ul className="lai-v2__bullets">
                            {result.bullets.map((bullet, index) => (
                                <li key={index}>
                                    <p dir="auto">{bullet.text}</p>
                                    <blockquote dir="auto">{bullet.quote_snippet}</blockquote>
                                    <small>{t('Message {{number}}', { number: bullet.message_index + 1 })}</small>
                                </li>
                            ))}
                        </ul>
                    ) : <p>{t('No cited summary available.')}</p>}
                    {result.missing_context_note && <p dir="auto">{result.missing_context_note}</p>}
                </>
            )
        case 'tone_polish':
            return (
                <div className="lai-v2__rewrite">
                    <p dir="auto">{result.text}</p>
                    <ActionButton onApply={onApplyRewrite} value={result.text}
                        label={t('Apply rewrite')} success={t('Rewrite applied')} />
                </div>
            )
    }
}

function errorMessage(code, t) {
    switch (code) {
        case 'disabled': return t('Enable Local AI and select Ollama in Settings.')
        case 'invalid_endpoint': return t('Enter an HTTP address for localhost or a loopback IP with an explicit port.')
        case 'invalid_model': return t('Load and select a model in Local AI settings.')
        case 'input_too_long': return t('Local AI accepts up to 16 KiB of text.')
        case 'invalid_input': return t('Please check the entered information and try again.')
        case 'invalid_response': return t('Could not verify the local model response.')
        case 'timeout': return t('The local AI server took too long to respond.')
        default: return t('Could not get a response from the local AI server.')
    }
}

// text is the selected plain-text message. A chronological thread overrides it
// for summaries only. Pass a separate plain-text draft in a reply composer.
// Creation callbacks receive the displayed suggestion, including original hints.
export default function LocalAiV2Actions({
    messageId, text = '', thread, draft = text, demo = false,
    onCreateTask, onCreateEvent, onApplyRewrite,
}) {
    const { t } = useTranslation()
    const preferences = useLocalAiPreferences()
    const demoMode = import.meta.env.MODE === 'demo' || demo
    const configError = !demoMode && localAiV2ConfigError(preferences)
    const [tone, setTone] = useState('concise')
    const [phase, setPhase] = useState('idle')
    const pending = phase !== 'idle'
    const [result, setResult] = useState(null)
    const [error, setError] = useState('')
    const request = useRef(null)
    const cancelButton = useRef(null)
    const trigger = useRef(null)

    useLayoutEffect(() => {
        function reset() {
            request.current?.abort()
            request.current = null
            trigger.current = null
            setPhase('idle')
            setResult(null)
            setError('')
        }
        reset()
        window.addEventListener('guvercin-account-session-changed', reset)
        return () => {
            window.removeEventListener('guvercin-account-session-changed', reset)
            request.current?.abort()
        }
    }, [messageId, text, thread, draft, demoMode, preferences])

    useLayoutEffect(() => {
        if (pending) cancelButton.current?.focus()
        else {
            trigger.current?.focus()
            trigger.current = null
        }
    }, [pending])

    function stop() {
        request.current?.abort()
        request.current = null
        setPhase('idle')
    }

    async function run(action, button) {
        if (request.current || configError) return
        const controller = new AbortController()
        request.current = controller
        trigger.current = button
        setPhase('waiting')
        setError('')
        setResult(null)
        try {
            const data = await runLocalAiV2(
                { action, text: action === 'tone_polish' ? draft : text, thread, tone },
                { preferences, signal: controller.signal, demo: demoMode, onStart: () => setPhase('streaming') },
            )
            if (!controller.signal.aborted) setResult(data)
        } catch (failure) {
            if (!controller.signal.aborted) setError(failure.name === 'TimeoutError' ? 'timeout' : failure.code || 'server_error')
        } finally {
            if (request.current === controller) {
                request.current = null
                if (document.activeElement !== cancelButton.current) trigger.current = null
                setPhase('idle')
            }
        }
    }

    function pill(action, label, available) {
        return (
            <button type="button" disabled={pending || Boolean(configError) || !available}
                onClick={event => run(action, event.currentTarget)}>
                {label}
            </button>
        )
    }

    return (
        <section className="lai-v2" aria-label={t('Local AI')} onKeyDown={event => {
            if (event.key === 'Escape' && pending) {
                event.preventDefault()
                event.stopPropagation()
                stop()
            }
        }}>
            <div className="lai-v2__bar">
                {pill('extract_actions', t('Action Items'), text.trim())}
                {pill('extract_meeting', t('Find meeting times'), text.trim())}
                {pill('cited_summary', t('Cited summary'), thread ? thread.length : text.trim())}
                <label>
                    {t('Reply tone')}
                    <select value={tone} disabled={pending || Boolean(configError)} onChange={event => {
                        setTone(event.target.value)
                        if (result?.action === 'tone_polish') setResult(null)
                    }}>
                        <option value="concise">{t('Concise')}</option>
                        <option value="formal">{t('Formal')}</option>
                        <option value="friendly">{t('Friendly')}</option>
                        <option value="direct">{t('Direct')}</option>
                    </select>
                </label>
                {pill('tone_polish', t('Polish tone'), draft.trim())}
            </div>
            {configError && <p>{errorMessage(configError, t)}</p>}
            {pending && (
                <div className="lai-v2__progress">
                    <span role="status">{phase === 'streaming'
                        ? t('Running the local model. This can take a few minutes on a CPU.')
                        : t('Waiting for the local AI model…')}</span>
                    <button type="button" ref={cancelButton} onClick={stop}>{t('Cancel')}</button>
                </div>
            )}
            {error && <p role="alert">{errorMessage(error, t)}</p>}
            <div aria-live="polite" aria-busy={pending} className="lai-v2__results">
                {result && <Results result={result} onCreateTask={onCreateTask}
                    onCreateEvent={onCreateEvent} onApplyRewrite={onApplyRewrite} />}
            </div>
            <footer>
                <strong>{demoMode ? t('Demo mode') : t('Localhost only')}</strong>
                {t('Runs locally via Ollama. No email text leaves your device.')}
            </footer>
        </section>
    )
}
