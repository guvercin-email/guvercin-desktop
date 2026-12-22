import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { test } from 'node:test'
import { createInstance } from 'i18next'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { mailboxPathLabel } = await import('../pages/dashboard/dashboardShared.jsx')

async function translator(lng) {
  const translation = JSON.parse(await readFile(new URL(`../locales/${lng}/translation.json`, import.meta.url), 'utf8'))
  const i18n = createInstance()
  await i18n.init({ lng, resources: { [lng]: { translation } }, interpolation: { escapeValue: false } })
  return { t: i18n.t.bind(i18n), translation }
}

test('the folder visibility list translates standard mailboxes', async () => {
  const { t, translation: ar } = await translator('ar')
  assert.equal(mailboxPathLabel(t, 'Sent'), ar['Sent Items'])
  assert.equal(mailboxPathLabel(t, 'Trash'), ar.Trash)
  assert.equal(mailboxPathLabel(t, 'Archive'), ar.Archive_folder)
  // Gmail's localized special folders are recognised by their IMAP role.
  assert.equal(mailboxPathLabel(t, '[Gmail]/Gesendet', 'sent'), ar['Sent Items'])
  for (const name of ['Sent', 'Trash', 'Archive', 'Drafts', 'Spam', 'Starred']) {
    assert.notEqual(mailboxPathLabel(t, name), name, `${name} should not stay English`)
  }
})

test('the folder visibility list keeps user folder paths', async () => {
  const { t } = await translator('ar')
  assert.equal(mailboxPathLabel(t, 'Projects/2026'), 'Projects/2026')
  assert.equal(mailboxPathLabel(t, 'Folders/Clients/Acme'), 'Clients/Acme')
  assert.equal(mailboxPathLabel(t, 'Receipts'), 'Receipts')
})
