import test from 'node:test'
import assert from 'node:assert/strict'
import { lookupProviderForEmail as lookup } from './providerCatalog.js'

// Fixed expectations independent of the wizard data, including regional hosts.
const presets = [
    ['gmail.com', 'gmail', 'imap.gmail.com', 'smtp.gmail.com', '587'],
    ['outlook.com', 'outlook', 'outlook.office365.com', 'smtp-mail.outlook.com', '587'],
    ['office365.com', 'outlook', 'outlook.office365.com', 'smtp.office365.com', '587'],
    ['icloud.com', 'icloud', 'imap.mail.me.com', 'smtp.mail.me.com', '587'],
    ['fastmail.com', 'fastmail', 'imap.fastmail.com', 'smtp.fastmail.com'],
    ['yahoo.com.tr', 'yahoo', 'imap.mail.yahoo.com', 'smtp.mail.yahoo.com'],
    ['zoho.com', 'zoho', 'imap.zoho.com', 'smtp.zoho.com'],
    ['zoho.eu', 'zoho-eu', 'imap.zoho.eu', 'smtp.zoho.eu'],
    ['migadu.com', 'migadu', 'imap.migadu.com', 'smtp.migadu.com'],
    ['posteo.de', 'posteo', 'posteo.de', 'posteo.de', '587'],
    ['mailbox.org', 'mailbox-org', 'imap.mailbox.org', 'smtp.mailbox.org'],
    ['yandex.com.tr', 'yandex', 'imap.yandex.com', 'smtp.yandex.com'],
    ['gmx.com', 'gmx', 'imap.gmx.com', 'mail.gmx.com', '587'],
    ['gmx.de', 'gmx-dach', 'imap.gmx.net', 'mail.gmx.net', '587'],
    ['web.de', 'web-de', 'imap.web.de', 'smtp.web.de', '587'],
    ['aol.com', 'aol', 'imap.aol.com', 'smtp.aol.com'],
    ['mail.ru', 'mail-ru', 'imap.mail.ru', 'smtp.mail.ru'],
    ['ionos.com', 'ionos', 'imap.ionos.com', 'smtp.ionos.com'],
    ['privateemail.com', 'privateemail', 'mail.privateemail.com', 'mail.privateemail.com'],
    ['emailsrvr.com', 'rackspace', 'secure.emailsrvr.com', 'secure.emailsrvr.com'],
    ['orange.fr', 'orange', 'imap.orange.fr', 'smtp.orange.fr'],
    ['sfr.fr', 'sfr', 'imap.sfr.fr', 'smtp.sfr.fr'],
    ['kpnmail.nl', 'kpn', 'imap.kpnmail.nl', 'smtp.kpnmail.nl', '587'],
    ['runbox.com', 'runbox', 'mail.runbox.com', 'mail.runbox.com'],
    ['disroot.org', 'disroot', 'disroot.org', 'disroot.org', '587'],
    ['ik.me', 'infomaniak', 'mail.infomaniak.com', 'mail.infomaniak.com', '587'],
    ['gandi.net', 'gandi', 'mail.gandi.net', 'mail.gandi.net'],
    ['startmail.com', 'startmail', 'imap.startmail.com', 'smtp.startmail.com'],
    ['mail.com', 'mail-com', 'imap.mail.com', 'smtp.mail.com', '587'],
]

for (const [domain, id, incoming, outgoing, port = '465'] of presets) {
    test(`${domain} provides a complete encrypted pair and setup guidance`, () => {
        const result = lookup(`person@${domain}`)
        assert.equal(result.kind, 'preset')
        assert.equal(result.id, id)
        assert.equal(result.domain, domain)
        assert.ok(result.label && result.hint)
        assert.deepEqual(result.imap, { host: incoming, port: '993', security: 'SSL' })
        assert.deepEqual(result.smtp, { host: outgoing, port, security: port === '465' ? 'SSL' : 'STARTTLS' })
    })
}

test('normalizes only the domain and never retains the mailbox name', () => {
    const result = lookup('  ışık.öz+private@GMAIL.COM.  ')
    assert.deepEqual(result, lookup('x@gmail.com'))
    assert.doesNotMatch(JSON.stringify(result), /ışık|private/)
    assert.match(result.hint, /OAuth/)
    for (const domain of ['hotmail.com', 'live.com', 'outlook.com.tr', 'hotmail.com.tr']) {
        const microsoft = lookup('a@' + domain)
        assert.equal(microsoft.smtp.host, 'smtp-mail.outlook.com')
        assert.match(microsoft.hint, /OAuth2/)
    }
    assert.equal(lookup('a@googlemail.com').id, 'gmail')
    assert.equal(lookup('a@me.com').id, 'icloud')
    assert.equal(lookup('a@ya.ru').id, 'yandex')
})

test('only explicit Proton domains receive the local STARTTLS Bridge', () => {
    for (const domain of ['proton.me', 'pm.me', 'protonmail.ch', 'protonmail.com']) {
        const result = lookup('a@' + domain)
        assert.equal(result.kind, 'bridge')
        assert.deepEqual(result.imap, { host: '127.0.0.1', port: '1143', security: 'STARTTLS' })
        assert.deepEqual(result.smtp, { host: '127.0.0.1', port: '1025', security: 'STARTTLS' })
        assert.match(result.hint, /Bridge mailbox password/)
    }
})

test('Tuta always explains the limitation without proposing credentials or servers', () => {
    for (const domain of ['tuta.com', 'tuta.io', 'tutanota.com', 'tutanota.de', 'tutamail.com', 'keemail.me']) {
        const result = lookup('a@' + domain, 'natro')
        assert.equal(result.kind, 'unsupported')
        assert.equal(result.imap, null)
        assert.equal(result.smtp, null)
        assert.match(result.hint, /does not support IMAP/)
    }
})

test('hosting hints identify the plan and require manual review even on custom domains', () => {
    for (const [domain, id, brand] of [
        ['turhost.com', 'turhost', 'Turhost'],
        ['natro.com', 'natro', 'Natro'],
        ['isimtescil.net', 'isimtescil', 'İsimtescil'],
    ]) {
        const direct = lookup('a@' + domain)
        assert.equal(direct.id, id)
        assert.equal(direct.kind, 'manual')
        assert.ok(direct.hint.includes(brand))
        const custom = lookup('a@EXAMPLE.COM.TR', id)
        const host = id === 'natro' ? 'mail.kurumsaleposta.com' : 'mail.example.com.tr'
        assert.equal(custom.kind, 'manual')
        assert.deepEqual(custom.imap, { host, port: '993', security: 'SSL' })
        assert.deepEqual(custom.smtp, { host, port: '465', security: 'SSL' })
    }
    assert.equal(lookup('a@example.com', '__proto__'), null)
})

test('unknown domains and deceptive suffixes receive only their own cPanel / Plesk suggestion', () => {
    for (const domain of ['example.org', 'gmail.com.example.org', 'notgmail.com', 'sub.proton.me', 'xn--bcher-kva.de']) {
        const result = lookup('a@' + domain)
        assert.equal(result.kind, 'manual')
        assert.match(result.hint, /cPanel or Plesk/)
        assert.equal(result.imap.host, 'mail.' + domain)
        assert.equal(result.smtp.host, 'mail.' + domain)
    }
})

test('rejects malformed, ambiguous, local and oversized addresses without coercion', () => {
    for (const value of [
        undefined, null, false, 23, ['a@gmail.com'], { toString() { throw Error() } },
        '', ' ', '@gmail.com', 'a@', 'gmail.com', 'a@b@gmail.com', 'a b@gmail.com',
        '.a@gmail.com', 'a..b@domain.com', 'a.@domain.com', 'a@.com', 'a@a..com', 'a@gmail.com..',
        'a@ gmail.com', 'a@-bad.com', 'a@bad-.com', 'a@bad_domain.com', 'a@Kpnmail.nl',
        'a@localhost', 'a@x.local', 'a@x.internal', 'a@x.localhost', 'a@127.0.0.1', 'a@[::1]',
        'a@gmail.com:443', 'a@https://gmail.com', 'a@gmail.com/path', 'a@evil.com#gmail.com',
        'a@gmail.com\r\n', 'a@evil\0.com', 'a@\u202egmail.com', 'a@gmaіl.com',
        'a'.repeat(65) + '@example.com', 'a@' + 'b'.repeat(64) + '.com', 'a@' + 'b.'.repeat(126) + 'com',
    ]) assert.equal(lookup(value), null)
})

test('lookups are offline and results are detached from other calls and aliases', (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'))
    const result = lookup('a@gmail.com')
    result.imap.host = 'changed'
    result.smtp.security = 'NONE'
    result.hint = ''
    assert.equal(lookup('a@googlemail.com').imap.host, 'imap.gmail.com')
    assert.equal(lookup('a@gmail.com').smtp.security, 'STARTTLS')
    assert.ok(lookup('a@gmail.com').hint)
    lookup('a@example.com')
    lookup('a@tuta.io')
    assert.equal(fetch.mock.callCount(), 0)
})
