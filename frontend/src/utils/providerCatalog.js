import { AUTOCONFIG_PROVIDERS } from './providerAutoconfig.js'

// Keep the setup wizard's port strings and security vocabulary. SSL means
// implicit TLS. STARTTLS requires an upgrade before authentication.
const catalog = new Map()
const fullAddress = 'Use your full email address as the username and enable SMTP authentication.'

function register(domains, entry) {
    for (const domain of domains) catalog.set(domain, entry)
}

function preset(id, label, hint, imapHost, smtpHost = imapHost, smtpPort = '465') {
    return {
        id, label, hint, kind: 'preset',
        imap: { host: imapHost, port: '993', security: 'SSL' },
        smtp: { host: smtpHost, port: smtpPort, security: smtpPort === '465' ? 'SSL' : 'STARTTLS' },
    }
}

// Share the wizard's preferred pair, but index exact domains only. Its
// subdomain matching would also route arbitrary subdomains to a local Bridge.
for (const provider of AUTOCONFIG_PROVIDERS) {
    const { id, label, domains, configs: [config], appPasswordHint, isLocalBridge } = provider
    register(domains, {
        id, label, hint: appPasswordHint || fullAddress,
        kind: isLocalBridge ? 'bridge' : 'preset',
        imap: { host: config.imapServer, port: config.imapPort, security: config.sslMode },
        smtp: { host: config.smtpServer, port: config.smtpPort, security: config.smtpSslMode },
    })
}

// Microsoft Support, "POP, IMAP, and SMTP settings for Outlook.com".
// Consumer accounts have a different submission server from Microsoft 365.
const outlook = preset('outlook', 'Outlook.com',
    'Enable IMAP in Outlook.com settings and sign in with Microsoft using OAuth2.',
    'outlook.office365.com', 'smtp-mail.outlook.com', '587')
for (const [domain, entry] of catalog) {
    if (entry.id === 'outlook' && domain !== 'office365.com') catalog.set(domain, outlook)
}
register(['hotmail.co.uk', 'hotmail.fr', 'hotmail.de', 'hotmail.com.tr', 'outlook.com.tr', 'live.co.uk'], outlook)
register(['yandex.com.tr'], catalog.get('yandex.com'))
register(['runbox.com', 'runbox.no'], preset('runbox', 'Runbox',
    'Verify your alternative email address or activate a subscription to send mail.', 'mail.runbox.com'))
register(['disroot.org'], preset('disroot', 'Disroot', fullAddress, 'disroot.org', 'disroot.org', '587'))
register(['ik.me', 'ikmail.com', 'etik.com'], preset('infomaniak', 'Infomaniak',
    'Use your mailbox password for IMAP and SMTP.', 'mail.infomaniak.com', 'mail.infomaniak.com', '587'))
register(['gandi.net'], preset('gandi', 'GandiMail', fullAddress, 'mail.gandi.net'))
register(['startmail.com'], preset('startmail', 'StartMail',
    'Create a device password in StartMail settings before connecting.', 'imap.startmail.com', 'smtp.startmail.com'))
register(['mail.com'], preset('mail-com', 'mail.com',
    'Enable IMAP in your mail.com Premium account.', 'imap.mail.com', 'smtp.mail.com', '587'))

register(['tuta.com', 'tuta.io', 'tutanota.com', 'tutanota.de', 'tutamail.com', 'keemail.me'], {
    id: 'tuta', label: 'Tuta', kind: 'unsupported', imap: null, smtp: null,
    hint: 'Tuta does not support IMAP or SMTP access. Use the Tuta app or webmail.',
})

// A customer domain does not identify its hosting plan. These are editable
// suggestions only, never a reason to test credentials automatically.
const hosting = new Map([
    ['turhost', {
        label: 'Turhost',
        hint: 'Check both secure server names in Turhost e-posta yönetimi before connecting.',
    }],
    ['natro', {
        label: 'Natro XMail', host: 'mail.kurumsaleposta.com',
        hint: 'Confirm that you use Natro XMail. For web hosting, check the server names in your hosting panel.',
    }],
    ['isimtescil', {
        label: 'İsimtescil',
        hint: 'Confirm the IMAP and SMTP hostnames and TLS ports in your İsimtescil hosting panel.',
    }],
    ['generic', {
        label: 'cPanel / Plesk',
        hint: 'Confirm both secure server names and ports in cPanel or Plesk before connecting.',
    }],
])
const hostingDomains = new Map([
    ['turhost.com', 'turhost'], ['natro.com', 'natro'], ['kurumsaleposta.com', 'natro'],
    ['isimtescil.net', 'isimtescil'],
])

function normalizedDomain(email) {
    if (typeof email !== 'string' || /[\p{Cc}\p{Cf}]/u.test(email)) return null
    const address = email.trim().replace(/\.$/, '')
    if (address.length > 254) return null
    const parts = address.split('@')
    if (parts.length !== 2) return null
    const [local, domain] = parts
    if (local.length > 64 || !/^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~.-]+$/u.test(local)
        || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null

    // Validate ASCII DNS labels before case folding. Never interpret a URL,
    // a Unicode lookalike, an IP literal or a local hostname as a provider.
    const labels = domain.split('.')
    if (labels.length < 2 || !/^[a-z]{2,63}$/i.test(labels.at(-1))) return null
    if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null
    if (/\.(localhost|local|internal|lan|home|localdomain)$/i.test(domain)) return null
    return domain.toLowerCase()
}

/**
 * Pure, exact lookup. Invalid input returns null. Unsupported providers have
 * no endpoints. For an unknown domain callers may supply an explicitly chosen
 * hosting ID (turhost, natro, isimtescil). Manual suggestions require review.
 * Only the domain survives lookup, and callers may edit their own result.
 */
export function lookupProviderForEmail(email, hostingId) {
    const domain = normalizedDomain(email)
    if (!domain) return null
    const entry = catalog.get(domain)
    if (entry) {
        return {
            ...entry, domain,
            imap: entry.imap && { ...entry.imap },
            smtp: entry.smtp && { ...entry.smtp },
        }
    }

    const id = hostingId ?? hostingDomains.get(domain) ?? 'generic'
    const plan = hosting.get(id)
    if (!plan) return null
    const host = plan.host ?? `mail.${domain}`
    if (host.length > 253) return null
    return { ...preset(id, plan.label, plan.hint, host), domain, kind: 'manual' }
}
