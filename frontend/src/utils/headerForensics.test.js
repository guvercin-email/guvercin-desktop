import test from 'node:test'
import assert from 'node:assert/strict'
import {
    analyzeAuthChain,
    buildForensicsReport,
    formatDurationMs,
    getOrganizationalDomain,
    parseRawHeaders,
    parseReceivedHops,
} from './headerForensics.js'

const CLEAN_HEADERS = [
    'Return-Path: <bounce@mail.example.com>',
    'Delivered-To: recipient@example.org',
    'Received: from relay2.example.com (relay2.example.com [198.51.100.22])',
    '\tby mx.example.org (Postfix) with ESMTPS id 9A8B7C',
    ' (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384)',
    ' for <recipient@example.org>; Mon, 15 Jun 2026 10:15:35 +0000',
    'Received: from submission.example.com ([198.51.100.10])',
    ' by relay2.example.com with ESMTPSA id 1F2E3D;',
    ' Mon, 15 Jun 2026 10:15:30 +0000 (UTC)',
    'Authentication-Results: mx.example.org;',
    ' spf=pass (example.org: domain of bounce@mail.example.com designates 198.51.100.22 as permitted sender) smtp.mailfrom=bounce@mail.example.com;',
    ' dkim=pass header.d=example.com header.s=sel2026;',
    ' dmarc=pass (p=REJECT; sp=REJECT) header.from=example.com;',
    ' arc=pass (i=1)',
    'DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=sel2026; bh=abc; b=xyz',
    'From: Alice <alice@example.com>',
    'Reply-To: Support <support@help.example.com>',
    'To: Bob <recipient@example.org>',
    'Subject: Quarterly security update',
    'Date: Mon, 15 Jun 2026 10:15:29 +0000',
    'Message-ID: <msg-001@example.com>',
    '',
    'Received: from fake.body.invalid by spoof.invalid with SMTP; Mon, 15 Jun 2026 00:00:00 +0000',
    'Body text that must never be parsed as headers.',
].join('\r\n')

test('parseRawHeaders handles empty/invalid inputs safely', () => {
    for (const input of [undefined, null, '', '   \r\n  ', 123, {}]) {
        assert.deepEqual(parseRawHeaders(input), [])
    }
})

test('parseRawHeaders unfolds multiline RFC 5322 headers, preserves duplicates, and stops at body', () => {
    const withMbox = `From mailer@example.com Mon Jun 15 10:15:35 2026\n${CLEAN_HEADERS}`
    const parsed = parseRawHeaders(withMbox)

    const received = parsed.filter((h) => h.name === 'Received')
    assert.equal(received.length, 2)
    assert.ok(received[0].value.includes('by mx.example.org (Postfix) with ESMTPS'))
    assert.ok(received[0].value.includes('version=TLS1_3'))
    assert.ok(!received.some((h) => h.value.includes('fake.body.invalid')))

    const auth = parsed.find((h) => h.name === 'Authentication-Results')
    assert.ok(auth)
    assert.ok(auth.value.includes('spf=pass'))
    assert.ok(auth.value.includes('dkim=pass header.d=example.com'))
    assert.ok(auth.value.includes('arc=pass'))
})

test('parseReceivedHops returns chronological order with TLS detection and hop delays', () => {
    const hops = parseReceivedHops(CLEAN_HEADERS)
    assert.equal(hops.length, 2)

    // Oldest hop first (submission -> relay2)
    assert.equal(hops[0].index, 1)
    assert.equal(hops[0].fromHost, 'submission.example.com')
    assert.equal(hops[0].fromIp, '198.51.100.10')
    assert.equal(hops[0].byHost, 'relay2.example.com')
    assert.equal(hops[0].protocol, 'ESMTPSA')
    assert.equal(hops[0].tlsEncrypted, true)
    assert.equal(hops[0].timestamp, '2026-06-15T10:15:30.000Z')
    assert.equal(hops[0].hopDelayMs, 0)
    assert.equal(hops[0].clockSkew, false)

    // Final hop second (relay2 -> mx.example.org)
    assert.equal(hops[1].index, 2)
    assert.equal(hops[1].fromHost, 'relay2.example.com')
    assert.equal(hops[1].fromIp, '198.51.100.22')
    assert.equal(hops[1].byHost, 'mx.example.org')
    assert.equal(hops[1].protocol, 'ESMTPS')
    assert.equal(hops[1].tlsEncrypted, true)
    assert.equal(hops[1].tlsVersion, 'TLS1.3')
    assert.equal(hops[1].timestamp, '2026-06-15T10:15:35.000Z')
    assert.equal(hops[1].hopDelayMs, 5000)
    assert.equal(hops[1].clockSkew, false)
})

test('parseReceivedHops clamps negative delays to 0 with clockSkew flag and handles timezones', () => {
    const headers = [
        'Received: from hop2.example.net by mx.example.org with ESMTP; Mon, 15 Jun 2026 10:17:45 +0000',
        'Received: from hop1.example.net by hop2.example.net with SMTP; Mon, 15 Jun 2026 03:15:25 -0700 (PDT)',
        'Received: from origin.example.net by hop1.example.net with HTTP; Mon, 15 Jun 2026 10:15:30 GMT',
    ].join('\n')

    const hops = parseReceivedHops(headers)
    assert.equal(hops.length, 3)

    // Hop 1: origin -> hop1 (HTTP, unencrypted)
    assert.equal(hops[0].protocol, 'HTTP')
    assert.equal(hops[0].tlsEncrypted, false)
    assert.equal(hops[0].hopDelayMs, 0)
    assert.equal(hops[0].clockSkew, false)

    // Hop 2: 03:15:25 -0700 == 10:15:25 UTC -> -5s clock skew relative to 10:15:30 UTC
    assert.equal(hops[1].protocol, 'SMTP')
    assert.equal(hops[1].tlsEncrypted, false)
    assert.equal(hops[1].timestamp, '2026-06-15T10:15:25.000Z')
    assert.equal(hops[1].hopDelayMs, 0)
    assert.equal(hops[1].rawDelayMs, -5000)
    assert.equal(hops[1].clockSkew, true)

    // Hop 3: 10:17:45 UTC -> 140s (140000 ms) after 10:15:25 UTC
    assert.equal(hops[2].protocol, 'ESMTP')
    assert.equal(hops[2].tlsEncrypted, false)
    assert.equal(hops[2].hopDelayMs, 140_000)
    assert.equal(hops[2].clockSkew, false)
})

test('parseReceivedHops detects TLS from comments and Microsoft SMTP Server headers', () => {
    const headers = [
        'Received: from edge.example.com (198.51.100.5) by mail.example.org (198.51.100.9) with Microsoft SMTP Server (version=TLS1_2, cipher=TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384) id 15.20; Mon, 15 Jun 2026 10:00:05 +0000',
        'Received: from app.example.com by edge.example.com with ESMTP (without TLS); Mon, 15 Jun 2026 10:00:00 +0000',
    ].join('\n')

    const hops = parseReceivedHops(headers)
    assert.equal(hops[0].tlsEncrypted, false)
    assert.equal(hops[1].protocol, 'SMTP')
    assert.equal(hops[1].tlsEncrypted, true)
    assert.equal(hops[1].tlsVersion, 'TLS1.2')
})

test('analyzeAuthChain parses Authentication-Results, ARC-Authentication-Results, and alignment flags', () => {
    const cleanAuth = analyzeAuthChain(CLEAN_HEADERS)
    assert.equal(cleanAuth.spf, 'pass')
    assert.equal(cleanAuth.dkim, 'pass')
    assert.equal(cleanAuth.dmarc, 'pass')
    assert.equal(cleanAuth.arc, 'pass')
    assert.equal(cleanAuth.signingDomain, 'example.com')
    assert.equal(cleanAuth.authservId, 'mx.example.org')
    assert.deepEqual(cleanAuth.alignment, {
        returnPathMismatch: false,
        replyToMismatch: false,
        dkimFromMismatch: false,
    })

    const forwardedWithMismatch = [
        'Return-Path: <bounce@mailer.other.net>',
        'From: Billing <billing@company.co.uk>',
        'Reply-To: "Urgent" <collector@evil.invalid>',
        'Authentication-Results: mx.recipient.org;',
        ' spf=softfail smtp.mailfrom=bounce@mailer.other.net;',
        ' dkim=fail header.i=@spoofed.invalid;',
        ' dkim=neutral header.d="relay.other.net";',
        ' dmarc=fail header.from=company.co.uk',
        'ARC-Authentication-Results: i=2; forwarder.example.org; spf=pass; dkim=pass header.d=company.co.uk; arc=pass',
        'ARC-Authentication-Results: i=1; list.example.net; spf=pass; dkim=pass header.d=company.co.uk; arc=none',
        'ARC-Seal: i=2; a=rsa-sha256; t=1718446530; cv=fail; d=forwarder.example.org; s=arc1',
    ].join('\n')

    const auth = analyzeAuthChain(forwardedWithMismatch)
    assert.equal(auth.spf, 'softfail')
    assert.equal(auth.dkim, 'fail')
    assert.equal(auth.dmarc, 'fail')
    assert.equal(auth.arc, 'pass')
    assert.equal(auth.signingDomain, 'company.co.uk')
    assert.deepEqual(auth.alignment, {
        returnPathMismatch: true,
        replyToMismatch: true,
        dkimFromMismatch: false,
    })
    assert.equal(auth.arcResults.length, 2)
    assert.equal(auth.arcResults[0].instance, 2)
    assert.equal(auth.arcResults[1].instance, 1)
})

test('analyzeAuthChain falls back to ARC-Seal cv and handles empty Return-Path bounces', () => {
    const headers = [
        'Return-Path: <>',
        'From: postmaster@mail.company.com.tr',
        'Reply-To: support@company.com.tr',
        'ARC-Seal: i=1; a=rsa-sha256; cv=pass; d=mx.company.com.tr',
        'DKIM-Signature: v=1; a=ed25519-sha256; d=company.com.tr; s=ed1',
    ].join('\n')

    const auth = analyzeAuthChain(headers)
    assert.equal(auth.spf, 'none')
    assert.equal(auth.dkim, 'none')
    assert.equal(auth.dmarc, 'none')
    assert.equal(auth.arc, 'pass')
    assert.equal(auth.signingDomain, 'company.com.tr')
    assert.equal(auth.domains.returnPath, null)
    assert.deepEqual(auth.alignment, {
        returnPathMismatch: false,
        replyToMismatch: false,
        dkimFromMismatch: false,
    })
})

test('getOrganizationalDomain handles standard and multi-label public suffixes', () => {
    assert.equal(getOrganizationalDomain('mail.example.com'), 'example.com')
    assert.equal(getOrganizationalDomain('billing.sub.company.co.uk'), 'company.co.uk')
    assert.equal(getOrganizationalDomain('destek.sirket.com.tr'), 'sirket.com.tr')
    assert.equal(getOrganizationalDomain('<>'), null)
})

test('buildForensicsReport returns clean summary for healthy encrypted message and zero network calls', (t) => {
    const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network call'))
    const report = buildForensicsReport(CLEAN_HEADERS)
    const repeat = buildForensicsReport(CLEAN_HEADERS)

    assert.deepEqual(report, repeat)
    assert.equal(fetchSpy.mock.callCount(), 0)
    assert.equal(report.hops.length, 2)
    assert.equal(report.totalDeliveryMs, 5000)
    assert.equal(report.unencryptedHopCount, 0)
    assert.equal(report.delayedHopCount, 0)
    assert.equal(report.clockSkewHopCount, 0)
    assert.deepEqual(report.anomalies, [])
    assert.equal(report.authVerdicts.spf, 'pass')
    assert.equal(report.authVerdicts.dkim, 'pass')
    assert.equal(report.authVerdicts.dmarc, 'pass')
    assert.equal(report.authVerdicts.arc, 'pass')
    assert.equal(report.metadata.subject, 'Quarterly security update')
})

test('buildForensicsReport emits all expected anomaly warnings', () => {
    const suspicious = [
        'Return-Path: <bounce@bulk.other.net>',
        'From: CFO <cfo@example.com>',
        'Reply-To: Accounts <pay@scam.invalid>',
        'Received: from relay.other.net by mx.example.org with SMTP; Mon, 15 Jun 2026 10:17:00 +0000',
        'Received: from origin.other.net by relay.other.net with ESMTPS; Mon, 15 Jun 2026 10:15:00 +0000',
        'Received: from laptop.local by origin.other.net with ESMTPSA; Mon, 15 Jun 2026 10:15:10 +0000',
        'Authentication-Results: mx.example.org; spf=fail; dkim=fail header.d=other.net; dmarc=fail; arc=fail',
        'Subject: Wire transfer',
    ].join('\n')

    const report = buildForensicsReport(suspicious)
    assert.equal(report.hops.length, 3)
    assert.equal(report.unencryptedHopCount, 1)
    assert.equal(report.delayedHopCount, 1)
    assert.equal(report.clockSkewHopCount, 1)
    assert.equal(report.totalDeliveryMs, 120_000)

    assert.ok(report.anomalies.includes('Unencrypted SMTP hop detected'))
    assert.ok(report.anomalies.includes('Delayed hop (>60s)'))
    assert.ok(report.anomalies.includes('Clock skew detected between mail servers'))
    assert.ok(report.anomalies.includes('Reply-To domain differs from From domain'))
    assert.ok(report.anomalies.includes('Return-Path domain differs from From domain'))
    assert.ok(report.anomalies.includes('DKIM signing domain differs from From domain'))
    assert.ok(report.anomalies.includes('SPF authentication failed'))
    assert.ok(report.anomalies.includes('DKIM signature verification failed'))
    assert.ok(report.anomalies.includes('DMARC policy check failed'))
    assert.ok(report.anomalies.includes('ARC forwarding chain validation failed'))
})

test('formatDurationMs formats milliseconds, seconds, minutes, hours, and missing values', () => {
    assert.equal(formatDurationMs(0), '0 ms')
    assert.equal(formatDurationMs(420), '420 ms')
    assert.equal(formatDurationMs(2000), '2 s')
    assert.equal(formatDurationMs(2500), '2.5 s')
    assert.equal(formatDurationMs(75_000), '1m 15s')
    assert.equal(formatDurationMs(120_000), '2m')
    assert.equal(formatDurationMs(3_900_000), '1h 5m')
    assert.equal(formatDurationMs(null), '—')
})
