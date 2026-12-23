import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { installMockApi } from '../demo/server.js'

test('demo previews rules without changing mail and keeps workflow mutations in memory', async (t) => {
  const origin = 'https://guvercin-demo.invalid'
  const previousWindow = globalThis.window
  globalThis.window = {
    location: { origin },
    fetch(request) { throw new Error(`Unexpected network request: ${request.url}`) },
  }
  t.after(() => { globalThis.window = previousWindow })
  installMockApi()

  async function api(path, method = 'GET', payload) {
    const upload = payload instanceof Blob
    const response = await window.fetch(`${origin}/api/${path}`, {
      method,
      headers: upload ? { 'Content-Type': 'application/octet-stream' } : undefined,
      body: upload || payload === undefined ? payload : JSON.stringify(payload),
    })
    assert.ok(response.ok, `${method} ${path}: ${response.status}`)
    return response.status === 204 ? undefined : response.json()
  }

  const { rows: [reply] } = await api('v2/offline/1/messages?mailbox=INBOX&search=final+review')
  const thread = await api(`offline/1/threads/by-message?mailbox=INBOX&uid=${reply.id}`)
  assert.deepEqual(new Set(thread.folders), new Set(['INBOX', 'Sent']))

  const rule = await api('rules/1', 'POST', {
    name: 'Route roadmap', expression: 'subject:"final review"', actions: [{ type: 'mark_read' }],
  })
  const dry = await api('offline/1/rules/apply', 'POST', { rule_id: rule.id })
  assert.equal(dry.matched, 1)
  assert.equal(dry.applied, 0)
  assert.equal((await api(`v2/offline/1/messages?mailbox=INBOX&search=final+review`)).rows[0].seen, false)
  assert.deepEqual(await api('offline/1/rules/activity'), [])

  const applied = await api('offline/1/rules/apply', 'POST', { rule_id: rule.id, dry_run: false })
  assert.equal(applied.applied, 1)
  assert.equal((await api('offline/1/rules/activity'))[0].rule_id, rule.id)
  assert.equal((await api('v2/offline/1/messages?mailbox=INBOX&search=final+review')).rows[0].seen, true)

  const { backup_base64, summary } = await api('backup/export', 'POST', { passphrase: 'demo test' })
  const backup = { passphrase: 'demo test', backup_base64 }
  assert.deepEqual(await api('backup/inspect', 'POST', backup), summary)
  await api(`rules/1/${rule.id}`, 'DELETE')
  await api('backup/restore', 'POST', backup)
  assert.equal((await api('rules/1'))[0].id, rule.id)

  // The demo starts with one overdue and one waiting message.
  const seeded = (await api('waiting/1')).items
  assert.deepEqual(seeded.map((item) => item.status).sort(), ['overdue', 'waiting'])
  assert.ok(seeded.every((item) => item.mailbox === 'Sent' && item.subject && item.message_id))

  const sent = thread.messages.find((message) => message.mailbox === 'Sent')
  const tracked = await api('waiting/1', 'POST', { mailbox: 'Sent', uid: sent.uid })
  const trackedNow = async () => (await api('waiting/1')).items.find((item) => item.id === tracked.id)
  assert.equal((await trackedNow()).status, 'resolved')
  await api(`waiting/1/${tracked.id}`, 'PATCH', { status: 'waiting' })
  assert.equal((await api('waiting/1?status=waiting')).items.length, 2)
  await api(`waiting/1/${tracked.id}`, 'DELETE')
  assert.equal(await trackedNow(), undefined)
  assert.equal((await api('waiting/1')).items.length, seeded.length)

  // Rows carry a one-line preview, and one conversation spans three folders.
  const { mails: inbox } = await api('mail/1/list?mailbox=INBOX&page=1&per_page=50')
  assert.ok(inbox.length > 0 && inbox.every((row) => row.preview_snippet && !/[<>\n]/.test(row.preview_snippet)))
  const idle = inbox.find((row) => row.subject === 'Re: that IMAP idle bug')
  const idleThread = await api(`offline/1/threads/by-message?mailbox=INBOX&uid=${idle.id}`)
  assert.equal(idleThread.messages.length, 3)
  assert.deepEqual(new Set(idleThread.folders), new Set(['INBOX', 'Sent', 'Archive']))

  await t.test('serves the subscription hub and moves a sender\'s mail in memory', async () => {
    const { subscriptions } = await api('subscriptions/1')
    const bySender = Object.fromEntries(subscriptions.map((item) => [item.sender_address, item]))
    assert.ok(!bySender['priya.raman@northwind.io'], 'people are not subscriptions')
    const lumen = bySender['digest@lumen.design']
    assert.equal(lumen.message_count, 2)
    assert.equal(lumen.unread_count, 2)
    assert.equal(lumen.has_one_click_unsubscribe, true)
    const kernel = bySender['hello@weeklykernel.dev']
    assert.equal(kernel.message_count, 3)

    const oneClick = await api('subscriptions/1/unsubscribe', 'POST', { sender_address: 'digest@lumen.design' })
    assert.equal(oneClick.status, 'unsubscribed')
    const manual = await api('subscriptions/1/unsubscribe', 'POST', { sender_address: 'news@cartographymonthly.example' })
    assert.deepEqual([manual.status, manual.method], ['confirm', 'link'])
    assert.match(manual.url, /^https:\/\/cartographymonthly\.example\//)
    const confirmed = await api('subscriptions/1/unsubscribe', 'POST', {
      sender_address: 'news@cartographymonthly.example', confirmed: true,
    })
    assert.equal(confirmed.status, 'unsubscribed')
    const after = (await api('subscriptions/1')).subscriptions
    assert.deepEqual(after.slice(-2).map((item) => Boolean(item.unsubscribed_at)), [true, true])

    assert.equal((await api('v2/offline/1/messages?mailbox=INBOX&search=Weekly+Kernel')).rows.length, 2)
    const archived = await api('subscriptions/1/bulk-action', 'POST', { sender_address: 'hello@weeklykernel.dev', action: 'archive' })
    assert.deepEqual([archived.destination, archived.queued], ['Archive', 2])
    assert.equal((await api('v2/offline/1/messages?mailbox=INBOX&search=Weekly+Kernel')).rows.length, 0)
    const trashed = await api('subscriptions/1/bulk-action', 'POST', { sender_address: 'hello@weeklykernel.dev', action: 'trash' })
    assert.deepEqual([trashed.destination, trashed.queued], ['Trash', 3])
    assert.ok(!(await api('subscriptions/1')).subscriptions.some((item) => item.sender_address === 'hello@weeklykernel.dev'))
  })

  await t.test('keeps the demo PGP key collection in memory and reports unavailable GnuPG', async () => {
    const { keys: [key] } = await api('pgp/1/keys')
    assert.equal((await api('pgp/1/status')).key_count, 1)
    assert.deepEqual(await api(`pgp/1/keys/${key.fingerprint}`, 'DELETE'), { status: 'ok' })
    assert.deepEqual(await api('pgp/1/keys'), { keys: [] })
    const armored_key = await readFile(new URL('../../../rust-backend/src/testdata/pgp/ada_public.asc', import.meta.url), 'utf8')
    assert.equal((await api('pgp/1/keys/import', 'POST', { armored_key })).imported, 1)
    assert.equal((await api('pgp/1/keys/import', 'POST', { armored_key })).updated, 1)
    for (const operation of ['encrypt', 'verify']) {
      const response = await window.fetch(`${origin}/api/pgp/1/${operation}`, { method: 'POST' })
      assert.equal(response.status, 503)
      assert.equal((await response.json()).status, 'gpg_unavailable')
    }
  })

  await t.test('uploads EML and MBOX files and opens the imported mail', async () => {
    const eml = new Blob(['From: Alice <alice@example.test>\r\nSubject: Imported EML\r\nMessage-ID: <import@demo>\r\n\r\nHello'])
    assert.deepEqual(await api('offline/1/import/eml', 'POST', eml), {
      imported: 1, skipped_duplicates: 0, failed: 0, mailbox: 'Imported', errors: [],
    })
    const { rows: [message] } = await api('v2/offline/1/messages?mailbox=Imported')
    assert.equal(message.subject, 'Imported EML')
    assert.equal((await api(`offline/1/local-content/${message.id}?mailbox=Imported`)).plain_body, 'Hello')
    assert.ok((await api('offline/1/local-mailboxes')).mailboxes.includes('Imported'))

    const archive = new Blob([
      'From alice\n', eml, '\n\nFrom broken\nno header\n\n',
      'From bob\nSubject: Imported MBOX\n\n>From the archive',
    ])
    assert.deepEqual(await api('offline/1/import/mbox?mailbox=Imported', 'POST', archive), {
      imported: 1, skipped_duplicates: 1, failed: 1, mailbox: 'Imported',
      errors: [{ record: 2, message: 'Invalid RFC 5322 message.' }],
    })
    const { rows } = await api('v2/offline/1/messages?mailbox=Imported')
    const archived = rows.find(({ subject }) => subject === 'Imported MBOX')
    assert.equal((await api(`offline/1/local-content/${archived.id}?mailbox=Imported`)).plain_body, 'From the archive')
  })

  await t.test('supports contact lists with list_id, suggestions counts, scoped exports, and task clear-completed by task_ids', async () => {
    // Contact lists use list_id and renaming updates contact categories
    const createdList = await api('contacts/1/lists', 'POST', { name: 'Demo VIP' })
    assert.ok(createdList.list_id, 'created contact list must expose list_id')
    const createdContact = await api('contacts/1', 'POST', {
      displayName: 'Test VIP',
      categories: ['Demo VIP'],
      emails: [{ label: 'work', value: 'vip@demo.test' }],
    })
    const listedBefore = await api(`contacts/1?list=${createdList.list_id}`)
    assert.ok(listedBefore.some((c) => c.id === createdContact.id))

    await api(`contacts/1/lists/${createdList.list_id}`, 'PUT', { name: 'Demo Partners' })
    const listedAfter = await api(`contacts/1?list=${createdList.list_id}`)
    assert.ok(listedAfter.some((c) => c.id === createdContact.id))

    // Contact export respects ?ids=
    const singleVcfRes = await window.fetch(`${origin}/api/contacts/1/export?ids=${createdContact.id}`)
    assert.equal(singleVcfRes.status, 200)
    const singleVcf = await singleVcfRes.text()
    assert.equal((singleVcf.match(/BEGIN:VCARD/g) || []).length, 1)
    assert.match(singleVcf, /FN:Test VIP/)

    await api(`contacts/1/lists/${createdList.list_id}`, 'DELETE')
    await api(`contacts/1/${createdContact.id}`, 'DELETE')

    // Contact suggestions include numeric count
    const suggestions = await api('contacts/1/suggestions')
    assert.ok(Array.isArray(suggestions))
    for (const s of suggestions) {
      assert.equal(typeof s.count, 'number')
      assert.ok(s.count >= 1)
    }

    // Tasks clear-completed honors task_ids instead of wiping all completed tasks
    const doneA = await api('tasks/1', 'POST', { title: 'Done A', listId: 1, completed: true })
    const doneB = await api('tasks/1', 'POST', { title: 'Done B', listId: 1, completed: true })
    const cleared = await api('tasks/1/clear-completed', 'POST', { task_ids: [doneA.id] })
    assert.equal(cleared.removed, 1)
    const remainingTasks = await api('tasks/1')
    assert.ok(!remainingTasks.some((task) => task.id === doneA.id))
    assert.ok(remainingTasks.some((task) => task.id === doneB.id))
    await api(`tasks/1/${doneB.id}`, 'DELETE')

    // Calendar list includes per-calendar count and export respects ?calendars=
    const calPayload = await api('calendar/1/calendars')
    assert.ok(calPayload.calendars.length > 0)
    assert.equal(typeof calPayload.calendars[0].count, 'number')
    const newCal = await api('calendar/1/calendars', 'POST', { name: 'Scoped Cal', color: '#246bce' })
    const scopedEv = await api('calendar/1/events', 'POST', {
      calendarId: newCal.calendarId,
      title: 'Scoped Event Only',
      start: '2026-06-01T10:00',
      end: '2026-06-01T11:00',
    })
    const scopedIcsRes = await window.fetch(`${origin}/api/calendar/1/export?calendars=${newCal.calendarId}`)
    const scopedIcs = await scopedIcsRes.text()
    assert.equal((scopedIcs.match(/BEGIN:VEVENT/g) || []).length, 1)
    assert.match(scopedIcs, /SUMMARY:Scoped Event Only/)
    await api(`calendar/1/events/${scopedEv.id}`, 'DELETE')
    await api(`calendar/1/calendars/${newCal.calendarId}`, 'DELETE')

    // CardDAV and Google contacts/tasks access probes return 200 (not 404)
    assert.equal((await api('google/1/contacts-access')).granted, false)
    assert.equal((await api('google/1/tasks-access')).granted, false)
    assert.equal((await api('carddav/1/status')).available, false)
  })
})
