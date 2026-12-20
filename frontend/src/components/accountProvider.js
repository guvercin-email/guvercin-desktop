import { apiFetch } from '../utils/api.js'

export function getAccountProvider(account) {
    return String(account?.oauth_provider || account?.provider_type || '').toLowerCase()
}

export function isOAuthAccount(account) {
    const provider = getAccountProvider(account)
    return provider === 'gmail' || provider === 'microsoft'
}

export async function loadAccountProvider(accountId, options) {
    const response = await apiFetch('/api/auth/accounts', options)
    if (!response.ok) throw new Error('Failed to load account provider')
    const { accounts } = await response.json()
    const account = accounts?.find((entry) => String(entry.account_id) === String(accountId))
    if (!account) throw new Error('Account not found')
    return getAccountProvider(account)
}

export async function loadGoogleSyncAccess(accountId, probe) {
    const isGmail = await loadAccountProvider(accountId).then((provider) => provider === 'gmail')
    return isGmail ? probe(accountId) : { gmail: false, granted: false }
}
