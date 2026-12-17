/**
 * Provider auto-configuration, independent IMAP/SMTP security presets,
 * remote plaintext warnings, and connection error diagnosis for the setup wizard.
 */

export const SECURITY_MODES = Object.freeze(['SSL', 'STARTTLS', 'NONE'])

export const STANDARD_PORTS = Object.freeze({
    imap: Object.freeze({
        SSL: '993',
        STARTTLS: '143',
        NONE: '143',
    }),
    smtp: Object.freeze({
        SSL: '465',
        STARTTLS: '587',
        NONE: '25',
    }),
})

export const AUTOCONFIG_PROVIDERS = Object.freeze([
    {
        id: 'gmail',
        label: 'Gmail',
        domains: ['gmail.com', 'googlemail.com'],
        supportsOAuth: true,
        requiresAppPassword: true,
        appPasswordHint:
            'Use Google Sign-In for OAuth, or create a 16-character App Password in your Google Account security settings (requires 2-Step Verification).',
        configs: [
            {
                label: 'Gmail recommended',
                imapServer: 'imap.gmail.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.gmail.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Google defaults',
            },
            {
                label: 'Gmail alternate (SMTP SSL/TLS 465)',
                imapServer: 'imap.gmail.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.gmail.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Google alternate SMTP SSL port',
            },
        ],
    },
    {
        id: 'icloud',
        label: 'iCloud Mail',
        domains: ['icloud.com', 'me.com', 'mac.com'],
        requiresAppPassword: true,
        appPasswordHint:
            'iCloud Mail requires an App-Specific Password generated at account.apple.com under Sign-In and Security.',
        configs: [
            {
                label: 'iCloud recommended',
                imapServer: 'imap.mail.me.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.mail.me.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Apple iCloud defaults',
            },
        ],
    },
    {
        id: 'fastmail',
        label: 'Fastmail',
        domains: ['fastmail.com', 'fastmail.fm', 'fastmail.net', 'fastmail.org', 'fastmail.us'],
        requiresAppPassword: true,
        appPasswordHint:
            'Fastmail requires an App Password created in Settings > Privacy & Security > Integrations.',
        configs: [
            {
                label: 'Fastmail recommended',
                imapServer: 'imap.fastmail.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.fastmail.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Fastmail defaults',
            },
            {
                label: 'Fastmail alternate (SMTP STARTTLS 587)',
                imapServer: 'imap.fastmail.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.fastmail.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Fastmail alternate SMTP port',
            },
        ],
    },
    {
        id: 'yahoo',
        label: 'Yahoo Mail',
        domains: [
            'yahoo.com',
            'ymail.com',
            'rocketmail.com',
            'yahoo.co.uk',
            'yahoo.fr',
            'yahoo.de',
            'yahoo.com.tr',
        ],
        requiresAppPassword: true,
        appPasswordHint:
            'Yahoo Mail requires a dedicated App Password generated in Yahoo Account Security > Generate app password.',
        configs: [
            {
                label: 'Yahoo recommended',
                imapServer: 'imap.mail.yahoo.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.mail.yahoo.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Yahoo defaults',
            },
            {
                label: 'Yahoo alternate (SMTP STARTTLS 587)',
                imapServer: 'imap.mail.yahoo.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.mail.yahoo.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Yahoo alternate SMTP port',
            },
        ],
    },
    {
        id: 'proton-bridge',
        label: 'Proton Mail Bridge',
        domains: ['proton.me', 'protonmail.com', 'pm.me', 'protonmail.ch'],
        requiresAppPassword: true,
        isLocalBridge: true,
        appPasswordHint:
            'Requires Proton Mail Bridge running locally on this computer. Use the Bridge mailbox password shown in the Bridge app (not your Proton account password).',
        configs: [
            {
                label: 'Proton Bridge recommended',
                imapServer: '127.0.0.1',
                imapPort: '1143',
                sslMode: 'STARTTLS',
                smtpServer: '127.0.0.1',
                smtpPort: '1025',
                smtpSslMode: 'STARTTLS',
                source: 'Proton Mail Bridge localhost defaults',
            },
        ],
    },
    {
        id: 'yandex',
        label: 'Yandex Mail',
        domains: ['yandex.com', 'yandex.ru', 'yandex.kz', 'yandex.ua', 'ya.ru'],
        requiresAppPassword: true,
        appPasswordHint:
            'Enable IMAP access in Yandex Mail settings and generate an App Password in Yandex ID Security settings.',
        configs: [
            {
                label: 'Yandex recommended',
                imapServer: 'imap.yandex.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.yandex.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Yandex defaults',
            },
        ],
    },
    {
        id: 'zoho-eu',
        label: 'Zoho Mail (EU)',
        domains: ['zohomail.eu', 'zoho.eu'],
        requiresAppPassword: true,
        appPasswordHint:
            'Enable IMAP access in Zoho Mail settings. If two-factor authentication is enabled, use an Application-Specific Password from Zoho Accounts.',
        configs: [
            {
                label: 'Zoho EU recommended',
                imapServer: 'imap.zoho.eu',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.zoho.eu',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Zoho EU defaults',
            },
            {
                label: 'Zoho EU alternate (SMTP STARTTLS 587)',
                imapServer: 'imap.zoho.eu',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.zoho.eu',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Zoho EU alternate SMTP port',
            },
        ],
    },
    {
        id: 'zoho',
        label: 'Zoho Mail',
        domains: ['zoho.com', 'zohomail.com', 'zoho.in'],
        requiresAppPassword: true,
        appPasswordHint:
            'Enable IMAP access in Zoho Mail settings. If two-factor authentication is enabled, use an Application-Specific Password from Zoho Accounts.',
        configs: [
            {
                label: 'Zoho recommended',
                imapServer: 'imap.zoho.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.zoho.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Zoho defaults',
            },
            {
                label: 'Zoho alternate (SMTP STARTTLS 587)',
                imapServer: 'imap.zoho.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.zoho.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Zoho alternate SMTP port',
            },
        ],
    },
    {
        id: 'migadu',
        label: 'Migadu',
        domains: ['migadu.com'],
        requiresAppPassword: false,
        appPasswordHint:
            'Verify that IMAP and SMTP access are enabled for this mailbox in the Migadu Admin Panel.',
        configs: [
            {
                label: 'Migadu recommended',
                imapServer: 'imap.migadu.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.migadu.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Migadu defaults',
            },
            {
                label: 'Migadu alternate (SMTP STARTTLS 587)',
                imapServer: 'imap.migadu.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.migadu.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Migadu alternate SMTP port',
            },
        ],
    },
    {
        id: 'mailbox-org',
        label: 'Mailbox.org',
        domains: ['mailbox.org'],
        requiresAppPassword: false,
        appPasswordHint:
            'Sign in with your primary Mailbox.org email address. If 2FA is active, create an application password in Mailbox.org settings.',
        configs: [
            {
                label: 'Mailbox.org recommended',
                imapServer: 'imap.mailbox.org',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.mailbox.org',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Mailbox.org defaults',
            },
            {
                label: 'Mailbox.org alternate (SMTP STARTTLS 587)',
                imapServer: 'imap.mailbox.org',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.mailbox.org',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Mailbox.org alternate SMTP port',
            },
        ],
    },
    {
        id: 'posteo',
        label: 'Posteo',
        domains: ['posteo.de', 'posteo.net', 'posteo.org', 'posteo.eu', 'posteo.ch', 'posteo.at'],
        requiresAppPassword: false,
        appPasswordHint:
            'Use your full Posteo email address as the username. Both IMAP (993 SSL/TLS) and SMTP (587 STARTTLS) use posteo.de.',
        configs: [
            {
                label: 'Posteo recommended',
                imapServer: 'posteo.de',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'posteo.de',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Posteo defaults',
            },
            {
                label: 'Posteo alternate (SMTP SSL/TLS 465)',
                imapServer: 'posteo.de',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'posteo.de',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Posteo alternate SMTP port',
            },
        ],
    },
    {
        id: 'gmx-dach',
        label: 'GMX',
        domains: ['gmx.de', 'gmx.net', 'gmx.at', 'gmx.ch'],
        requiresAppPassword: false,
        appPasswordHint:
            'Enable external IMAP/SMTP access in GMX webmail under Settings > POP3 & IMAP.',
        configs: [
            {
                label: 'GMX recommended',
                imapServer: 'imap.gmx.net',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'mail.gmx.net',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'GMX defaults',
            },
        ],
    },
    {
        id: 'gmx',
        label: 'GMX',
        domains: ['gmx.com'],
        requiresAppPassword: false,
        appPasswordHint:
            'Enable external IMAP/SMTP access in GMX webmail under Settings > POP3 & IMAP.',
        configs: [
            {
                label: 'GMX recommended',
                imapServer: 'imap.gmx.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'mail.gmx.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'GMX defaults',
            },
        ],
    },
    {
        id: 'web-de',
        label: 'WEB.DE',
        domains: ['web.de'],
        requiresAppPassword: false,
        appPasswordHint:
            'Enable IMAP/SMTP access in WEB.DE settings under POP3/IMAP Abruf.',
        configs: [
            {
                label: 'WEB.DE recommended',
                imapServer: 'imap.web.de',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.web.de',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'WEB.DE defaults',
            },
        ],
    },
    {
        id: 'outlook',
        label: 'Microsoft 365 / Outlook',
        domains: [
            'outlook.com',
            'hotmail.com',
            'live.com',
            'msn.com',
            'office365.com',
            'outlook.de',
            'outlook.fr',
            'outlook.co.uk',
        ],
        requiresAppPassword: true,
        appPasswordHint:
            'Microsoft personal and Microsoft 365 accounts may require an App Password or OAuth2 depending on your account security policy.',
        configs: [
            {
                label: 'Microsoft recommended',
                imapServer: 'outlook.office365.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.office365.com',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'Microsoft defaults',
            },
        ],
    },
    {
        id: 'aol',
        label: 'AOL Mail',
        domains: ['aol.com'],
        requiresAppPassword: true,
        appPasswordHint:
            'AOL Mail requires an App Password generated in AOL Account Security settings.',
        configs: [
            {
                label: 'AOL recommended',
                imapServer: 'imap.aol.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.aol.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'AOL defaults',
            },
        ],
    },
    {
        id: 'mail-ru',
        label: 'Mail.ru',
        domains: ['mail.ru', 'bk.ru', 'inbox.ru', 'list.ru'],
        requiresAppPassword: true,
        appPasswordHint:
            'Mail.ru requires an external app password created in Mail.ru Account Security.',
        configs: [
            {
                label: 'Mail.ru recommended',
                imapServer: 'imap.mail.ru',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.mail.ru',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Mail.ru defaults',
            },
        ],
    },
    {
        id: 'ionos',
        label: 'IONOS',
        domains: ['ionos.com', '1and1.com', '1and1.co.uk'],
        requiresAppPassword: false,
        appPasswordHint: '',
        configs: [
            {
                label: 'IONOS recommended',
                imapServer: 'imap.ionos.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.ionos.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'IONOS defaults',
            },
        ],
    },
    {
        id: 'privateemail',
        label: 'Namecheap Private Email',
        domains: ['privateemail.com'],
        requiresAppPassword: false,
        appPasswordHint: '',
        configs: [
            {
                label: 'Private Email recommended',
                imapServer: 'mail.privateemail.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'mail.privateemail.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Namecheap defaults',
            },
        ],
    },
    {
        id: 'rackspace',
        label: 'Rackspace Email',
        domains: ['emailsrvr.com', 'rackspace.com'],
        requiresAppPassword: false,
        appPasswordHint: '',
        configs: [
            {
                label: 'Rackspace recommended',
                imapServer: 'secure.emailsrvr.com',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'secure.emailsrvr.com',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Rackspace defaults',
            },
        ],
    },
    {
        id: 'orange',
        label: 'Orange Mail',
        domains: ['orange.fr', 'wanadoo.fr'],
        requiresAppPassword: false,
        appPasswordHint: '',
        configs: [
            {
                label: 'Orange recommended',
                imapServer: 'imap.orange.fr',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.orange.fr',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'Orange defaults',
            },
        ],
    },
    {
        id: 'sfr',
        label: 'SFR Mail',
        domains: ['sfr.fr'],
        requiresAppPassword: false,
        appPasswordHint: '',
        configs: [
            {
                label: 'SFR recommended',
                imapServer: 'imap.sfr.fr',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.sfr.fr',
                smtpPort: '465',
                smtpSslMode: 'SSL',
                source: 'SFR defaults',
            },
        ],
    },
    {
        id: 'kpn',
        label: 'KPN',
        domains: ['kpnmail.nl'],
        requiresAppPassword: false,
        appPasswordHint: '',
        configs: [
            {
                label: 'KPN recommended',
                imapServer: 'imap.kpnmail.nl',
                imapPort: '993',
                sslMode: 'SSL',
                smtpServer: 'smtp.kpnmail.nl',
                smtpPort: '587',
                smtpSslMode: 'STARTTLS',
                source: 'KPN defaults',
            },
        ],
    },
])

export function isLocalServerHost(host) {
    const normalized = String(host || '').trim().toLowerCase()
    if (!normalized) return false
    if (
        normalized === 'localhost'
        || normalized === 'localhost.localdomain'
        || normalized === '127.0.0.1'
        || normalized === '::1'
        || normalized === '[::1]'
    ) {
        return true
    }
    return /^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(normalized)
}

export function getEmailDomain(email) {
    const trimmed = String(email || '').trim().toLowerCase()
    const atIndex = trimmed.lastIndexOf('@')
    if (atIndex <= 0 || atIndex >= trimmed.length - 1) {
        return ''
    }
    return trimmed.slice(atIndex + 1).replace(/\.+$/, '')
}

function matchesDomain(domain, patterns) {
    return patterns.some((pattern) => domain === pattern || domain.endsWith(`.${pattern}`))
}

export function resolveSafeSecurityMode(mode, port, host = '') {
    const upper = String(mode || '').trim().toUpperCase()
    if (upper === 'SSL' || upper === 'STARTTLS') {
        return upper
    }
    if (upper === 'NONE' && isLocalServerHost(host)) {
        return 'NONE'
    }
    const p = String(port || '').trim()
    if (p === '993' || p === '465') {
        return 'SSL'
    }
    return 'STARTTLS'
}

export function getDefaultPortForSecurity(protocol, securityMode) {
    const proto = protocol === 'smtp' ? 'smtp' : 'imap'
    const mode = String(securityMode || '').trim().toUpperCase()
    return STANDARD_PORTS[proto][mode] || (proto === 'smtp' ? '587' : '993')
}

function buildCandidate(provider, config, domain, suffix = '') {
    const imapSecurity = resolveSafeSecurityMode(config.sslMode, config.imapPort, config.imapServer)
    const smtpSecurity = resolveSafeSecurityMode(config.smtpSslMode, config.smtpPort, config.smtpServer)

    const id = [
        provider.id || provider.label,
        config.imapServer,
        config.imapPort,
        imapSecurity,
        config.smtpServer,
        config.smtpPort,
        smtpSecurity,
        suffix,
    ]
        .join('|')
        .toLowerCase()

    return {
        id,
        providerId: provider.id,
        providerLabel: provider.label,
        label: config.label,
        source: config.source,
        domain,
        imapServer: config.imapServer,
        imapPort: String(config.imapPort),
        sslMode: imapSecurity,
        smtpServer: config.smtpServer,
        smtpPort: String(config.smtpPort),
        smtpSslMode: smtpSecurity,
        imap: {
            host: config.imapServer,
            port: String(config.imapPort),
            security: imapSecurity,
        },
        smtp: {
            host: config.smtpServer,
            port: String(config.smtpPort),
            security: smtpSecurity,
        },
        supportsOAuth: Boolean(provider.supportsOAuth),
        requiresAppPassword: Boolean(provider.requiresAppPassword),
        isLocalBridge: Boolean(provider.isLocalBridge),
        appPasswordHint: provider.appPasswordHint || '',
    }
}

export function buildAutoConfigCandidates(email) {
    const domain = getEmailDomain(email)
    if (!domain) {
        return []
    }

    const matches = []
    for (const provider of AUTOCONFIG_PROVIDERS) {
        if (!matchesDomain(domain, provider.domains)) {
            continue
        }
        for (const config of provider.configs) {
            matches.push(buildCandidate(provider, config, domain))
        }
    }
    return matches
}

export function detectProviderForEmail(email) {
    const candidates = buildAutoConfigCandidates(email)
    if (!candidates.length) {
        return null
    }
    const primary = candidates[0]
    return {
        providerId: primary.providerId,
        providerLabel: primary.providerLabel,
        domain: primary.domain,
        supportsOAuth: primary.supportsOAuth,
        requiresAppPassword: primary.requiresAppPassword,
        isLocalBridge: primary.isLocalBridge,
        appPasswordHint: primary.appPasswordHint,
        recommended: primary,
        candidates,
    }
}

export function getRemotePlaintextWarning(host, securityMode, protocolLabel = 'Server') {
    const mode = String(securityMode || '').trim().toUpperCase()
    const trimmedHost = String(host || '').trim()
    if (mode !== 'NONE' || !trimmedHost || isLocalServerHost(trimmedHost)) {
        return null
    }
    return {
        code: 'remote_plaintext',
        severity: 'warning',
        protocol: protocolLabel,
        host: trimmedHost,
        message:
            'Warning: NONE sends your password and emails unencrypted over the network. Only use NONE for local servers (localhost / 127.0.0.1).',
    }
}

export function getPortSecurityMismatchHint(port, securityMode, protocol = 'imap') {
    const p = String(port || '').trim()
    const mode = String(securityMode || '').trim().toUpperCase()
    if (!p || !mode) return null

    if (protocol === 'imap') {
        if (p === '993' && mode !== 'SSL') {
            return 'Port 993 normally requires SSL/TLS encryption.'
        }
        if (p === '143' && mode === 'SSL') {
            return 'Port 143 normally uses STARTTLS rather than direct SSL/TLS.'
        }
    } else if (protocol === 'smtp') {
        if (p === '465' && mode !== 'SSL') {
            return 'Port 465 normally requires SSL/TLS encryption.'
        }
        if (p === '587' && mode === 'SSL') {
            return 'Port 587 normally uses STARTTLS rather than direct SSL/TLS.'
        }
    }
    return null
}

export function formatSecurityModeLabel(mode) {
    const upper = String(mode || '').trim().toUpperCase()
    if (upper === 'SSL') return 'SSL/TLS'
    if (upper === 'STARTTLS') return 'STARTTLS'
    if (upper === 'NONE') return 'NONE (Unencrypted)'
    return upper || 'SSL/TLS'
}

export function diagnoseConnectionError(error, context = {}) {
    const rawMessage =
        typeof error === 'string'
            ? error
            : (error && typeof error.message === 'string' ? error.message : '')
    const lower = rawMessage.toLowerCase()
    const detected = context.email ? detectProviderForEmail(context.email) : null
    const isLocal =
        isLocalServerHost(context.imapServer) || isLocalServerHost(context.smtpServer)

    if (
        error instanceof TypeError
        || lower.includes('failed to fetch')
        || lower.includes('networkerror')
        || lower.includes('load failed')
    ) {
        return {
            category: 'backend_offline',
            title: 'Local mail service unreachable',
            message: rawMessage || 'The backend service may not be running.',
            hint: 'Make sure the local Guvercin backend service is running, then retry the connection test.',
        }
    }

    if (
        lower.includes('no such host')
        || lower.includes('enotfound')
        || lower.includes('failed to lookup address')
        || lower.includes('name or service not known')
        || lower.includes('nodename nor servname')
        || lower.includes('getaddrinfo')
        || lower.includes('dns')
    ) {
        return {
            category: 'dns',
            title: 'Server address not found (DNS)',
            message: rawMessage || 'Could not resolve the mail server hostname.',
            hint: 'Check the IMAP and SMTP hostnames for typos and confirm your internet connection is active.',
        }
    }

    if (
        lower.includes('timed out')
        || lower.includes('timeout')
        || lower.includes('etimedout')
        || lower.includes('deadline has elapsed')
    ) {
        return {
            category: 'timeout',
            title: 'Connection timed out',
            message: rawMessage || 'The mail server did not respond in time.',
            hint: 'Verify the server hostname and port, or check whether a firewall, VPN, or ISP is blocking ports 993, 587, or 465.',
        }
    }

    if (
        lower.includes('connection refused')
        || lower.includes('econnrefused')
        || lower.includes('ehostunreach')
        || lower.includes('enetunreach')
        || lower.includes('port unreachable')
        || lower.includes('unreachable')
        || lower.includes('connection reset')
    ) {
        return {
            category: 'port_unreachable',
            title: 'Server or port unreachable',
            message: rawMessage || 'Could not reach the mail server on the specified port.',
            hint: isLocal
                ? 'Ensure your local mail bridge (such as Proton Mail Bridge) is running and listening on the configured localhost ports.'
                : 'Double-check the IMAP/SMTP port numbers (usually 993 for IMAP SSL/TLS and 587 STARTTLS or 465 SSL/TLS for SMTP) and verify no firewall is blocking them.',
        }
    }

    if (
        lower.includes('tls')
        || lower.includes('ssl')
        || lower.includes('handshake')
        || lower.includes('record layer failure')
        || lower.includes('wrong version number')
        || lower.includes('certificate')
        || lower.includes('x509')
        || lower.includes('self-signed')
        || lower.includes('unexpected eof')
    ) {
        return {
            category: 'tls',
            title: 'TLS / SSL handshake failed',
            message: rawMessage || 'Encrypted connection handshake failed.',
            hint: 'Check that IMAP and SMTP encryption modes match their ports: use SSL/TLS for ports 993 and 465, and STARTTLS for ports 587 and 143.',
        }
    }

    if (
        lower.includes('auth')
        || lower.includes('no such user')
        || lower.includes('invalid credentials')
        || lower.includes('login failed')
        || lower.includes('wrong password')
        || lower.includes('bad username')
        || lower.includes('535')
        || lower.includes('application-specific password')
        || lower.includes('app password')
        || lower.includes('web login required')
        || lower.includes('unauthorized')
    ) {
        const providerTip = detected?.appPasswordHint
            ? ` ${detected.appPasswordHint}`
            : ' If your provider uses 2-factor authentication, generate an App Password instead of your main account password.'
        return {
            category: 'auth',
            title: 'Authentication failed',
            message: rawMessage || 'The server rejected your email address or password.',
            hint: `Check your email address and password.${providerTip}`,
        }
    }

    return {
        category: 'unknown',
        title: 'Connection test failed',
        message: rawMessage || 'An unknown error occurred while testing the mail server connection.',
        hint: 'Verify your server addresses, ports, encryption modes, and password, then try again.',
    }
}
