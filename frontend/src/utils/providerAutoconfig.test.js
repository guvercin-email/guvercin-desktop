import test from 'node:test'
import assert from 'node:assert/strict'
import {
    AUTOCONFIG_PROVIDERS,
    buildAutoConfigCandidates,
    detectProviderForEmail,
    diagnoseConnectionError,
    formatSecurityModeLabel,
    getDefaultPortForSecurity,
    getEmailDomain,
    getPortSecurityMismatchHint,
    getRemotePlaintextWarning,
    isLocalServerHost,
    resolveSafeSecurityMode,
} from './providerAutoconfig.js'

test('detectProviderForEmail resolves all major providers with independent IMAP/SMTP security', () => {
    const expected = [
        {
            email: 'alice@gmail.com',
            imapServer: 'imap.gmail.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.gmail.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@icloud.com',
            imapServer: 'imap.mail.me.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.mail.me.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@me.com',
            imapServer: 'imap.mail.me.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.mail.me.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@fastmail.com',
            imapServer: 'imap.fastmail.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.fastmail.com',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@yahoo.com',
            imapServer: 'imap.mail.yahoo.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.mail.yahoo.com',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@ymail.com',
            imapServer: 'imap.mail.yahoo.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.mail.yahoo.com',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@proton.me',
            imapServer: '127.0.0.1',
            imapPort: '1143',
            sslMode: 'STARTTLS',
            smtpServer: '127.0.0.1',
            smtpPort: '1025',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@yandex.com',
            imapServer: 'imap.yandex.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.yandex.com',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@zoho.com',
            imapServer: 'imap.zoho.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.zoho.com',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@zohomail.eu',
            imapServer: 'imap.zoho.eu',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.zoho.eu',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@migadu.com',
            imapServer: 'imap.migadu.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.migadu.com',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@mailbox.org',
            imapServer: 'imap.mailbox.org',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.mailbox.org',
            smtpPort: '465',
            smtpSslMode: 'SSL',
            hasHint: true,
        },
        {
            email: 'alice@posteo.de',
            imapServer: 'posteo.de',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'posteo.de',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@gmx.com',
            imapServer: 'imap.gmx.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'mail.gmx.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@gmx.de',
            imapServer: 'imap.gmx.net',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'mail.gmx.net',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@web.de',
            imapServer: 'imap.web.de',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.web.de',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@outlook.com',
            imapServer: 'outlook.office365.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.office365.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@hotmail.com',
            imapServer: 'outlook.office365.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.office365.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
        {
            email: 'alice@live.com',
            imapServer: 'outlook.office365.com',
            imapPort: '993',
            sslMode: 'SSL',
            smtpServer: 'smtp.office365.com',
            smtpPort: '587',
            smtpSslMode: 'STARTTLS',
            hasHint: true,
        },
    ]

    for (const row of expected) {
        const detected = detectProviderForEmail(row.email)
        assert.ok(detected, `expected provider detection for ${row.email}`)
        const rec = detected.recommended
        assert.equal(rec.imapServer, row.imapServer, `${row.email} imapServer`)
        assert.equal(rec.imapPort, row.imapPort, `${row.email} imapPort`)
        assert.equal(rec.sslMode, row.sslMode, `${row.email} sslMode`)
        assert.equal(rec.smtpServer, row.smtpServer, `${row.email} smtpServer`)
        assert.equal(rec.smtpPort, row.smtpPort, `${row.email} smtpPort`)
        assert.equal(rec.smtpSslMode, row.smtpSslMode, `${row.email} smtpSslMode`)
        assert.equal(rec.imap.security, row.sslMode)
        assert.equal(rec.smtp.security, row.smtpSslMode)
        if (row.hasHint) {
            assert.ok(detected.appPasswordHint.length > 0, `${row.email} should include guidance hint`)
        }
    }
})

test('Gmail exposes both STARTTLS 587 and alternate SSL 465 SMTP presets', () => {
    const candidates = buildAutoConfigCandidates('User@GMAIL.COM ')
    assert.equal(candidates.length, 2)
    assert.equal(candidates[0].smtpPort, '587')
    assert.equal(candidates[0].smtpSslMode, 'STARTTLS')
    assert.equal(candidates[1].smtpPort, '465')
    assert.equal(candidates[1].smtpSslMode, 'SSL')
})

test('custom and invalid email domains return no auto-config candidates', () => {
    assert.deepEqual(buildAutoConfigCandidates('person@custom-company.example'), [])
    assert.equal(detectProviderForEmail('person@custom-company.example'), null)
    assert.equal(detectProviderForEmail('not-an-email'), null)
    assert.equal(detectProviderForEmail(''), null)
    assert.equal(getEmailDomain('user@Example.ORG.'), 'example.org')
})

test('built-in catalog never suggests NONE security for any remote server', () => {
    for (const provider of AUTOCONFIG_PROVIDERS) {
        for (const cfg of provider.configs) {
            if (!isLocalServerHost(cfg.imapServer)) {
                assert.notEqual(cfg.sslMode, 'NONE', `${provider.label} IMAP must not suggest NONE`)
            }
            if (!isLocalServerHost(cfg.smtpServer)) {
                assert.notEqual(cfg.smtpSslMode, 'NONE', `${provider.label} SMTP must not suggest NONE`)
            }
        }
    }

    assert.equal(resolveSafeSecurityMode('NONE', '993', 'imap.example.com'), 'SSL')
    assert.equal(resolveSafeSecurityMode('NONE', '587', 'smtp.example.com'), 'STARTTLS')
    assert.equal(resolveSafeSecurityMode('NONE', '1143', '127.0.0.1'), 'NONE')
})

test('getRemotePlaintextWarning warns for remote NONE and stays silent for localhost or encrypted modes', () => {
    const remoteWarn = getRemotePlaintextWarning('imap.example.com', 'NONE', 'IMAP')
    assert.ok(remoteWarn)
    assert.equal(remoteWarn.code, 'remote_plaintext')
    assert.match(remoteWarn.message, /unencrypted/i)

    assert.equal(getRemotePlaintextWarning('localhost', 'NONE', 'IMAP'), null)
    assert.equal(getRemotePlaintextWarning('127.0.0.1', 'NONE', 'IMAP'), null)
    assert.equal(getRemotePlaintextWarning('::1', 'NONE', 'SMTP'), null)
    assert.equal(getRemotePlaintextWarning('[::1]', 'NONE', 'SMTP'), null)
    assert.equal(getRemotePlaintextWarning('127.0.1.1', 'NONE', 'IMAP'), null)

    assert.equal(getRemotePlaintextWarning('imap.example.com', 'SSL', 'IMAP'), null)
    assert.equal(getRemotePlaintextWarning('smtp.example.com', 'STARTTLS', 'SMTP'), null)
    assert.equal(getRemotePlaintextWarning('', 'NONE', 'IMAP'), null)
})

test('port/security helpers return standard defaults and flag mismatches', () => {
    assert.equal(getDefaultPortForSecurity('imap', 'SSL'), '993')
    assert.equal(getDefaultPortForSecurity('imap', 'STARTTLS'), '143')
    assert.equal(getDefaultPortForSecurity('smtp', 'STARTTLS'), '587')
    assert.equal(getDefaultPortForSecurity('smtp', 'SSL'), '465')
    assert.equal(formatSecurityModeLabel('SSL'), 'SSL/TLS')
    assert.equal(formatSecurityModeLabel('NONE'), 'NONE (Unencrypted)')

    assert.match(getPortSecurityMismatchHint('993', 'STARTTLS', 'imap') || '', /993/)
    assert.match(getPortSecurityMismatchHint('587', 'SSL', 'smtp') || '', /587/)
    assert.equal(getPortSecurityMismatchHint('993', 'SSL', 'imap'), null)
    assert.equal(getPortSecurityMismatchHint('587', 'STARTTLS', 'smtp'), null)
})

test('diagnoseConnectionError maps auth, TLS, timeout, port unreachable, DNS, and offline errors', () => {
    const authIcloud = diagnoseConnectionError(
        new Error('AUTHENTICATIONFAILED: Invalid credentials'),
        { email: 'alice@icloud.com' },
    )
    assert.equal(authIcloud.category, 'auth')
    assert.match(authIcloud.hint, /App-Specific Password/i)

    const authYahoo = diagnoseConnectionError(
        new Error('535 5.7.8 Authentication failed'),
        { email: 'bob@yahoo.com' },
    )
    assert.equal(authYahoo.category, 'auth')
    assert.match(authYahoo.hint, /Yahoo/i)

    const tlsErr = diagnoseConnectionError(
        new Error('TLS handshake error: record layer failure'),
        { imapServer: 'imap.example.com', imapPort: '993' },
    )
    assert.equal(tlsErr.category, 'tls')
    assert.match(tlsErr.hint, /993/)
    assert.match(tlsErr.hint, /587/)

    const timeoutErr = diagnoseConnectionError(
        new Error('Connection timed out (ETIMEDOUT)'),
        { imapServer: 'imap.example.com' },
    )
    assert.equal(timeoutErr.category, 'timeout')
    assert.match(timeoutErr.hint, /firewall|VPN|port/i)

    const bridgeRefused = diagnoseConnectionError(
        new Error('connect ECONNREFUSED 127.0.0.1:1143'),
        { imapServer: '127.0.0.1', smtpServer: '127.0.0.1' },
    )
    assert.equal(bridgeRefused.category, 'port_unreachable')
    assert.match(bridgeRefused.hint, /Bridge/i)

    const remoteRefused = diagnoseConnectionError(
        new Error('Connection refused on port 993'),
        { imapServer: 'imap.example.com' },
    )
    assert.equal(remoteRefused.category, 'port_unreachable')
    assert.match(remoteRefused.hint, /port/i)

    const dnsErr = diagnoseConnectionError(
        new Error('failed to lookup address information: nodename nor servname provided'),
        { imapServer: 'imap.typo-domain.invalid' },
    )
    assert.equal(dnsErr.category, 'dns')
    assert.match(dnsErr.hint, /typos|hostname/i)

    const offlineErr = diagnoseConnectionError(new TypeError('Failed to fetch'))
    assert.equal(offlineErr.category, 'backend_offline')
    assert.match(offlineErr.hint, /backend/i)

    const unknownErr = diagnoseConnectionError(new Error('Unexpected state'))
    assert.equal(unknownErr.category, 'unknown')
    assert.ok(unknownErr.hint.length > 0)
})
