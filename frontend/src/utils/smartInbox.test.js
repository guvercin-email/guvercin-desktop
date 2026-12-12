import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyMail, groupMailsByCategory } from './smartInbox.js'

test('classifyMail identifies receipts and invoices in English and Turkish', () => {
    assert.equal(classifyMail({
        address: 'billing@cloud.example',
        subject: 'Your monthly statement',
    }), 'receipts')

    assert.equal(classifyMail({
        address: 'store@shop.example',
        subject: 'Order confirmation #12345',
    }), 'receipts')

    assert.equal(classifyMail({
        address: 'bilgi@magaza.com.tr',
        subject: 'E-Fatura ve siparişiniz hakkında',
    }), 'receipts')

    assert.equal(classifyMail({
        address: 'noreply@bank.com.tr',
        subject: 'Ödeme dekontu',
    }), 'receipts')
})

test('classifyMail identifies newsletters via List-Unsubscribe, List-Id, and sender/subject', () => {
    assert.equal(classifyMail({
        address: 'hello@sub.example',
        subject: 'Friday thoughts',
        headers: { 'List-Unsubscribe': '<mailto:unsub@sub.example>' },
    }), 'newsletters')

    assert.equal(classifyMail({
        address: 'editor@tech.example',
        subject: 'Haftalık özet ve bülten',
    }), 'newsletters')

    assert.equal(classifyMail({
        address: 'newsletter@design.example',
        subject: 'Issue #42',
    }), 'newsletters')
})

test('classifyMail identifies automated notifications and security alerts', () => {
    assert.equal(classifyMail({
        address: 'noreply@service.example',
        subject: 'Your account update',
    }), 'notifications')

    assert.equal(classifyMail({
        address: 'security@app.com.tr',
        subject: 'Doğrulama kodu: 482910',
    }), 'notifications')

    assert.equal(classifyMail({
        address: 'notifications@github.com',
        subject: 'Alice commented on pull request #12',
        headers: { 'List-Id': 'repo.github.com' },
    }), 'notifications')
})

test('classifyMail defaults person-to-person messages to primary and groups batches cleanly', () => {
    const personal = { address: 'alice@company.com', subject: 'Lunch tomorrow?' }
    const receipt = { address: 'orders@store.com', subject: 'Your receipt' }
    const newsletter = { address: 'digest@news.com', subject: 'Weekly digest' }
    const alert = { address: 'no-reply@auth.com', subject: 'New sign-in detected' }

    assert.equal(classifyMail(personal), 'primary')
    assert.equal(classifyMail(null), 'primary')

    const grouped = groupMailsByCategory([personal, receipt, newsletter, alert])
    assert.deepEqual(grouped.primary, [personal])
    assert.deepEqual(grouped.receipts, [receipt])
    assert.deepEqual(grouped.newsletters, [newsletter])
    assert.deepEqual(grouped.notifications, [alert])
})
