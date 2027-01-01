import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeSenderTrust } from './senderTrust.js'

const clean = { riskLevel: 'none', signals: [] }
const codes = result => result.signals.map(signal => signal.code)

test('missing fields, malformed addresses and the empty reverse path are harmless', () => {
    for (const value of [undefined, null, 42, {}, [], '', '<>', 'no-at', 'a@@b.org', 'ab@.com',
        'a@company..com', 'a@-company.com', 'a@evil.test/path', 'a@x.test:80', 'a@x.test#company.com',
        'a@x.test\nBcc: b@elsewhere.org', 'a@x.\u202etest', 'a@' + 'a'.repeat(64) + '.com']) {
        assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@company.com', replyTo: value, returnPath: value }), clean)
    }
    assert.deepEqual(analyzeSenderTrust(), clean)
    assert.deepEqual(analyzeSenderTrust(null), clean)
    assert.deepEqual(analyzeSenderTrust({ fromName: 'ceo@company.com', knownDomains: {} }), clean)
})

test('identical sender, case, trailing dot and equivalent Unicode forms are normalized', () => {
    assert.deepEqual(analyzeSenderTrust({
        fromName: 'Support (team@xn--irket-idb.com.tr)',
        fromEmail: '  Team@Şirket.COM.TR.  ',
        replyTo: 'Support <help@destek.s\u0327irket。com.tr>',
        returnPath: '<>',
        knownDomains: ['xn--irket-idb.com.tr', 'sirket.com.tr'],
    }), clean)
})

test('a displayed address can impersonate another mailbox even at the same domain', () => {
    for (const input of [
        { fromEmail: '"ceo@company.com" <attacker@evil.tld>' },
        { fromEmail: 'attacker@evil.tld', fromName: 'Finance (ceo@company.com)' },
        { from_address: 'attacker@evil.tld', from_name: 'attacker@evil.tld or <ceo@company.com>' },
        { fromEmail: 'attacker@evil.tld', fromDisplayName: 'ceo@comp\u200bany.com' },
    ]) {
        assert.deepEqual(analyzeSenderTrust(input), {
            riskLevel: 'high',
            signals: [{
                code: 'display_name_spoof', severity: 'high',
                detail: { displayName: 'ceo@company.com', from: 'attacker@evil.tld' },
            }],
        })
    }
    assert.equal(analyzeSenderTrust({ fromEmail: 'other@company.com', fromName: 'ceo@company.com' }).riskLevel, 'high')
    assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@company.com', fromName: 'Customer support @ company' }), clean)
})

test('Reply-To compares registrable domains, including private suffixes and deceptive subdomains', () => {
    for (const [from, reply] of [
        ['example.org', 'example.org.evil.tld'],
        ['mail.company.co.uk', 'payments.other.co.uk'],
        ['bank.com.tr', 'other.com.tr'],
        ['team.github.io', 'other.github.io'],
        ['example.com', 'example.net'],
    ]) {
        assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@' + from, replyTo: '"Accounts, Ltd" <b@' + reply + '>' }), {
            riskLevel: 'caution',
            signals: [{
                code: 'reply_to_mismatch', severity: 'caution',
                detail: { from: 'a@' + from, replyTo: 'b@' + reply },
            }],
        })
    }
    assert.deepEqual(analyzeSenderTrust({
        fromEmail: 'sales@new.company.co.uk',
        replyToEmail: 'returns@help.company.co.uk',
        returnPath: '<bounce+123@mailer.example.net>',
    }), clean)
})

test('ambiguous From and Reply-To headers never select an arbitrary recipient', () => {
    for (const list of ['a@one.test, b@two.test', 'A <a@one.test>, B <b@two.test>', ['a@one.test', 'b@two.test']]) {
        assert.deepEqual(analyzeSenderTrust({ fromEmail: list, replyTo: 'x@three.test' }), clean)
        assert.deepEqual(analyzeSenderTrust({ fromEmail: 'x@three.test', replyTo: list }), clean)
    }
})

test('mixed scripts within a label expose the Unicode and ASCII spelling', () => {
    assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@аpple.com' }), {
        riskLevel: 'high',
        signals: [{
            code: 'mixed_script', severity: 'high',
            detail: { from: 'аpple.com', punycode: 'xn--pple-43d.com' },
        }],
    })
    for (const name of ['pαypal.com', 'аpple.mail.org', 'рaypal.com', 'sіrket.com.tr']) {
        assert.deepEqual(codes(analyzeSenderTrust({ fromEmail: 'a@' + name })), ['mixed_script'])
    }
    for (const name of ['şirket.com.tr', 'пример.com', 'mail.пример.рф', '例え.テスト', 'bücher.de', 'xn-mail.com']) {
        assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@' + name }), clean)
    }
})

test('Punycode alone is a spelling check, while encoded mixed scripts are high risk', () => {
    assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@XN--BCHER-KVA.de', replyTo: 'b@bücher.de' }), {
        riskLevel: 'caution',
        signals: [{
            code: 'punycode_domain', severity: 'caution',
            detail: { from: 'bücher.de', punycode: 'xn--bcher-kva.de' },
        }],
    })
    const result = analyzeSenderTrust({ fromEmail: 'user@mail.xn--pple-43d.com' })
    assert.equal(result.riskLevel, 'high')
    assert.deepEqual(codes(result), ['punycode_domain', 'mixed_script'])
    assert.equal(result.signals[1].detail.from, 'mail.аpple.com')
    const reply = analyzeSenderTrust({ from: 'a@bücher.de', replyTo: 'b@xn--bcher-kva.de' })
    assert.deepEqual(codes(reply), ['punycode_domain'])
    assert.equal(reply.signals[0].detail.replyTo, 'bücher.de')
})

test('whole-script Cyrillic impersonation matches a contact without mixing scripts', () => {
    for (const name of ['аррӏе.com', 'xn--80ak6aa92e.com']) {
        const result = analyzeSenderTrust({ fromEmail: 'x@' + name, knownContactDomains: new Set(['apple.com']) })
        assert.equal(result.riskLevel, 'high')
        assert.deepEqual(result.signals.at(-1), {
            code: 'lookalike_domain', severity: 'high',
            detail: { from: 'аррӏе.com', punycode: 'xn--80ak6aa92e.com', contact: 'apple.com' },
        })
    }
})

test('one edit and visual substitutions work in either direction, including combined substitutions', () => {
    for (const [domain, contact] of [
        ['paypol.com', 'paypal.com'], ['paypaal.com', 'paypal.com'], ['paypl.com', 'paypal.com'],
        ['example.co', 'example.com'], ['xcompany.co.uk', 'company.co.uk'],
        ['arnazon.com', 'amazon.com'], ['paypa1.com', 'paypal.com'], ['g00g1e.com', 'google.com'],
        ['rnicr0s0ft.com', 'microsoft.com'], ['mail.arnaz0n.com.tr', 'amazon.com.tr'],
    ]) {
        const result = analyzeSenderTrust({ fromEmail: 'a@' + domain, knownDomains: ['x@inbox.' + contact] })
        assert.deepEqual(result, {
            riskLevel: 'high',
            signals: [{ code: 'lookalike_domain', severity: 'high', detail: { from: domain, contact } }],
        })
        assert.equal(analyzeSenderTrust({ fromEmail: 'a@' + contact, knownDomains: [domain] }).riskLevel, 'high')
    }
})

test('exact matches take priority over near misses, and unrelated domains stay quiet', () => {
    const knownDomains = [null, {}, 'invalid', 'example.com', 'a@MAIL.EXAMP1E.com.', 'example.com']
    for (const domain of ['examp1e.com', 'sub.example.com', 'exaple.org', 'exaamplee.com', 'example.com.other.org']) {
        assert.deepEqual(analyzeSenderTrust({ fromEmail: 'a@' + domain, knownDomains }), clean)
    }
})

test('all sources are checked independently, and a repeated domain only triggers once', () => {
    const result = analyzeSenderTrust({
        from_address: 'a@company.com',
        reply_to: 'b@g00gle.com',
        return_path: '<bounce@arnazon.com>',
        knownDomains: ['google.com', 'amazon.com'],
    })
    assert.equal(result.riskLevel, 'high')
    assert.deepEqual(codes(result), ['reply_to_mismatch', 'lookalike_domain', 'lookalike_domain'])
    assert.deepEqual(result.signals[1].detail, { replyTo: 'g00gle.com', contact: 'google.com' })
    assert.deepEqual(result.signals[2].detail, { returnPath: 'arnazon.com', contact: 'amazon.com' })
    const repeated = analyzeSenderTrust({
        fromEmail: 'a@xn--pple-43d.com', replyTo: 'b@аpple.com', returnPath: '<x@xn--pple-43d.com>',
    })
    assert.deepEqual(codes(repeated), ['punycode_domain', 'mixed_script'])
})

test('analysis is local, deterministic and independent of contact order', t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('network access'))
    const knownDomains = Object.freeze(['food.com', 'fool.com', 'foal.com'])
    const data = Object.freeze({ fromEmail: 'a@foo1.com', knownDomains })
    const first = analyzeSenderTrust(data)
    assert.equal(first.signals[0].detail.contact, 'fool.com')
    assert.deepEqual(analyzeSenderTrust(data), first)
    assert.deepEqual(analyzeSenderTrust({ ...data, knownDomains: [...knownDomains].reverse() }), first)
    assert.equal(fetch.mock.callCount(), 0)
})
