import { useMemo, useSyncExternalStore } from 'react'
import { apiFetch, apiReady, apiUrl } from './api.js'

const PREFERENCES_KEY = 'guvercin.localAi'
const PREFERENCES_EVENT = 'guvercin:local-ai-preferences'
const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434'
const BACKEND_PATH = '/api/local-ai/'
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/

function readPreferencesSnapshot() {
    try {
        return globalThis.localStorage?.getItem(PREFERENCES_KEY) ?? null
    } catch {
        return null
    }
}

function parsePreferences(snapshot) {
    let stored
    try {
        stored = JSON.parse(snapshot)
    } catch {
        stored = null
    }
    return {
        enabled: stored?.enabled === true,
        endpoint_url: typeof stored?.endpoint_url === 'string' ? stored.endpoint_url : DEFAULT_ENDPOINT,
        provider: stored?.provider === 'openai_compat' ? 'openai_compat' : 'ollama',
        model: typeof stored?.model === 'string' ? stored.model : '',
    }
}

export function getLocalAiPreferences() {
    return parsePreferences(readPreferencesSnapshot())
}

export function saveLocalAiPreferences(changes) {
    const previous = getLocalAiPreferences()
    const next = { ...previous, ...changes }
    if (next.endpoint_url !== previous.endpoint_url || next.provider !== previous.provider) {
        next.model = ''
    }
    globalThis.localStorage.setItem(PREFERENCES_KEY, JSON.stringify(next))
    globalThis.window?.dispatchEvent(new Event(PREFERENCES_EVENT))
}

function subscribe(listener) {
    window.addEventListener(PREFERENCES_EVENT, listener)
    window.addEventListener('storage', listener)
    return () => {
        window.removeEventListener(PREFERENCES_EVENT, listener)
        window.removeEventListener('storage', listener)
    }
}

export function useLocalAiPreferences() {
    const snapshot = useSyncExternalStore(subscribe, readPreferencesSnapshot, () => null)
    return useMemo(() => parsePreferences(snapshot), [snapshot])
}

function localAiError(code) {
    return Object.assign(new Error(code), { code })
}

async function request(action, payload, { signal } = {}) {
    if (!getLocalAiPreferences().enabled) throw localAiError('disabled')
    const startupError = await apiReady
    if (startupError) throw startupError
    const { enabled, endpoint_url, provider, model } = getLocalAiPreferences()
    if (!enabled) throw localAiError('disabled')

    const path = BACKEND_PATH + action
    if (!LOOPBACK_ORIGIN.test(new URL(apiUrl(path)).origin)) throw localAiError('server_error')
    const response = await apiFetch(path, {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ endpoint_url: endpoint_url.trim(), provider, ...(payload && { ...payload, model }) }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) {
        throw localAiError(data?.code || (response.status === 413 ? 'input_too_long' : 'server_error'))
    }
    return data
}

export async function loadLocalAiModels(options) {
    const data = await request('models', null, options)
    if (!Array.isArray(data?.models)) throw localAiError('server_error')
    return data.models
}

export async function assistWithLocalAi({ task, tone, subject, sender, body, language }, options) {
    const data = await request('assist', { task, tone, subject, sender, body, language }, options)
    if (typeof data?.result !== 'string' || !data.result.trim() || data.task !== task) {
        throw localAiError('server_error')
    }
    return data
}
