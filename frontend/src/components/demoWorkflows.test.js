import assert from 'node:assert/strict'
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
    const response = await window.fetch(`${origin}/api/${path}`, {
      method,
      body: payload === undefined ? undefined : JSON.stringify(payload),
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

  const sent = thread.messages.find((message) => message.mailbox === 'Sent')
  const tracked = await api('waiting/1', 'POST', { mailbox: 'Sent', uid: sent.uid })
  assert.equal((await api('waiting/1')).items[0].status, 'resolved')
  await api(`waiting/1/${tracked.id}`, 'PATCH', { status: 'waiting' })
  assert.equal((await api('waiting/1?status=waiting')).items.length, 1)
  await api(`waiting/1/${tracked.id}`, 'DELETE')
  assert.deepEqual((await api('waiting/1')).items, [])
})
