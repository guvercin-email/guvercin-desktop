import assert from 'node:assert/strict'
import test from 'node:test'
import { persistDraftRecovery, sanitizeDraftForLocalRecovery } from './draftRecovery.js'

test('sanitizeDraftForLocalRecovery strips attachment base64 payloads and bcc', () => {
    const draft = {
        subject: 'Quarterly Report',
        to: ['alice@example.com'],
        bcc: ['secret@example.com'],
        plainBody: 'Hello',
        attachments: [
            {
                id: 'att-1',
                name: 'report.pdf',
                mimeType: 'application/pdf',
                size: 102400,
                disposition: 'attachment',
                base64: 'JVBERi0xLjQK...',
                data_base64: 'JVBERi0xLjQK...',
            },
        ],
    }

    const sanitized = sanitizeDraftForLocalRecovery(draft)
    assert.equal(sanitized.subject, 'Quarterly Report')
    assert.deepEqual(sanitized.bcc, [])
    assert.equal(sanitized.attachments.length, 1)
    assert.equal(sanitized.attachments[0].name, 'report.pdf')
    assert.equal(sanitized.attachments[0].size, 102400)
    assert.equal(sanitized.attachments[0].base64, undefined)
    assert.equal(sanitized.attachments[0].data_base64, undefined)
    assert.equal(sanitized.attachments[0].strippedFromRecovery, true)
})

test('persistDraftRecovery reports quota errors via return value and onError callback', () => {
    const originalStorage = globalThis.localStorage
    const quotaErr = new Error('QuotaExceededError')
    quotaErr.name = 'QuotaExceededError'

    globalThis.localStorage = {
        setItem() {
            throw quotaErr
        },
    }

    let reported = null
    try {
        const result = persistDraftRecovery('compose_recovery_test', { subject: 'Hi' }, (err) => {
            reported = err
        })
        assert.equal(result.ok, false)
        assert.equal(result.error, quotaErr)
        assert.equal(reported, quotaErr)
    } finally {
        globalThis.localStorage = originalStorage
    }
})
