import { classifyArmoredKey, MAX_KEY_FILE_BYTES } from '../utils/pgpApi.js'

const SAMPLE_ARMOR = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEayQHUxYJKwYBBAHaRw8BAQdAdX6i0pHFi3BzF7nq6bTGHwpG2SIvEaq6Mbhe
sRoulSq0JkFkYSBMb3ZlbGFjZSAodGVzdCkgPGFkYUBleGFtcGxlLnRlc3Q+iK8E
ExYKAFcWIQRR6E+/vNSvgAkDhtUq1yzKLDn0FQUCayQHUxsUgAAAAAAEAA5tYW51
MiwyLjUrMS4xMiwwLDMCGwMFCwkIBwICIgIGFQoJCAsCBBYCAwECHgcCF4AACgkQ
Ktcsyiw59BVlVQD9GWoRehy35Ei/crUMTNDL0GOklnxnqmXMoaopymtr+pMBAK3E
VYDZjifBIgh+jx3rysk/pgPNvhFDeTPeo5u0Ia4HuDgEayQHZBIKKwYBBAGXVQEF
AQEHQCsE14HZiLXJDG3xzzR49+lHqmJwmB6OW385Vh9lp/IAAwEIB4iUBBgWCgA8
FiEEUehPv7zUr4AJA4bVKtcsyiw59BUFAmskB2QbFIAAAAAABAAObWFudTIsMi41
KzEuMTIsMCwzAhsMAAoJECrXLMosOfQVdG8A/idGLRME4mRuNZBP7Lb1zgB+JRNR
qCZmQgOIml+k0eJUAP481Lb/Tb4lw2420y37cvbHQPmM16OztArwUyS0E6FoBA==
=SfXX
-----END PGP PUBLIC KEY BLOCK-----`
const SAMPLE_KEY = {
  id: 1,
  email: 'ada@example.test',
  display_name: 'Ada Lovelace',
  fingerprint: '51E84FBFBCD4AF80090386D52AD72CCA2C39F415',
  key_id: '2AD72CCA2C39F415',
  algorithm: 'EdDSA (Ed25519)',
  user_ids: [{ raw: 'Ada Lovelace <ada@example.test>', name: 'Ada Lovelace', email: 'ada@example.test' }],
  created_at: new Date(1797523283 * 1000).toISOString(),
  imported_at: '2026-12-17T00:00:00Z',
}

const MODEL = 'guvercin-demo'
const ASSIST_RESULTS = new Map([
  ['summarize', 'Demo summary: The team is reviewing the roadmap before Friday.'],
  ['action_items', 'Demo action item: Review the roadmap before Friday.'],
  ['draft_reply', 'Demo draft: Thanks for the update. I’ll review the roadmap before Friday.'],
])

export function registerSecurityRoutes(add, { accountId, json, notFound }) {
  let key = SAMPLE_KEY
  const pgp = (method, path, handler) => add(method, `/api/pgp/:id/${path}`,
    (_method, params, body) => params[0] === String(accountId) ? handler(params, body) : notFound())
  const unavailable = () => json({
    status: 'gpg_unavailable',
    message: 'GnuPG is unavailable in the browser demo.',
  }, 503)

  pgp('GET', 'status', () => json({ gpg_available: false, gpg_version: null, key_count: Number(Boolean(key)) }))
  pgp('GET', 'keys', () => json({ keys: key ? [key] : [] }))
  pgp('POST', 'keys/import', (_params, body) => {
    const armor = String(body?.armored_key ?? '').trim().replaceAll('\r\n', '\n')
    if (new TextEncoder().encode(armor).length > MAX_KEY_FILE_BYTES) return json({ code: 'too_large' }, 400)
    if (classifyArmoredKey(armor) === 'private') return json({ code: 'private_key' }, 400)
    if (armor !== SAMPLE_ARMOR) {
      return json({ message: 'This demo can only import its sample key.' }, 422)
    }
    const updated = Number(Boolean(key))
    key = SAMPLE_KEY
    return json({ keys: [key], imported: 1 - updated, updated })
  })
  pgp('DELETE', 'keys/:fingerprint', (params) => {
    if (!key || params[1].toUpperCase() !== key.fingerprint) return notFound()
    key = null
    return json({ status: 'ok' })
  })
  pgp('POST', 'keys/discover', (_params, body) => {
    const email = String(body?.email ?? '').trim()
    if (!email) return json({ message: 'An email address is required.' }, 400)
    return json({
      found: true,
      source: 'wkd',
      fingerprint: SAMPLE_KEY.fingerprint,
      key_id: SAMPLE_KEY.key_id,
      algorithm: SAMPLE_KEY.algorithm,
      created_at: SAMPLE_KEY.created_at,
      user_ids: SAMPLE_KEY.user_ids,
      armored_key: SAMPLE_ARMOR,
      imported: false,
    })
  })
  pgp('POST', 'decrypt', (_params, body) => {
    if (!String(body?.armored_message ?? '').includes('-----BEGIN PGP MESSAGE-----')) {
      return json({ message: 'Provide an ASCII-armored OpenPGP encrypted message.' }, 400)
    }
    return json({
      decrypted: true,
      plaintext: 'Hi,\n\nThe signed contract is in the shared folder. The access code for the archive is 4417-HARBOUR.\nPlease delete this message once you have it.\n\n— Ada',
      signature_valid: true,
      signer_fingerprint: SAMPLE_KEY.fingerprint,
      signer_user_id: SAMPLE_KEY.user_ids[0].raw,
    })
  })
  pgp('POST', 'encrypt', unavailable)
  pgp('POST', 'verify', unavailable)

  function localAi(path, handler) {
    add('POST', `/api/local-ai/${path}`, (_method, _params, body) => {
      const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]+)\/?$/.exec(body?.endpoint_url)
      if (!match || match[0] !== body.endpoint_url || +match[2] < 1 || +match[2] > 65535) {
        return json({ code: 'invalid_endpoint' }, 400)
      }
      if (!['ollama', 'openai_compat'].includes(body.provider)) return json({ code: 'invalid_input' }, 400)
      return handler(body)
    })
  }

  localAi('models', () => json({ models: [MODEL] }))
  localAi('assist', ({ model, task }) => {
    if (model !== MODEL) return json({ code: 'model_unavailable' }, 502)
    const result = ASSIST_RESULTS.get(task)
    return result ? json({ result, model, task }) : json({ code: 'invalid_input' }, 400)
  })
}
