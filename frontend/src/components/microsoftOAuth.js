import { apiFetch } from '../utils/api.js'
import { waitUnlessAborted } from '../utils/waitUnlessAborted.js'

export async function runMicrosoftOAuth({
    t, signal, accountId, onAuthUrl, fetch = apiFetch, wait = waitUnlessAborted,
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

    const request = async (path, body) => {
        requestSignal.throwIfAborted()
        const response = await fetch(`/api/oauth/microsoft/${path}`, body ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: requestSignal,
        } : { signal: requestSignal, cache: 'no-store' })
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
        if (status?.configured !== true) throw new Error(t('Microsoft sign-in failed. Please try again.'))

        const flow = await request('start', {})
        const authUrl = URL.canParse(flow?.auth_url) ? new URL(flow.auth_url) : null
        const isDemoUrl = import.meta.env?.MODE === 'demo' && authUrl?.origin === window.location.origin
        if (!flow?.flow_id || (authUrl?.protocol !== 'https:' && !isDemoUrl)) {
            throw new Error(t('Microsoft sign-in failed. Please try again.'))
        }
        onAuthUrl(flow.auth_url)

        while (await wait(1500, requestSignal)) {
            const result = await request(`poll/${encodeURIComponent(flow.flow_id)}`)
            if (result?.status === 'pending') continue
            if (result?.status !== 'ready') throw new Error(t('Microsoft sign-in failed. Please try again.'))

            const account = await request('complete', {
                flow_id: flow.flow_id,
                ...(accountId != null ? { account_id: accountId } : {}),
            })
            if (!account?.account_id) throw new Error(t('Microsoft sign-in failed. Please try again.'))
            return account
        }
    } catch (error) {
        if (requestSignal.aborted) throw requestSignal.reason
        throw error
    } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
    throw requestSignal.reason
}
