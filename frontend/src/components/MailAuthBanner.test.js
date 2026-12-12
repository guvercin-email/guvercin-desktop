import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { createInstance } from 'i18next'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: MailAuthBanner } = await import('./MailAuthBanner.jsx')
const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

function render(authStatus) {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n },
    createElement(MailAuthBanner, { authStatus })))
}

test('reports each failed or soft-failed authentication method', () => {
  for (const method of ['spf', 'dkim', 'dmarc']) {
    const markup = render({ [method]: method === 'spf' ? 'softfail' : 'fail' })
    assert.match(markup, /role="status"/)
    assert.match(markup, new RegExp(`headers report authentication problems for ${method.toUpperCase()}`))
  }
  assert.match(render({ spf: 'fail', dkim: 'pass', dmarc: 'fail' }), /for SPF, DMARC\./)
})

test('displays phishing signals even when authentication passes', () => {
  const markup = render({
    spf: 'pass',
    dkim: 'pass',
    dmarc: 'pass',
    signals: [
      { kind: 'display_name_spoof', claimed: 'untrusted text' },
      { kind: 'reply_to_mismatch' },
    ],
  })
  assert.match(markup, /sender display name may be impersonating/)
  assert.match(markup, /Replies go to a different domain/)
  assert.doesNotMatch(markup, /untrusted text|authentication problems/)
})

test('renders nothing when the message has no recognized warning', () => {
  for (const status of [undefined, {}, { spf: 'pass', dkim: 'none', dmarc: 'other', signals: [] }]) {
    assert.equal(render(status), '')
  }
})
