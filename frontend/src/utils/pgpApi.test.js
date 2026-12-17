import assert from 'node:assert/strict'
import test from 'node:test'
import {
    classifyArmoredKey,
    deletePgpKey,
    encryptPgpMessage,
    formatFingerprint,
    getPgpStatus,
    importPgpKey,
    listPgpKeys,
    MAX_KEY_FILE_BYTES,
    normalizeFingerprint,
    readKeyFile,
    verifyPgpMessage,
} from './pgpApi.js'

const FINGERPRINT = '51E84FBFBCD4AF80090386D52AD72CCA2C39F415'
const ARMORED = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmDMEayQHUx\n=hxUH\n-----END PGP PUBLIC KEY BLOCK-----\n'

function mockFetch(t, respond) {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.cache, 'no-store')
        const body = options.body === undefined ? undefined : JSON.parse(options.body)
        if (body !== undefined) {
            assert.equal(new Headers(options.headers).get('Content-Type'), 'application/json')
        }
        calls.push([options.method, new URL(url).pathname, body])
        return respond(new URL(url).pathname, options.method)
    })
    return calls
}

test('calls every OpenPGP endpoint with the account and the expected body', async (t) => {
    const key = { fingerprint: FINGERPRINT, email: 'ada@example.test', display_name: 'Ada Lovelace' }
    const calls = mockFetch(t, (path, method) => {
        if (path.endsWith('/status')) return Response.json({ gpg_available: true, gpg_version: '2.5.22', key_count: 1 })
        if (path.endsWith('/keys') && method === 'GET') return Response.json({ keys: [key] })
        if (path.endsWith('/import')) return Response.json({ keys: [key], imported: 1, updated: 0 })
        if (path.endsWith('/encrypt')) return Response.json({ status: 'ok', armored_message: '-----BEGIN PGP MESSAGE-----' })
        if (path.endsWith('/verify')) return Response.json({ status: 'ok', result: 'good', fingerprint: FINGERPRINT })
        return Response.json({ status: 'ok' })
    })

    assert.deepEqual(await getPgpStatus(7), { gpg_available: true, gpg_version: '2.5.22', key_count: 1 })
    assert.deepEqual(await listPgpKeys(7), [key])
    assert.equal((await importPgpKey(7, ARMORED)).imported, 1)
    await deletePgpKey(7, '51e8 4fbf bcd4 af80 0903 86d5 2ad7 2cca 2c39 f415')
    assert.equal((await encryptPgpMessage(7, new Set(['ada@example.test']), 'hi')).status, 'ok')
    assert.equal((await verifyPgpMessage(7, '-----BEGIN PGP SIGNED MESSAGE-----')).result, 'good')

    assert.deepEqual(calls, [
        ['GET', '/api/pgp/7/status', undefined],
        ['GET', '/api/pgp/7/keys', undefined],
        ['POST', '/api/pgp/7/keys/import', { armored_key: ARMORED }],
        ['DELETE', `/api/pgp/7/keys/${FINGERPRINT}`, undefined],
        ['POST', '/api/pgp/7/encrypt', { recipient_emails: ['ada@example.test'], plaintext: 'hi' }],
        ['POST', '/api/pgp/7/verify', { signed_message: '-----BEGIN PGP SIGNED MESSAGE-----' }],
    ])
})

test('turns backend failures into errors with a stable code', async (t) => {
    let respond
    mockFetch(t, () => respond())

    respond = () => Response.json(
        { status: 'gpg_unavailable', message: 'GnuPG is not installed.' },
        { status: 503 },
    )
    await assert.rejects(verifyPgpMessage(1, 'x'), { code: 'gpg_unavailable', httpStatus: 503 })

    respond = () => Response.json(
        { status: 'error', code: 'missing_keys', message: 'No key', missing: ['eve@example.test'] },
        { status: 400 },
    )
    await assert.rejects(encryptPgpMessage(1, ['eve@example.test'], 'x'), (error) => {
        assert.equal(error.code, 'missing_keys')
        assert.deepEqual(error.missing, ['eve@example.test'])
        return true
    })

    respond = () => Response.json({ status: 'error', code: 'private_key', message: 'Private' }, { status: 400 })
    await assert.rejects(importPgpKey(1, 'x'), { code: 'private_key', message: 'Private' })

    respond = () => new Response('oops', { status: 500 })
    await assert.rejects(listPgpKeys(1), { code: 'request_failed', message: 'OpenPGP request failed (500)' })

    // Nothing is sent without an account or for a malformed fingerprint.
    assert.throws(() => getPgpStatus(null), TypeError)
    assert.throws(() => deletePgpKey(1, 'ABCD'), TypeError)
})

test('formats and normalizes fingerprints in groups of four', () => {
    assert.equal(formatFingerprint(FINGERPRINT), '51E8 4FBF BCD4 AF80 0903 86D5 2AD7 2CCA 2C39 F415')
    assert.equal(formatFingerprint('2ad72cca2c39f415'), '2AD7 2CCA 2C39 F415')
    assert.equal(formatFingerprint(' 51e8 4fbf '), '51E8 4FBF')
    assert.equal(formatFingerprint(null), '')
    assert.equal(normalizeFingerprint(formatFingerprint(FINGERPRINT).toLowerCase()), FINGERPRINT)
    assert.equal(normalizeFingerprint('2AD72CCA2C39F415'), '')
    assert.equal(normalizeFingerprint('Z'.repeat(40)), '')
})

test('classifies pasted armor and reads key files', async () => {
    assert.equal(classifyArmoredKey(`My key:\n${ARMORED}`), 'public')
    assert.equal(classifyArmoredKey('-----BEGIN PGP PRIVATE KEY BLOCK-----'), 'private')
    assert.equal(classifyArmoredKey('-----BEGIN PGP SECRET KEY BLOCK-----'), 'private')
    assert.equal(classifyArmoredKey('-----BEGIN PGP MESSAGE-----'), 'invalid')
    assert.equal(classifyArmoredKey(undefined), 'invalid')

    assert.equal(await readKeyFile(new Blob([ARMORED])), ARMORED)
    await assert.rejects(readKeyFile({ size: MAX_KEY_FILE_BYTES + 1 }), { code: 'too_large' })
    await assert.rejects(readKeyFile(null), TypeError)
})
