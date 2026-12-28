// Client and view helpers for cross-folder conversation threads
// (see rust-backend/src/thread_routes.rs).

import { apiFetch } from './api.js'

export function threadByMessagePath(accountId, { mailbox, uid }) {
    const params = new URLSearchParams({ mailbox: String(mailbox ?? ''), uid: String(uid ?? '') })
    return `/api/offline/${encodeURIComponent(accountId)}/threads/by-message?${params}`
}

export async function fetchThreadByMessage(accountId, { mailbox, uid }, { signal } = {}) {
    if (accountId === undefined || accountId === null || accountId === '') {
        throw new Error('An account is required')
    }
    if (!mailbox || uid === undefined || uid === null || uid === '') {
        throw new Error('A mailbox and uid are required')
    }
    const response = await apiFetch(threadByMessagePath(accountId, { mailbox, uid }), {
        cache: 'no-store',
        signal,
    })
    if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.message || `Request failed (${response.status})`)
    }
    return normalizeThread(await response.json())
}

const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value))

export function normalizeThreadMessage(raw = {}) {
    const from = raw.from && typeof raw.from === 'object' ? raw.from : {}
    const mailbox = text(raw.mailbox)
    const uidValidity = raw.uid_validity ?? raw.uidValidity
    const dateMs = raw.date_ms ?? raw.dateMs
    const folders = Array.isArray(raw.folders) && raw.folders.length > 0
        ? raw.folders.map(text).filter(Boolean)
        : [mailbox].filter(Boolean)
    return {
        mailbox,
        uid: text(raw.uid),
        uidValidity: Number.isFinite(uidValidity) ? uidValidity : null,
        messageId: text(raw.message_id ?? raw.messageId),
        subject: text(raw.subject),
        from: { name: text(from.name), address: text(from.address) },
        to: text(raw.to),
        date: text(raw.date),
        dateMs: Number.isFinite(dateMs) && Math.abs(dateMs) <= 8.64e15 ? dateMs : 0,
        snippet: text(raw.snippet),
        isSent: Boolean(raw.is_sent ?? raw.isSent),
        isUnread: Boolean(raw.is_unread ?? raw.isUnread),
        hasAttachments: Boolean(raw.has_attachments ?? raw.hasAttachments),
        isAnchor: Boolean(raw.is_anchor ?? raw.isAnchor),
        folders,
        matchedBy: text(raw.matched_by ?? raw.matchedBy) || 'references',
    }
}

export function normalizeThread(raw = {}) {
    const messages = (Array.isArray(raw?.messages) ? raw.messages : [])
        .map(normalizeThreadMessage)
        .sort((a, b) => a.dateMs - b.dateMs)
    const anchor = raw?.anchor && typeof raw.anchor === 'object' ? raw.anchor : {}
    return {
        anchor: { mailbox: text(anchor.mailbox), uid: text(anchor.uid) },
        subject: text(raw?.subject) || messages.find((m) => m.isAnchor)?.subject || messages[0]?.subject || '',
        messages,
        folders: Array.isArray(raw?.folders) ? raw.folders.map(text).filter(Boolean) : [],
        truncated: Boolean(raw?.truncated),
    }
}

export function threadMessageKey(message) {
    return `${message?.mailbox ?? ''}\u0000${message?.uid ?? ''}`
}

const FOLDER_NAME_KINDS = [
    ['inbox', ['inbox', 'gelen kutusu']],
    ['sent', ['sent', 'sent items', 'sent messages', 'sent mail', 'gönderilmiş', 'gönderilen',
        'gönderilmiş öğeler', 'gönderilenler']],
    ['drafts', ['drafts', 'draft', 'taslaklar']],
    ['archive', ['archive', 'archives', 'arşiv', 'all mail', 'tüm postalar']],
    ['trash', ['trash', 'bin', 'deleted', 'deleted items', 'deleted messages', 'çöp kutusu', 'çöp']],
    ['spam', ['spam', 'junk', 'junk e-mail', 'junk email', 'istenmeyen', 'gereksiz']],
]

const ROLE_KINDS = { inbox: 'inbox', sent: 'sent', drafts: 'drafts', archive: 'archive', all: 'archive', trash: 'trash', junk: 'spam', spam: 'spam' }

export function folderLeaf(mailbox) {
    const name = text(mailbox).trim()
    const parts = name.split(/[/.]/).filter(Boolean)
    return parts.length > 0 ? parts[parts.length - 1] : name
}

// Classifies a mailbox for its pill badge: SPECIAL-USE role first (from the
// `roles` map the mailbox list endpoint returns), then well-known names.
export function folderKind(mailbox, roles = {}) {
    const role = roles?.[mailbox]
    if (role && ROLE_KINDS[role]) return ROLE_KINDS[role]
    if (text(mailbox).toUpperCase() === 'INBOX') return 'inbox'
    const leaf = folderLeaf(mailbox).toLowerCase().replace(/\u0307/g, '')
    for (const [kind, names] of FOLDER_NAME_KINDS) {
        if (names.includes(leaf)) return kind
    }
    return 'folder'
}

const KIND_LABELS = {
    inbox: 'Inbox',
    sent: 'Sent',
    drafts: 'Drafts',
    archive: 'Archive',
    trash: 'Trash',
    spam: 'Spam',
}

// The badges for one message: one per folder copy, with Sent first when the
// user wrote the message even if it was filed elsewhere.
export function folderBadges(message, roles = {}) {
    const badges = []
    const seen = new Set()
    const push = (kind, mailbox) => {
        const label = KIND_LABELS[kind] || folderLeaf(mailbox) || mailbox
        const key = `${kind}:${label}`
        if (seen.has(key)) return
        seen.add(key)
        badges.push({ kind, label, mailbox })
    }
    const folders = message?.folders?.length ? message.folders : [message?.mailbox].filter(Boolean)
    if (message?.isSent && !folders.some((folder) => folderKind(folder, roles) === 'sent')) {
        push('sent', '')
    }
    for (const folder of folders) push(folderKind(folder, roles), folder)
    return badges
}

// Messages shown open by default: the one the user opened, every unread
// message, and the newest one, like most conversation views.
export function initialExpandedKeys(messages = []) {
    const keys = new Set()
    messages.forEach((message, index) => {
        if (message.isAnchor || message.isUnread || index === messages.length - 1) {
            keys.add(threadMessageKey(message))
        }
    })
    return keys
}

export function participantLabel(participant) {
    const name = text(participant?.name).trim()
    const address = text(participant?.address).trim()
    return name || address
}

// Keys of the unread messages, for "Expand unread only". Read messages stay
// closed even when they are the one the user opened or the newest one.
export function unreadMessageKeys(messages = []) {
    return new Set(messages.filter((message) => message?.isUnread).map(threadMessageKey))
}

// Identity of a conversation's open/closed state. `threadMessageKey` is only
// mailbox + UID, and a UID can name a different message once the mailbox's
// UIDVALIDITY changes, so the generation is part of the state key: after a
// resync the expanded set starts over instead of opening an unrelated message.
export function threadStateKey(accountId, thread, messages = thread?.messages ?? []) {
    return JSON.stringify([
        accountId ?? null,
        thread?.anchor ?? null,
        messages.map((message) => [message?.mailbox ?? '', `${message?.uid ?? ''}`, message?.uidValidity ?? null]),
    ])
}
