// The quick unread filter (Ctrl/Cmd+Shift+U): the first press shows only
// unread messages, the second returns to the filter that was active before.
// Pure, so MailSection keeps the state and the rules stay testable.
//
// `memory` is what the first press remembers: the list context it happened in
// and the filter it replaced. A press in another context (account, mailbox or
// list mode changed) never restores a filter chosen somewhere else.

const contextOf = ({ accountId = null, folder = '', listMode = '' } = {}) => ({
    accountId: accountId ?? null,
    folder: `${folder || 'INBOX'}`,
    listMode: `${listMode || ''}`,
})

export function sameUnreadToggleContext(memory, context) {
    if (!memory) return false
    const a = contextOf(memory)
    const b = contextOf(context)
    return a.accountId === b.accountId && a.folder === b.folder && a.listMode === b.listMode
}

/**
 * Next state after a press of the quick unread toggle.
 * Returns `{ filter, memory }`: the filter to show and what to remember.
 */
export function toggleUnreadFilter({ activeFilter = 'all', memory = null, context = {} } = {}) {
    if (activeFilter === 'unread') {
        const previous = sameUnreadToggleContext(memory, context) ? memory.previous : 'all'
        return { filter: previous && previous !== 'unread' ? previous : 'all', memory: null }
    }
    return {
        filter: 'unread',
        memory: { ...contextOf(context), previous: activeFilter || 'all' },
    }
}

/**
 * What the "nothing matches" empty state offers to undo, given the current
 * filter, category and toggle memory. `null` when nothing narrows the list.
 * `kind: 'filter'` sets `filter`; `kind: 'category'` returns to all categories.
 */
export function emptyListReset({ activeFilter = 'all', activeCategory = 'all', memory = null, context = {} } = {}) {
    if (activeFilter && activeFilter !== 'all') {
        const restore = activeFilter === 'unread' && sameUnreadToggleContext(memory, context)
            && memory.previous && memory.previous !== 'unread'
            ? memory.previous
            : 'all'
        return { kind: 'filter', filter: restore }
    }
    if (activeCategory && activeCategory !== 'all') return { kind: 'category', filter: 'all' }
    return null
}
