// Client for sender identities, templates and signatures
// (see rust-backend/src/identity_routes.rs).

import { apiFetch } from './api.js'

async function request(path, { method = 'GET', body } = {}) {
    const response = await apiFetch(path, {
        method,
        cache: 'no-store',
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || `Request failed (${response.status})`)
    }
    return response.json()
}

export function resource(name) {
    const path = (accountId, id) => `/api/${name}/${accountId}${id === undefined ? '' : `/${encodeURIComponent(id)}`}`
    return {
        list: (accountId) => request(path(accountId)),
        create: (accountId, body) => request(path(accountId), { method: 'POST', body }),
        // Replaces the whole record, so pass every field.
        update: (accountId, id, body) => request(path(accountId, id), { method: 'PUT', body }),
        remove: (accountId, id) => request(path(accountId, id), { method: 'DELETE' }),
    }
}

// Identity: { address, display_name, reply_to, signature_id, is_default }
export const {
    list: listIdentities,
    create: createIdentity,
    update: updateIdentity,
    remove: deleteIdentity,
} = resource('identities')

// Snippet: { kind: 'template' | 'signature', name, subject, html, plain, shortcut }
export const {
    list: listSnippets,
    create: createSnippet,
    update: updateSnippet,
    remove: deleteSnippet,
} = resource('snippets')

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

// Fills {name}, {date} and {email}. A placeholder without a value is left in
// place so that it stays visible to the writer. Pass { html: true } when the
// text is HTML, to escape the values.
export function expandSnippetVariables(text, vars = {}, { html = false } = {}) {
    return String(text ?? '').replace(/\{(name|date|email)\}/g, (placeholder, key) => {
        if (vars[key] === undefined || vars[key] === null) return placeholder
        const value = String(vars[key])
        return html ? value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]) : value
    })
}
