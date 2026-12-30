import { folderIsInside, validFolderPath } from './favoriteFolders.js'
import { mailboxIdentity } from './mailIdentity.js'

// Only these fields and array order are persisted under mailbox_display_{accountId}.
// The queue is device-local, excluded from mail backups and never reconstructed
// by searching a restored mailbox for a similar message.
export function readingIdentity(mail, fallbackMailbox) {
    const mailbox = mail?.mailbox || fallbackMailbox
    const uid = mail?.uid ?? mail?.id
    const generation = mail?.uid_validity ?? mail?.uidValidity
    if (!validFolderPath(mailbox) || mail?.isImported) return null
    if (typeof uid === 'string' ? !uid.trim() : !Number.isSafeInteger(uid) || uid <= 0) return null
    if (typeof generation !== 'number' && !(typeof generation === 'string' && /^\d+$/.test(generation))) return null
    const uid_validity = Number(generation)
    if (!Number.isInteger(uid_validity) || uid_validity <= 0 || uid_validity > 0xffffffff) return null
    return { mailbox: mailboxIdentity(mailbox), uid: String(uid), uid_validity }
}

export const readingKey = ({ mailbox, uid, uid_validity }) => JSON.stringify([mailbox, uid, uid_validity])

export function readingQueue(entries) {
    const seen = new Set()
    const queue = []
    if (!Array.isArray(entries)) return queue
    for (const entry of entries) {
        const item = readingIdentity(entry)
        if (!item || seen.has(readingKey(item))) continue
        seen.add(readingKey(item))
        queue.push(item)
    }
    return queue
}

export function setReadLater(entries, identity, saved) {
    const queue = readingQueue(entries)
    const item = readingIdentity(identity)
    if (!item) return queue
    const key = readingKey(item)
    if (!saved) return queue.filter((entry) => readingKey(entry) !== key)
    if (!queue.some((entry) => readingKey(entry) === key)) queue.push(item)
    return queue
}

export function changeReadingFolder(entries, folder, next) {
    return readingQueue(readingQueue(entries).map((item) => {
        if (!folderIsInside(item.mailbox, folder)) return item
        return next ? { ...item, mailbox: next + item.mailbox.slice(folder.length) } : null
    }))
}

// A thread can contain other copies, even with the same UID. Only the exact
// anchor of the same generation can supply a title or an open target.
export function readingSource(item, thread) {
    const anchor = thread.messages.find((message) => message.isAnchor)
    const identity = readingIdentity(anchor)
    if (!identity || readingKey(identity) !== readingKey(item)) return null
    return {
        subject: anchor.subject,
        sender: anchor.from.name || anchor.from.address,
        target: { mailbox: item.mailbox, uid: item.uid, uidValidity: item.uid_validity },
    }
}

export function readingMinutes(plainBody) {
    if (typeof plainBody !== 'string' || !plainBody.trim()) return null
    return Math.ceil(plainBody.trim().split(/\s+/).length / 200)
}
