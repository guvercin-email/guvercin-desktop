import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createInstance } from 'i18next'
import { act, createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import {
    decryptPgpMessage,
    detectPgpBlock,
    detectPgpInMail,
    discoverPgpKey,
} from '../utils/pgpApi.js'

// react-dom checks for a DOM once at import time; without one it ignores input events.
const bootstrap = new JSDOM('')
Object.assign(globalThis, { window: bootstrap.window, document: bootstrap.window.document })
const { createRoot } = await import('react-dom/client')
delete globalThis.window
delete globalThis.document

register('../../scripts/jsx-loader.mjs', import.meta.url)
const { default: PgpKeyManager, PgpMessageBanner } = await import('./PgpKeyManager.jsx')

const i18n = createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: {} } } })

const FINGERPRINT = '51E84FBFBCD4AF80090386D52AD72CCA2C39F415'
const ARMORED_KEY = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmDMEayQHUx\n=hxUH\n-----END PGP PUBLIC KEY BLOCK-----\n'
const ENCRYPTED_MSG = '-----BEGIN PGP MESSAGE-----\n\nhQEMA1234567890\n-----END PGP MESSAGE-----'
const SIGNED_MSG = '-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\nHello!\n-----BEGIN PGP SIGNATURE-----\n\niQEz\n-----END PGP SIGNATURE-----'

async function mount(t, element) {
    const { window } = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
    const oldGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        HTMLElement: globalThis.HTMLElement,
        HTMLInputElement: globalThis.HTMLInputElement,
        Event: globalThis.Event,
        IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    }
    Object.assign(globalThis, {
        window,
        document: window.document,
        HTMLElement: window.HTMLElement,
        HTMLInputElement: window.HTMLInputElement,
        Event: window.Event,
        IS_REACT_ACT_ENVIRONMENT: true,
    })
    const root = createRoot(window.document.querySelector('#root'))
    t.after(() => {
        act(() => root.unmount())
        window.close()
        Object.assign(globalThis, oldGlobals)
    })
    const render = (next) => act(async () => {
        root.render(createElement(I18nextProvider, { i18n }, next))
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await render(element)
    return { rootEl: window.document.querySelector('#root'), window, render }
}

function setInputValue(window, input, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
}

test('discoverPgpKey and decryptPgpMessage call the expected endpoints', async (t) => {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const pathname = new URL(url).pathname
        const body = options.body ? JSON.parse(options.body) : undefined
        calls.push([options.method, pathname, body])
        if (pathname.endsWith('/keys/discover')) {
            return Response.json({
                found: true,
                source: 'wkd',
                fingerprint: FINGERPRINT,
                user_ids: [{ raw: 'Ada <ada@example.test>', name: 'Ada', email: 'ada@example.test' }],
                armored_key: ARMORED_KEY,
                imported: false,
            })
        }
        if (pathname.endsWith('/decrypt')) {
            return Response.json({
                decrypted: true,
                plaintext: 'Secret hello',
                signature_valid: true,
                signer_fingerprint: FINGERPRINT,
            })
        }
        return Response.json({ status: 'ok' })
    })

    const discovered = await discoverPgpKey(4, '  ada@example.test  ')
    assert.equal(discovered.found, true)
    assert.equal(discovered.source, 'wkd')

    const decrypted = await decryptPgpMessage(4, ENCRYPTED_MSG)
    assert.equal(decrypted.decrypted, true)
    assert.equal(decrypted.plaintext, 'Secret hello')

    assert.deepEqual(calls, [
        ['POST', '/api/pgp/4/keys/discover', { email: 'ada@example.test' }],
        ['POST', '/api/pgp/4/decrypt', { armored_message: ENCRYPTED_MSG }],
    ])
    assert.throws(() => discoverPgpKey(4, '   '), TypeError)
})

test('detectPgpBlock and detectPgpInMail identify encrypted and signed messages', () => {
    assert.equal(detectPgpBlock('Just a normal email.'), null)
    const enc = detectPgpBlock(`Intro\n${ENCRYPTED_MSG}\nFooter`)
    assert.equal(enc.kind, 'encrypted')
    assert.equal(enc.block, ENCRYPTED_MSG)

    const sig = detectPgpInMail('', `<pre>${SIGNED_MSG}</pre>`)
    assert.equal(sig.kind, 'signed')
    assert.match(sig.block, /^-----BEGIN PGP SIGNED MESSAGE-----/)
})

test('PgpKeyManager discovers a key via WKD, previews it, and imports only on confirmation', async (t) => {
    const calls = []
    let storedKeys = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const pathname = new URL(url).pathname
        const body = options.body ? JSON.parse(options.body) : undefined
        calls.push([options.method, pathname, body])
        if (pathname.endsWith('/status')) {
            return Response.json({ gpg_available: true, gpg_version: '2.4.7', key_count: storedKeys.length })
        }
        if (pathname.endsWith('/keys') && options.method === 'GET') {
            return Response.json({ keys: storedKeys })
        }
        if (pathname.endsWith('/keys/discover')) {
            return Response.json({
                found: true,
                source: 'wkd',
                fingerprint: FINGERPRINT,
                key_id: '2AD72CCA2C39F415',
                algorithm: 'EdDSA (Ed25519)',
                created_at: '2026-12-17T16:01:23Z',
                user_ids: [{ raw: 'Ada Lovelace <ada@example.test>', name: 'Ada Lovelace', email: 'ada@example.test' }],
                armored_key: ARMORED_KEY,
                imported: false,
            })
        }
        if (pathname.endsWith('/keys/import')) {
            const key = {
                fingerprint: FINGERPRINT,
                key_id: '2AD72CCA2C39F415',
                email: 'ada@example.test',
                display_name: 'Ada Lovelace',
                algorithm: 'EdDSA (Ed25519)',
                created_at: '2026-12-17T16:01:23Z',
            }
            storedKeys = [key]
            return Response.json({ keys: [key], imported: 1, updated: 0 })
        }
        return Response.json({ status: 'ok' })
    })

    const { rootEl, window } = await mount(t, createElement(PgpKeyManager, { accountId: 1 }))

    const emailInput = rootEl.querySelector('input[type="email"]')
    assert.ok(emailInput)
    await act(async () => {
        setInputValue(window, emailInput, 'ada@example.test')
    })

    const discoverBtn = [...rootEl.querySelectorAll('button')].find((b) => b.textContent === 'Discover Key')
    assert.ok(discoverBtn)
    await act(async () => {
        discoverBtn.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // Preview is shown and no import call has happened yet.
    assert.match(rootEl.textContent, /Found via WKD/)
    assert.match(rootEl.textContent, /51E8 4FBF BCD4 AF80/)
    assert.equal(calls.some(([, path]) => path.endsWith('/keys/import')), false)

    const importBtn = [...rootEl.querySelectorAll('button')].find((b) => b.textContent === 'Import Discovered Key')
    assert.ok(importBtn)
    await act(async () => {
        importBtn.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
    })

    assert.equal(calls.some(([, path]) => path.endsWith('/keys/import')), true)
})

test('PgpMessageBanner renders nothing for plain messages', async (t) => {
    const plain = await mount(t, createElement(PgpMessageBanner, { accountId: 1, plainBody: 'Hello world' }))
    assert.equal(plain.rootEl.textContent, '')
})

test('PgpMessageBanner decrypts encrypted messages via GPG', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        decrypted: true,
        plaintext: 'Decoded secret content',
        signature_valid: true,
        signer_fingerprint: FINGERPRINT,
    }))

    const enc = await mount(t, createElement(PgpMessageBanner, { accountId: 1, plainBody: ENCRYPTED_MSG }))
    const decryptBtn = [...enc.rootEl.querySelectorAll('button')].find((b) => b.textContent === 'Decrypt with GPG')
    assert.ok(decryptBtn)
    await act(async () => {
        decryptBtn.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.match(enc.rootEl.textContent, /Decrypted with GnuPG/)
    assert.match(enc.rootEl.textContent, /Valid signature/)
    assert.match(enc.rootEl.textContent, /Decoded secret content/)
})

test('PgpMessageBanner verifies clearsigned messages', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        status: 'ok',
        result: 'good',
        fingerprint: FINGERPRINT,
        signer: { display_name: 'Ada Lovelace', email: 'ada@example.test', fingerprint: FINGERPRINT },
    }))

    const sig = await mount(t, createElement(PgpMessageBanner, { accountId: 1, plainBody: SIGNED_MSG }))
    const verifyBtn = [...sig.rootEl.querySelectorAll('button')].find((b) => b.textContent === 'Verify signature')
    assert.ok(verifyBtn)
    await act(async () => {
        verifyBtn.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.match(sig.rootEl.textContent, /Valid OpenPGP signature/)
    assert.match(sig.rootEl.textContent, /Ada Lovelace/)
})

test('PgpMessageBanner drops a decryption that finishes after the message changed', async (t) => {
    let finish
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { finish = resolve }))
    const otherMessage = ENCRYPTED_MSG.replace('hQEMA1234567890', 'hQEMA0987654321')
    const banner = await mount(t, createElement(PgpMessageBanner, { accountId: 1, plainBody: ENCRYPTED_MSG }))
    const decrypt = () => [...banner.rootEl.querySelectorAll('button')]
        .find((b) => /^(Decrypt with GPG|Decrypting…)$/.test(b.textContent))
    await act(async () => { decrypt().click() })
    assert.equal(decrypt().textContent, 'Decrypting…')

    await banner.render(createElement(PgpMessageBanner, { accountId: 1, plainBody: otherMessage }))
    assert.equal(decrypt().textContent, 'Decrypt with GPG')
    await act(async () => {
        finish(Response.json({ decrypted: true, plaintext: 'Secret of the first message' }))
        await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.doesNotMatch(banner.rootEl.textContent, /Secret of the first message|Decrypted with GnuPG/)
    assert.equal(decrypt().disabled, false)
})

test('PgpKeyManager names fingerprints with text that screen readers read', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const pathname = new URL(url).pathname
        if (pathname.endsWith('/status')) return Response.json({ gpg_available: false, key_count: 1 })
        if (pathname.endsWith('/keys') && options.method === 'GET') {
            return Response.json({ keys: [{
                fingerprint: FINGERPRINT, key_id: '2AD72CCA2C39F415', email: 'ada@example.test',
                display_name: 'Ada Lovelace', algorithm: 'EdDSA (Ed25519)', created_at: '2026-12-17T16:01:23Z',
            }] })
        }
        return Response.json({})
    })
    const { rootEl } = await mount(t, createElement(PgpKeyManager, { accountId: 1 }))
    const code = rootEl.querySelector('.pgp-keys__fingerprint')
    assert.ok(code)
    // aria-label is not allowed on <code>, so screen readers would skip it.
    assert.equal(code.hasAttribute('aria-label'), false)
    assert.match(code.textContent, /^Fingerprint: 51E8 4FBF/)
})
