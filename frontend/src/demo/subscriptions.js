// Demo stand-in for rust-backend/src/subscriptions_routes.rs.
//
// The demo mails carry no raw headers, so the List-Id / List-Unsubscribe
// values the real backend would parse live here, keyed by sender. Nothing is
// ever contacted: one-click requests succeed in memory, and manual links use
// reserved .example domains.

import { store } from './store.js'

const LISTS = {
  'hello@weeklykernel.dev': {
    list_id: 'The Weekly Kernel <weekly.weeklykernel.dev>',
    one_click: true,
    url: 'https://weeklykernel.dev/unsubscribe?u=demo',
    mailto: 'mailto:leave@weeklykernel.dev',
  },
  'digest@lumen.design': {
    list_id: 'Lumen Design Digest <digest.lumen.design>',
    one_click: true,
    url: 'https://lumen.design/u/demo',
  },
  'updates@figma.com': {
    one_click: true,
    url: 'https://www.figma.com/email/unsubscribe?demo=1',
  },
  'notifications@github.com': {
    list_id: 'guvercin/desktop <desktop.guvercin.github.com>',
    one_click: true,
    url: 'https://github.com/notifications/unsubscribe/demo',
    mailto: 'mailto:unsub+demo@reply.github.com',
  },
  'news@cartographymonthly.example': {
    list_id: 'Cartography Monthly <news.cartographymonthly.example>',
    url: 'https://cartographymonthly.example/leave?u=demo',
    mailto: 'mailto:leave@cartographymonthly.example',
  },
  'offers@northwind-store.example': {
    mailto: 'mailto:unsubscribe@northwind-store.example?subject=unsubscribe',
  },
}

const NEWSLETTER_LOCAL_PARTS = new Set([
  'newsletter', 'newsletters', 'news', 'digest', 'weekly', 'bulletin',
  'marketing', 'promo', 'promotions', 'offers', 'deals', 'updates',
])

const roleOf = (mailbox) => store.roles[mailbox] || null
const isHidden = (mailbox) => ['trash', 'junk', 'sent', 'drafts'].includes(roleOf(mailbox))

function looksLikeNewsletter({ preview }) {
  const local = preview.address.split('@')[0].toLowerCase()
  return local.split(/[.\-_+]/).some((word) => NEWSLETTER_LOCAL_PARTS.has(word))
    || /^(newsletters|promotions)$/i.test(preview.category || '')
    || (preview.labels || []).some((label) => /^newsletters$/i.test(label))
}

export function registerSubscriptionRoutes(add, { json }) {
  const states = new Map()

  function subscriptions() {
    const groups = new Map()
    const mails = store.mails
      .filter((mail) => !isHidden(mail.mailbox) && mail.preview.address?.includes('@'))
      .sort((a, b) => Date.parse(b.preview.date) - Date.parse(a.preview.date))
    for (const mail of mails) {
      const address = mail.preview.address.trim().toLowerCase()
      const group = groups.get(address) || { address, mails: [], pattern: false }
      group.mails.push(mail)
      group.pattern ||= looksLikeNewsletter(mail)
      groups.set(address, group)
    }
    return [...groups.values()]
      .filter((group) => LISTS[group.address] || group.pattern)
      .map(({ address, mails: [newest, ...rest] }) => {
        const list = LISTS[address] || {}
        const all = [newest, ...rest]
        return {
          sender_address: address,
          sender_name: newest.preview.name || '',
          domain: address.split('@')[1],
          message_count: all.length,
          unread_count: all.filter((mail) => !mail.preview.seen).length,
          latest_date: newest.preview.date,
          has_one_click_unsubscribe: Boolean(list.one_click && list.url),
          unsubscribe_url: list.url || null,
          unsubscribe_mailto: list.mailto || null,
          unsubscribed_at: states.get(address)?.at || null,
          ...(states.has(address) && { unsubscribed_method: states.get(address).method }),
          sample_uid: newest.preview.id,
          sample_folder: newest.mailbox,
          list_id: list.list_id || null,
        }
      })
      .sort((a, b) => Number(Boolean(a.unsubscribed_at)) - Number(Boolean(b.unsubscribed_at))
        || b.message_count - a.message_count
        || Date.parse(b.latest_date) - Date.parse(a.latest_date)
        || a.sender_address.localeCompare(b.sender_address))
  }

  const find = (body) => {
    const sender = String(body?.sender_address || '').trim().toLowerCase()
    return subscriptions().find((item) => item.sender_address === sender)
  }

  const isDemoInbox = ([accountId]) => accountId === String(store.accountId)
  add('GET', '/api/subscriptions/:id', (_m, params) => json({
    subscriptions: isDemoInbox(params) ? subscriptions() : [],
  }))

  add('POST', '/api/subscriptions/:id/unsubscribe', (_m, params, body) => {
    const item = isDemoInbox(params) ? find(body) : null
    if (!item) return json({ status: 'error', message: 'No subscription from this sender.' }, 404)
    const record = (method) => {
      const unsubscribed_at = new Date().toISOString()
      states.set(item.sender_address, { at: unsubscribed_at, method: method === 'one_click' ? 'one_click' : 'manual' })
      return json({ status: 'unsubscribed', method, unsubscribed_at })
    }
    if (item.has_one_click_unsubscribe) return record('one_click')
    const url = item.unsubscribe_url || item.unsubscribe_mailto
    if (!url) return json({ status: 'error', message: 'This sender has no safe unsubscribe link.' }, 400)
    const method = url.startsWith('mailto:') ? 'mailto' : 'link'
    return body?.confirmed ? record(method) : json({ status: 'confirm', method, url })
  })

  add('POST', '/api/subscriptions/:id/bulk-action', (_m, params, body) => {
    const action = body?.action
    if (!['archive', 'trash'].includes(action)) return json({ status: 'error', message: 'Unknown action.' }, 422)
    const role = action === 'archive' ? 'archive' : 'trash'
    const destination = Object.keys(store.roles).find((mailbox) => store.roles[mailbox] === role)
    if (!destination) {
      return json({ message: action === 'archive'
        ? 'No archive folder was found for this account.'
        : 'No trash folder was found for this account.' }, 400)
    }
    const item = isDemoInbox(params) ? find(body) : null
    if (!item) return json({ status: 'queued', action, destination, queued: 0 })
    let queued = 0
    for (const mail of store.mails) {
      if (mail.preview.address?.trim().toLowerCase() !== item.sender_address) continue
      if (isHidden(mail.mailbox) || mail.mailbox === destination) continue
      mail.mailbox = destination
      queued += 1
    }
    return json({ status: 'queued', action, destination, queued })
  })
}
