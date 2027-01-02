import { mailboxIdentity } from './mailIdentity.js'

export const OPEN_MAIL_DEEPLINK = 'guvercin:open-mail-deeplink'

export function mailDeepLink(accountId, mailbox, mail) {
  const uid = Number(mail.uid ?? mail.id)
  if (accountId == null || !mailbox || !Number.isInteger(uid) || uid < 1 || uid > 0xffffffff) return null

  const validity = Number(mail.uidValidity ?? mail.uid_validity)
  return {
    accountId: String(accountId),
    mailbox: mailboxIdentity(mailbox),
    uid: String(uid),
    uidValidity: Number.isInteger(validity) && validity > 0 && validity <= 0xffffffff ? validity : null,
  }
}

export function dispatchMailDeepLink(detail, target = globalThis.window) {
  const payload = detail && mailDeepLink(detail.accountId, detail.mailbox, detail)
  if (!payload || !target?.CustomEvent) return false
  return target.dispatchEvent(new target.CustomEvent(OPEN_MAIL_DEEPLINK, { detail: payload }))
}

export function createNotificationEngine() {
  const watermarks = new Map()

  return {
    forget(accountId) {
      watermarks.delete(String(accountId))
    },
    observe(accountId, mailbox, mails, { ready = true } = {}) {
      if (!ready) return []
      const id = String(accountId)
      const folder = mailboxIdentity(mailbox)
      if (!watermarks.has(id)) watermarks.set(id, new Map())
      const folders = watermarks.get(id)
      const previous = folders.get(folder)
      const messages = mails.flatMap((mail) => {
        const link = mailDeepLink(id, folder, mail)
        return link ? [{ mail, link }] : []
      })
      // Wait for a coherent snapshot if the cache still contains mixed UIDVALIDITY values.
      const generations = new Set(messages.map(({ link }) => link.uidValidity).filter(Boolean))
      if (generations.size > 1) return []
      const generation = generations.values().next().value ?? previous?.generation
      const sameGeneration = previous && previous.generation === generation
      const baseline = sameGeneration ? previous.uid : 0
      let highUid = baseline
      const arrivals = new Map()

      for (const message of messages) {
        const { mail, link } = message
        const uid = Number(link.uid)
        highUid = Math.max(highUid, uid)
        if (uid > baseline && mail.seen !== true && !arrivals.has(uid)) arrivals.set(uid, message)
      }

      folders.set(folder, { generation, uid: highUid })
      const wasEmpty = previous?.generation == null && previous?.uid === 0
      return sameGeneration || wasEmpty ? [...arrivals.values()] : []
    },
  }
}

export function createNotificationDelivery({ native, web, target = globalThis.window } = {}) {
  const sent = new Map()

  return async (link, options) => {
    const key = JSON.stringify([link.accountId, link.mailbox, link.uid])
    const previous = sent.get(key)
    if (previous && previous.uidValidity === link.uidValidity) return false
    sent.set(key, link)
    const open = () => dispatchMailDeepLink(link, target)

    for (const deliver of [native, web]) {
      try {
        if (await deliver?.(link, options, open)) return true
      } catch {
        // The next transport can still deliver the notification.
      }
    }
    if (sent.get(key) === link) sent.delete(key)
    return false
  }
}

function count(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0
}

export function aggregateUnreadCounts(mailboxCountsByAccount) {
  const unreadCountsByAccount = Object.fromEntries(Object.entries(mailboxCountsByAccount).map(([id, counts]) => [
    id, Object.values(counts).reduce((sum, mailbox) => sum + count(mailbox?.unread), 0),
  ]))
  const totalUnreadCount = Object.values(unreadCountsByAccount).reduce((sum, unread) => sum + unread, 0)
  return { unreadCountsByAccount, totalUnreadCount }
}

/**
 * The number on the app icon: INBOX messages across all connected accounts.
 * `mode` is the badgeMode setting ('unread', 'total' or 'off').
 */
export function inboxBadgeCount(mailboxCountsByAccount, mode = 'unread') {
  if (mode === 'off') return 0
  const field = mode === 'total' ? 'total' : 'unread'
  return Object.values(mailboxCountsByAccount).reduce((sum, counts) => {
    const inbox = Object.keys(counts ?? {}).find((name) => mailboxIdentity(name) === 'INBOX')
    return sum + (inbox ? count(counts[inbox]?.[field]) : 0)
  }, 0)
}

/**
 * Updates the OS unread badge and the tray tooltip. The badge is whatever the
 * platform offers: the dock badge on macOS, the launcher badge on Linux, and a
 * taskbar overlay icon on Windows (see `platform::shared::badge_rgba`).
 * OfflineSyncContext is the only caller.
 */
export async function updateUnreadBadge(unread, target = globalThis.window) {
  if (!target?.__TAURI_INTERNALS__) return
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('set_unread_badge', { count: Math.min(count(unread), 0xffffffff) })
  } catch {
    // The native badge is optional.
  }
}

export function resolveAccountShortcutIndex(event, accountCount) {
  if (accountCount < 2 || event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) ||
      !/^[1-9]$/.test(event.key)) return -1

  const path = event.composedPath?.() || [event.target]
  if (path.some((node) => node?.isContentEditable || node?.closest?.('input, textarea, select, [role="textbox"]'))) {
    return -1
  }

  const index = Number(event.key) - 1
  return index < accountCount ? index : -1
}
