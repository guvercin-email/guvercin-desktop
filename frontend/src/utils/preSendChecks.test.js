import assert from 'node:assert/strict'
import test from 'node:test'
import {
    checkEmptySubject,
    checkExternalReplyAll,
    checkForgottenAttachment,
    checkSimilarRecipients,
} from './preSendChecks.js'

test('checkForgottenAttachment flags English and Turkish attachment mentions when no files are attached', () => {
    assert.equal(checkForgottenAttachment('Please find the report attached.', 0), true)
    assert.equal(checkForgottenAttachment('I have enclosed the invoice.', 0), true)
    assert.equal(checkForgottenAttachment('Raporu ekledim, inceleyebilirsiniz.', 0), true)
    assert.equal(checkForgottenAttachment('Ekteki belgeyi paylaşıyorum.', 0), true)
    assert.equal(checkForgottenAttachment('İlişikte faturayı bulabilirsiniz.', 0), true)
    assert.equal(checkForgottenAttachment('Dosyayı ekte gönderiyorum.', 0), true)
})

test('checkForgottenAttachment returns false when attachments exist or no mention is present', () => {
    assert.equal(checkForgottenAttachment('Please find the report attached.', 1), false)
    assert.equal(checkForgottenAttachment('Raporu ekledim.', 2), false)
    assert.equal(checkForgottenAttachment('Merhaba, yarın saat 10:00 uygun mu?', 0), false)
    assert.equal(checkForgottenAttachment('', 0), false)
})

test('checkForgottenAttachment ignores quoted reply text', () => {
    const plainReply = [
        'Teşekkürler, inceledim.',
        '',
        '> Raporu ekte gönderdim.',
        '> Please see attached file.',
    ].join('\n')
    assert.equal(checkForgottenAttachment(plainReply, 0), false)

    const htmlReply = '<p>Looks good, thanks!</p><blockquote>Please find the attachment.</blockquote>'
    assert.equal(checkForgottenAttachment(htmlReply, 0), false)

    const forwardedReply = 'Onaylıyorum.\n\n---- Original message ----\nEkteki dosyayı inceleyin.'
    assert.equal(checkForgottenAttachment(forwardedReply, 0), false)
})

test('checkEmptySubject detects missing or whitespace-only subjects', () => {
    assert.equal(checkEmptySubject(''), true)
    assert.equal(checkEmptySubject('   \t\n  '), true)
    assert.equal(checkEmptySubject(null), true)
    assert.equal(checkEmptySubject(undefined), true)
    assert.equal(checkEmptySubject('Q4 Budget'), false)
})

test('checkExternalReplyAll flags external domains on multi-recipient replies', () => {
    const result = checkExternalReplyAll(
        'alice@company.com',
        ['Bob <bob@company.com>', 'carol@partner.org'],
        ['dave@vendor.net'],
    )
    assert.equal(result.hasExternal, true)
    assert.deepEqual(result.externalRecipients, ['carol@partner.org', 'dave@vendor.net'])
    assert.deepEqual(result.externalDomains, ['partner.org', 'vendor.net'])
})

test('checkExternalReplyAll does not flag single-recipient or all-internal replies', () => {
    const singleExternal = checkExternalReplyAll('alice@company.com', ['carol@partner.org'], [])
    assert.equal(singleExternal.hasExternal, false)
    assert.deepEqual(singleExternal.externalRecipients, [])

    const allInternal = checkExternalReplyAll(
        'alice@company.com',
        ['bob@company.com'],
        ['charlie@company.com'],
    )
    assert.equal(allInternal.hasExternal, false)
    assert.deepEqual(allInternal.externalDomains, [])
})

test('checkSimilarRecipients detects typos and same-local-part cross-domain collisions', () => {
    const pairs = checkSimilarRecipients([
        'Alice <alice.smith@company.com>',
        'alice.smyth@company.com',
        'alice.smith@external.org',
        'bob@company.com',
    ])
    assert.deepEqual(pairs, [
        ['alice.smith@company.com', 'alice.smyth@company.com'],
        ['alice.smith@company.com', 'alice.smith@external.org'],
    ])
})

test('checkSimilarRecipients ignores distinct recipients and duplicates', () => {
    const pairs = checkSimilarRecipients([
        'alice@company.com',
        'ALICE@company.com',
        'finance@partner.org',
        'support@vendor.io',
    ])
    assert.deepEqual(pairs, [])
})
