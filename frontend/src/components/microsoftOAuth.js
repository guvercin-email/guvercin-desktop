import { apiFetch } from '../utils/api.js'
import { getAccountProvider, loadAccount } from './accountProvider.js'
import { waitUnlessAborted } from '../utils/waitUnlessAborted.js'

export async function runMicrosoftOAuth({
    t, signal, accountId, language, onAuthUrl, fetch = apiFetch, wait = waitUnlessAborted,
    timeout = 5 * 60 * 1000,
}) {
    const controller = new AbortController()
    const cancel = () => controller.abort(signal.reason)
    const timer = setTimeout(() => {
        controller.abort(new Error(t('Microsoft sign-in timed out. Please try again.')))
    }, timeout)
    const requestSignal = controller.signal
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()

    const failure = () => new Error(t('Microsoft sign-in failed. Please try again.'))
    const readOptions = { signal: requestSignal, cache: 'no-store' }

    const request = async (path, body) => {
        requestSignal.throwIfAborted()
        const response = await fetch(`/api/oauth/microsoft/${path}`, body ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: requestSignal,
        } : readOptions)
        const data = await response.json().catch(() => ({}))
        requestSignal.throwIfAborted()
        if (!response.ok || data?.status === 'error') {
            throw new Error(data?.error || data?.message || t('Microsoft sign-in failed. Please try again.'))
        }
        return data
    }

    try {
        const status = await request('status')
        if (status?.configured === false) throw new Error(t('Microsoft sign-in is not available yet.'))
        if (status?.configured !== true) throw failure()

        const flow = await request('start', {})
        const authUrl = typeof flow?.auth_url === 'string' && URL.canParse(flow.auth_url) ? new URL(flow.auth_url) : null
        const isDemoUrl = import.meta.env?.MODE === 'demo' && authUrl?.protocol === 'http:'
            && authUrl.origin === window.location.origin
        if (typeof flow?.flow_id !== 'string' || !flow.flow_id || authUrl?.username || authUrl?.password
            || (authUrl?.protocol !== 'https:' && !isDemoUrl)) {
            throw failure()
        }
        onAuthUrl(flow.auth_url)

        while (await wait(1500, requestSignal)) {
            const result = await request(`poll/${encodeURIComponent(flow.flow_id)}`)
            if (result?.status === 'pending') continue
            if (result?.status !== 'ready') throw failure()

            const body = { flow_id: flow.flow_id, ...(language ? { language } : {}) }
            if (accountId != null) {
                const existing = await loadAccount(accountId, readOptions, fetch)
                // Completion upserts by email. Match the stored address exactly,
                // including case, before the backend can write a different row.
                const email = typeof result.email === 'string' ? result.email.trim() : ''
                if (getAccountProvider(existing) !== 'microsoft' || !email
                    || email !== existing.email_address) throw failure()
                const response = await fetch(`/api/offline/${encodeURIComponent(accountId)}/config`, readOptions)
                if (!response.ok) throw failure()
                const offline = await response.json()
                if (typeof offline?.enabled !== 'boolean' || !Array.isArray(offline.download_rules)
                    || typeof offline.initial_sync_policy?.mode !== 'string'
                    || typeof offline.cache_raw_rfc822 !== 'boolean') throw failure()
                Object.assign(body, {
                    account_id: accountId,
                    language: existing.language,
                    theme: existing.theme,
                    font: existing.font,
                    offline,
                })
            }
            const account = await request('complete', body)
            if (!account?.account_id || (accountId != null && String(account.account_id) !== String(accountId))) {
                throw failure()
            }
            return account
        }
    } catch (error) {
        if (requestSignal.aborted) throw requestSignal.reason
        throw error
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
    throw requestSignal.reason ?? failure()
}
