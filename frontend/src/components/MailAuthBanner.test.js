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
    assert.match(markup, /role="alert"/)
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

const signer = {
  common_name: 'Alice <b>Example</b>',
  email: 'alice@example.test',
  organization: 'Example Org',
  issuer: 'Example Test CA',
  serial: '0A:1B:2C',
  not_before: '2026-01-01T00:00:00Z',
  not_after: '2999-01-01T00:00:00Z',
  fingerprint_sha256: '9C:26:C4',
}

test('shows an S/MIME signed badge with expandable certificate details', () => {
  const markup = render({ smime: { kind: 'signed', signer, signed_at: '2026-12-22T08:00:00Z', matches_sender: true } })
  assert.match(markup, /<details class="mail-smime">/)
  assert.match(markup, /S\/MIME signed/)
  assert.match(markup, /Alice &lt;b&gt;Example&lt;\/b&gt;/, 'certificate text is escaped')
  for (const text of ['Example Test CA', 'alice@example.test', '0A:1B:2C', '9C:26:C4', 'Valid until', 'Signing time']) {
    assert.ok(markup.includes(text), text)
  }
  assert.match(markup, /not verified/)
  assert.doesNotMatch(markup, /role="alert"|outside its validity/)
})

test('warns when the signer is someone else or the certificate is out of date', () => {
  const markup = render({
    smime: { kind: 'signed', signer: { ...signer, not_after: '2020-01-01T00:00:00Z' }, matches_sender: false },
  })
  assert.match(markup, /role="alert"/)
  assert.match(markup, /signer certificate does not match the sender address/)
  assert.match(markup, /role="alert"[^>]*>.*outside its validity period.*<details/)
})

test('reports a missing certificate and encrypted messages', () => {
  assert.match(render({ smime: { kind: 'signed' } }), /certificate for this signature is not attached/)
  const encrypted = render({ smime: { kind: 'encrypted' } })
  assert.match(encrypted, /S\/MIME encrypted/)
  assert.doesNotMatch(encrypted, /<details/)
  assert.equal(render({ smime: { kind: 'unknown' } }), '')
})

test('displays cryptographic S/MIME verification status for valid and tampered signatures', () => {
  const valid = render({
    smime: { kind: 'signed', signer, matches_sender: true, signature_verified: true, chain_trusted: true },
  })
  assert.match(valid, /mail-smime__badge--valid/)
  assert.match(valid, /Valid signature/)
  assert.doesNotMatch(valid, /not verified|role="alert"/)

  const invalid = render({
    smime: {
      kind: 'signed',
      signer,
      matches_sender: true,
      signature_verified: false,
      verification_error: 'digest failure',
    },
  })
  assert.match(invalid, /role="alert"/)
  assert.match(invalid, /mail-smime__badge--invalid/)
  assert.match(invalid, /Signature could not be verified/)
  assert.match(invalid, /digest failure/)
})

test('shows unresolved chain trust before expansion, without a positive trust badge', () => {
  for (const chain_trusted of [false, undefined, null]) {
    const markup = render({
      smime: { kind: 'signed', signer, matches_sender: true, signature_verified: true, chain_trusted },
    })
    assert.match(markup, /role="alert"[^>]*>.*Certificate trust could not be established.*<details/)
    assert.match(markup, /Valid signature/)
    assert.doesNotMatch(markup, /mail-smime__badge--valid/)
  }
})

test('never endorses a mismatched, expired or unavailable signer even if the signature and chain pass', () => {
  const verified = { kind: 'signed', signer, signature_verified: true, chain_trusted: true, matches_sender: true }
  for (const override of [
    { matches_sender: false },
    { signer: { ...signer, not_after: '2020-01-01T00:00:00Z' } },
    { signer: undefined },
  ]) {
    const markup = render({ smime: { ...verified, ...override } })
    assert.match(markup, /role="alert"/)
    assert.doesNotMatch(markup, /mail-smime__badge--valid/)
  }
  assert.doesNotMatch(render({ smime: { ...verified, kind: 'encrypted', signature_verified: false } }), /role="alert"/)
})

test('escapes diagnostic text and keeps the signing timestamp when the certificate is missing', () => {
  const markup = render({
    signals: [null],
    smime: { kind: 'signed', signed_at: '2026-12-22T08:00:00Z', signature_verified: false,
      verification_error: '<img src=x onerror=alert(1)>' },
  })
  assert.match(markup, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(markup, /Signing time/)
  assert.doesNotMatch(markup, /<img/)
  assert.match(render({ smime: { kind: 'signed', signer, signature_verified: null } }), /not verified/)
})

test('lists each warning reason as its own item, so sentences never run together', () => {
  const markup = render({
    spf: 'fail',
    smime: { kind: 'signed', signer, matches_sender: false, signature_verified: false, chain_trusted: false },
  })
  const reasons = [...markup.matchAll(/<li>(.*?)<\/li>/g)].map(([, text]) => text)
  assert.deepEqual(reasons, [
    'Message headers report authentication problems for SPF.',
    'Signature could not be verified',
    'The signer certificate does not match the sender address.',
    'Certificate trust could not be established.',
  ])
  assert.doesNotMatch(markup, /verified The signer|verified Certificate/)
  assert.match(markup, /<strong class="mail-auth-banner__title">Sender warning<\/strong>/)
})

test('fingerprints and serials are isolated left-to-right code, also in an RTL language', async () => {
  const arabic = createInstance()
  await arabic.init({ lng: 'ar', resources: { ar: { translation: {} } } })
  const markup = renderToStaticMarkup(createElement(I18nextProvider, { i18n: arabic },
    createElement(MailAuthBanner, { authStatus: { smime: { kind: 'signed', signer, matches_sender: true } } })))
  assert.match(markup, /<code dir="ltr">9C:26:C4<\/code>/)
  assert.match(markup, /<code dir="ltr">0A:1B:2C<\/code>/)
})

test('certificate validity dates use the UI language with a medium date style', async () => {
  for (const lng of ['en', 'de', 'ar']) {
    const instance = createInstance()
    await instance.init({ lng, resources: { [lng]: { translation: {} } } })
    const markup = renderToStaticMarkup(createElement(I18nextProvider, { i18n: instance },
      createElement(MailAuthBanner, { authStatus: { smime: { kind: 'signed', signer, matches_sender: true } } })))
    const expected = new Intl.DateTimeFormat(lng, { dateStyle: 'medium' }).format(new Date(signer.not_before))
    assert.ok(markup.includes(`<dd><bdi>${expected}</bdi></dd>`), `${lng}: ${expected}`)
    assert.doesNotMatch(markup, /2026-01-01T00:00:00Z|:00:00/, 'no ISO strings or seconds')
  }
})

test('trust state is a modifier on the S/MIME card: valid, invalid or neutral', () => {
  const verified = { kind: 'signed', signer, matches_sender: true, signature_verified: true, chain_trusted: true }
  assert.match(render({ smime: verified }), /<details class="mail-smime mail-smime--valid">/)
  assert.match(render({ smime: { ...verified, signature_verified: false } }), /<details class="mail-smime mail-smime--invalid">/)
  assert.match(render({ smime: { kind: 'signed', signer, matches_sender: true } }), /<details class="mail-smime">/)
})
