import { apiFetch } from './api.js'
import { fetchMessagePage, MAX_PAGE_SIZE } from './listApi.js'
import { dedupeMailboxes, mailboxIdentity } from './mailIdentity.js'
import { folderKind } from './threadApi.js'

/**
 * Every cached message header of one account, read page by page from this
 * device. Each row gets its mailbox and, for drafts, the role that keeps it
 * out of an archive plan. Bodies are never loaded.
 */
export async function loadLocalMailHeaders(accountId, signal) {
    const response = await apiFetch(`/api/offline/${encodeURIComponent(accountId)}/local-mailboxes`, { cache: 'no-store', signal })
    if (!response.ok) throw new Error('Cannot read local folders')
    const { mailboxes, roles, noselect = [] } = await response.json()
    if (!Array.isArray(mailboxes)) throw new Error('Invalid local folders')
    const messages = []
    for (const mailbox of dedupeMailboxes(mailboxes)) {
        if (noselect.includes(mailbox)) continue
        const role = folderKind(mailbox, roles) === 'drafts' ? 'drafts' : undefined
        let cursor = null
        do {
            signal?.throwIfAborted()
            const { rows, nextCursor, hasMore } = await fetchMessagePage(accountId, {
                mailbox, cursor, limit: MAX_PAGE_SIZE, includeTotal: false, signal,
            })
            // Virtual folders list messages that live in another folder.
            for (const row of rows) {
                if (row.mailbox && mailboxIdentity(row.mailbox) !== mailboxIdentity(mailbox)) continue
                messages.push({ ...row, mailbox, role })
            }
            if (!hasMore) break
            if (!nextCursor || (cursor && nextCursor.cursor_ts === cursor.cursor_ts && nextCursor.cursor_uid === cursor.cursor_uid)) {
                throw new Error('Invalid local mail cursor')
            }
            cursor = nextCursor
        } while (cursor)
    }
    return messages
}
