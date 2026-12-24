import assert from 'node:assert/strict'
import test from 'node:test'
import { sanitizeLink } from './linkSanitizer.js'

test('removes every supported tracking key, including repeated and encoded keys', () => {
  const tracking = [
    'UTM_Source', 'utm_medium', 'utm_custom', '%75tm_content', 'FbClId', 'gclid',
    'dclid', 'gbraid', 'wbraid', 'msclkid', 'mc_eid', 'mc_cid', 'yclid', 'igshid',
    '_hsenc', '_hsmi', 'mkt_tok', 'vero_id', 'oly_enc_id', 'oly_anon_id',
  ]
  const fields = tracking.map((key) => `${key}=some-value`).join('&')
  assert.equal(sanitizeLink(`https://example.test/?${fields}&fbclid=again#section`), 'https://example.test/#section')
  assert.equal(sanitizeLink('//example.test?utm_campaign&gclid='), '//example.test')
})

test('preserves surviving bytes, order, duplicates, empty fields and fragments', () => {
  const input = 'HTTPS://EXAMPLE.test:443/a%2fb?tag=a%20b&&gclid=x&tag=a+b&ref&empty=&x=%2b#?utm_source=keep'
  const clean = 'HTTPS://EXAMPLE.test:443/a%2fb?tag=a%20b&&tag=a+b&ref&empty=&x=%2b#?utm_source=keep'
  assert.equal(sanitizeLink(input), clean)
  assert.equal(sanitizeLink(clean), clean)
  assert.equal(sanitizeLink('https://example.test?yclid=x&'), 'https://example.test?')
  assert.equal(sanitizeLink('https://example.test#section?utm_source=fragment'), 'https://example.test#section?utm_source=fragment')
})

test('leaves malformed, double-encoded and similar keys as written', () => {
  const fields = 'utm_%ZZ=1&%FF=2&%2575tm_source=3&not_utm_source=4&igshid_extra=5&utmid=6'
  assert.equal(sanitizeLink(`https://example.test/?${fields}&utm_source=remove`), `https://example.test/?${fields}`)
})

test('preserves functional authentication, reset, calendar and payment fields', () => {
  const examples = [
    'login?redirect=%2Fhome%3Futm_source%3Dinner&token=A%2BB',
    'recover?token=A%2Fb&email=p%2Balias%40example.test',
    'calendar?event_id=12&start=2027-01-01T09%3A00%3A00%2B03%3A00&tz=Europe%2FIstanbul',
    'payment?session_id=abc&amount=10.00&ref=invoice-2&return_url=%2Fpaid',
  ]
  for (const suffix of examples) {
    const original = `https://example.test/${suffix}`
    assert.equal(sanitizeLink(`${original}&mkt_tok=x`), original)
  }
})

test('preserves the entire query on signed links, sensitive routes and security wrappers', () => {
  for (const url of [
    'https://example.test/file?X-Amz-Signature=abc&utm_source=mail',
    'https://example.test/file?X-Goog-Signature=abc&utm_source=mail',
    'https://example.test/file?sv=1&%73ig=a%2B2&utm_source=mail',
    'https://example.test/calendar.ics?signature=123&fbclid=x',
    'https://example.test/reset-password?token=123&fbclid=x',
    'https://example.test/password/reset?token=123&fbclid=x',
    'https://example.test/magic-link?token=123&fbclid=x',
    'https://example.test/unsubscribe?id=123&mc_eid=x',
    'https://example.test/oauth/callback?code=a%2Bb&state=A&gclid=x',
    'https://example.test/callback?code=a%2Bb&state=A&gclid=x',
    'https://region.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.test&gclid=x',
    'https://urldefense.proofpoint.com/v2/url?u=abc&fbclid=x',
  ]) assert.equal(sanitizeLink(url), url)
})

test('leaves non-web, invalid and credential-bearing inputs alone', () => {
  for (const url of [
    undefined, null, '', 'mailto:me@example.test?utm_source=a', 'tel:555?gclid=x',
    'javascript:alert(1)', 'file:///tmp?gclid=x', '/local?utm_source=a',
    'https://[bad]?utm_source=a', 'https://user:pass@example.test?utm_source=a',
    'https://example.test/a b?utm_source=a', 'https://example.test\\bad?utm_source=a',
  ]) assert.equal(sanitizeLink(url), url)
})
