import { mailboxIdentity } from './mailIdentity.js'

// Refreshes the sidebar counts, and the folder on screen when a mutation
// touched it, as soon as a mail action has been queued, instead of waiting
// for the next auto-refresh tick.
//
// The backend hides a pending move or delete from its source folder at once,
// but the message only reaches its destination folder after the queue has
// been flushed to the server, so everything is refreshed a second time once
// the flushes that were in flight have settled.
export function refreshAfterMailMutation({
    accountId,
    currentAccountId,
    mailboxes = [],
    pendingFlushes = [],
    fetchCounts,
    selectedFolder,
    isSearching,
    reloadFolder,
}) {
    const touched = new Set(mailboxes.filter(Boolean).map(mailboxIdentity))
    const refresh = () => {
        if (String(currentAccountId() ?? '') !== String(accountId ?? '')) return
        void fetchCounts()
        const folder = selectedFolder()
        if (folder && !isSearching() && touched.has(mailboxIdentity(folder))) void reloadFolder(folder)
    }
    refresh()
    const flushes = [...pendingFlushes]
    if (flushes.length === 0) return Promise.resolve()
    return Promise.allSettled(flushes).then(refresh)
}
