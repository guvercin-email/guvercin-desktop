import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { normalizeThread } from './threadApi.js'
import { buildThreadFile, exportEntry, prepareThreadExport, referenceChain, threadFilename } from './threadExport.js'

function message(uid, extra = {}) {
    return {
        uid: String(uid), uidValidity: 12, mailbox: 'INBOX', dateMs: uid * 1000,
        from: { name: 'Ada', address: 'ada@example.org' }, to: 'team@example.org',
        messageId: `<${uid}@example.org>`, isAnchor: uid === 1, matchedBy: 'references',
        subject: 'Status', ...extra,
    }
}

function model(entries) {
    return { subject: 'Status', entries, missing: entries.filter(entry => !entry.text).length, truncated: false }
}

test('only public fields survive, including for nested attachment data and injected headers', () => {
    const entry = exportEntry(message(1, {
        bcc: 'hidden-summary', privateNote: 'hidden-note', snippet: 'hidden-snippet',
        subject: 'Status\r\nBcc: hidden-injection',
    }), {
        bcc: 'hidden-recipient', Bcc: 'hidden-recipient-2', bcc_value: 'hidden-copy',
        private_note: 'hidden-note', notes: ['hidden-notes'], raw_rfc822: 'hidden-raw',
        headers: { BCC: 'hidden-header' }, to: 'hidden-wrong-source',
        plain_body: 'Public body', html_body: '<p>hidden-alternative</p>',
        attachments: [{ filename: 'agenda.pdf', data_base64: 'hidden-payload' }, { filename: 'hidden-inline', is_inline: true }],
    })
    assert.doesNotMatch(JSON.stringify(entry), /bcc|hidden/i)
    for (const format of ['md', 'html']) {
        const file = buildThreadFile(model([entry]), format)
        assert.doesNotMatch(file.text, /bcc|hidden/i)
        for (const field of ['agenda.pdf', 'Public body', 'Ada', 'team@example.org']) assert.ok(file.text.includes(field))
        assert.equal(file.partial, false)
    }
})

test('HTML-only mail becomes inert readable text and does not carry styles, resources or scripts', t => {
    const { window } = new JSDOM()
    globalThis.document = window.document
    t.after(() => { delete globalThis.document; window.close() })
    const entry = exportEntry(message(1, { from: { name: '</title><script>bad()</script>' } }), {
        plain_body: '  ',
        html_body: `<style>remote</style><p onclick="bad()">Hello &amp; welcome<br>again</p>
            <img src="https://remote.test/pixel"><iframe src="https://remote.test"></iframe>
            <a href="javascript:bad()">Details</a><script>remote()</script><span hidden>invisible</span>`,
    })
    assert.match(entry.text, /Hello & welcome\nagain/)
    assert.match(entry.text, /Details/)
    const file = buildThreadFile(model([entry]), 'html')
    assert.doesNotMatch(file.text, /remote|onclick|javascript:|invisible|<script|<img|<iframe/i)
    assert.match(file.text, /&lt;script&gt;/)
    assert.match(file.text, /@media print/)
    assert.match(file.text, /default-src 'none'/)
})

test('Markdown cannot inject an image, raw HTML, a heading or a link from any public field', () => {
    const attack = '![track](https://example.org) <img src=x> [click](javascript:run)'
    const entry = exportEntry(message(1, { subject: attack, to: attack }), { plain_body: attack + '\n# Heading' })
    const file = buildThreadFile({ ...model([entry]), subject: attack }, 'md')
    assert.doesNotMatch(file.text, /!\[|\]\(|<img |\n# Heading/)
    assert.match(file.text, /track/)
})

test('empty, absent and whitespace bodies are explicitly partial in both formats', () => {
    for (const content of [null, {}, { plain_body: '' }, { plain_body: '\t  \n' }]) {
        const entry = exportEntry(message(1, { snippet: 'snippet only' }), content)
        for (const format of ['md', 'html']) {
            const file = buildThreadFile(model([entry]), format)
            assert.equal(file.partial, true)
            assert.match(file.text, /Partial export/)
            assert.match(file.text, /Body unavailable/)
            assert.doesNotMatch(file.text, /snippet only|undefined|null/)
        }
    }
})

test('filename removes path, control and bidi characters and bounds UTF-8 length', () => {
    assert.equal(threadFilename('Q3 plan', 'md'), 'thread-Q3 plan.md')
    for (const subject of ['../..\\a?b*:c\u202e.\u0000', 'CON', '  ', '📫'.repeat(300), null]) {
        const name = threadFilename(subject, 'html')
        assert.match(name, /^thread-.+\.html$/)
        assert.doesNotMatch(name, /[<>:"/\\|?*\u0000-\u001f\u202e]/)
        assert.ok(Buffer.byteLength(name) <= 255)
    }
})

test('reconstructs a transitive chain in time order, excluding a subject match and its replies', () => {
    const row = (uid, links = {}, extra = {}) => ({
        message: message(uid, extra), row: { message_id: message(uid).messageId, ...links },
    })
    const result = referenceChain([
        row(5, { references: '<4@example.org>' }),
        row(4, {}, { matchedBy: 'subject' }),
        row(3, { in_reply_to: '2@example.org' }, { dateMs: 10 }),
        row(2, { references: '<1@EXAMPLE.ORG>' }, { dateMs: 1000, mailbox: 'Sent' }),
        row(1), row(6),
    ])
    assert.deepEqual(result.map(item => item.uid), ['3', '1', '2'])
})

test('output byte limit applies after escaping without breaking UTF-8 or the HTML document', () => {
    const large = exportEntry(message(1), { plain_body: '📫'.repeat(40000) })
    for (const format of ['md', 'html']) {
        const file = buildThreadFile(model([large, large]), format)
        assert.equal(file.count, 1)
        assert.equal(file.partial, true)
        assert.ok(Buffer.byteLength(file.text) <= 256 * 1024)
        if (format === 'html') assert.ok(file.text.endsWith('</body></html>'))
        assert.equal(buildThreadFile(model([{ ...large, text: large.text.repeat(2) }]), format), null)
    }
})

test('limits exports to 30, retains a late anchor and never requests unrelated bodies', async t => {
    const messages = Array.from({ length: 34 }, (_, i) => message(i + 1, { isAnchor: i === 33 }))
    const bodies = []
    t.mock.method(globalThis, 'fetch', async path => {
        const url = new URL(path)
        if (url.pathname.endsWith('/messages')) {
            const id = url.searchParams.get('cursor_uid').slice(0, -1)
            return Response.json({ rows: [{ id, date_ms: id * 1000, uid_validity: 12,
                message_id: messages[id - 1].messageId, references: '<34@example.org>' }] })
        }
        const id = url.pathname.split('/').at(-1)
        bodies.push(id)
        return Response.json({ id, plain_body: 'Body ' + id })
    })
    const result = await prepareThreadExport(1, normalizeThread({ messages }), { signal: new AbortController().signal })
    assert.equal(result.truncated, true)
    assert.equal(result.entries.length, 30)
    assert.equal(bodies.length, 30)
    assert.equal(result.entries.at(-1).text, 'Body 34')
    assert.match(buildThreadFile(result, 'md').text, /Partial export/)
})
