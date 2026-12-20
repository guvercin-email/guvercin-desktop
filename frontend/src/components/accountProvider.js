import { apiFetch } from '../utils/api.js'

export function getAccountProvider(account) {
    const oauthProvider = String(account?.oauth_provider ?? '').trim().toLowerCase()
    return oauthProvider || String(account?.provider_type ?? '').trim().toLowerCase()
}

export function isOAuthAccount(account) {
    const provider = getAccountProvider(account)
    return provider === 'gmail' || provider === 'microsoft'
}

export async function loadAccount(accountId, options, fetch = apiFetch) {
    const response = await fetch('/api/auth/accounts', options)
    if (!response.ok) throw new Error('Failed to load account provider')
    const { accounts } = await response.json()
    const account = Array.isArray(accounts) && accounts.find((entry) => String(entry?.account_id) === String(accountId))
    if (!account) throw new Error('Account not found')
    return account
}

export async function loadAccountProvider(accountId, options) {
    return getAccountProvider(await loadAccount(accountId, options))
}

export async function loadGoogleSyncAccess(accountId, probe, options) {
    const provider = await loadAccountProvider(accountId, options)
    options?.signal?.throwIfAborted()
    if (provider !== 'gmail') return { gmail: false, granted: false }
    const access = await (options ? probe(accountId, options) : probe(accountId))
    return { ...access, gmail: true }
}
