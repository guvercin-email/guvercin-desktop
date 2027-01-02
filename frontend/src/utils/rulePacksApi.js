// Loads and stores what a rule pack carries: one account's rules and snippets
// (see rust-backend/src/rules_engine.rs and identity_routes.rs).

import { createSnippet, deleteSnippet, listSnippets, resource } from './identitiesApi.js'

const rulesApi = resource('rules')

export async function loadPackRecords(accountId) {
    const [rules, snippets] = await Promise.all([rulesApi.list(accountId), listSnippets(accountId)])
    return { rules, snippets }
}

/**
 * Stores a validated pack. The backend takes one record at a time, so when one
 * is refused, those already stored are removed again and the error is rethrown.
 * Rules are always stored paused, whatever the pack says.
 */
export async function importPack(accountId, { rules, snippets }) {
    const undo = []
    try {
        // Snippets first: only their names and shortcuts can clash.
        for (const snippet of snippets) {
            const { id } = await createSnippet(accountId, snippet)
            undo.push(() => deleteSnippet(accountId, id))
        }
        for (const rule of rules) {
            const { id } = await rulesApi.create(accountId, { ...rule, enabled: false })
            undo.push(() => rulesApi.remove(accountId, id))
        }
    } catch (error) {
        for (const result of await Promise.allSettled(undo.map((remove) => remove()))) {
            if (result.status === 'rejected') console.error('Could not undo part of a pack import:', result.reason)
        }
        throw error
    }
}
