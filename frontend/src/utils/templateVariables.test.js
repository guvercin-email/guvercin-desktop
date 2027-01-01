import assert from 'node:assert/strict'
import test from 'node:test'
import {
    STARTER_TEMPLATES,
    extractTemplateVariables,
    renderTemplate,
    resolveTemplateVariables,
} from './templateVariables.js'

test('collects unique keys in subject then body order, including adjacent and international fields', () => {
    assert.deepEqual(extractTemplateVariables({
        subject: '{{ topic }} {{topic}}{{recipient_first_name}}',
        body: '{{şirket_adı}} {{رقم}} {{topic}} {{ref-2}} {{Topic}}',
    }), ['topic', 'recipient_first_name', 'şirket_adı', 'رقم', 'ref-2', 'Topic'])
})

test('leaves malformed placeholders and legacy snippets alone', () => {
    const body = '{name} {{}} {{   }} {{{name}}} {{two words}} {{a.b}} {{key()}} {{bad\n}} {{open'
    assert.deepEqual(extractTemplateVariables({ body }), [])
    assert.deepEqual(renderTemplate({ body }, { name: 'Ada' }), { subject: '', body })
    assert.deepEqual(extractTemplateVariables({ subject: null }), [])
    assert.deepEqual(renderTemplate({}), { subject: '', body: '' })
})

const template = {
    subject: '{{recipient_first_name}} — {{today}}',
    body: '{{recipient_email}} {{sender_name}} <{{sender_email}}> {{custom_field}} {{today}}',
}

test('uses the first To contact, active identity and local date, without modifying the draft', () => {
    const now = new Date(2026, 11, 31, 23, 59)
    const context = Object.freeze({
        toRecipients: ['"Ayşe Yılmaz" <ayse@example.org>', 'Other <other@example.org>'],
        identity: { display_name: 'Jo Smith', address: 'jo@example.org' },
        from: 'other@example.org',
        locale: 'tr-TR',
        now,
    })
    const { variables, values, missing } = resolveTemplateVariables(template, context)
    assert.deepEqual(variables, extractTemplateVariables(template))
    assert.deepEqual(values, {
        recipient_first_name: 'Ayşe', recipient_email: 'ayse@example.org',
        sender_name: 'Jo Smith', sender_email: 'jo@example.org',
        today: now.toLocaleDateString('tr-TR'), custom_field: '',
    })
    assert.deepEqual(missing, ['custom_field'])
    assert.equal(renderTemplate(template, values).subject, 'Ayşe — 31.12.2026')
})

test('prefers an explicit given name and lets edits replace or clear defaults', () => {
    const context = {
        recipient: { name: 'Smith, Mary Ann', firstName: 'Mary Ann', email: 'mary@example.org' },
        sender: { name: 'Jo', email: 'jo@example.org' },
    }
    const { values, missing } = resolveTemplateVariables(template, context, {
        sender_name: '', sender_email: 'work@example.org', custom_field: 0, unrelated: 'private',
    })
    assert.equal(values.recipient_first_name, 'Mary Ann')
    assert.equal(values.sender_email, 'work@example.org')
    assert.equal(values.custom_field, '0')
    assert.ok(!Object.hasOwn(values, 'unrelated'))
    assert.deepEqual(missing, ['sender_name'])
    assert.ok(renderTemplate(template, values).body.includes('{{sender_name}}'))
})

test('reads plain compose and snippet bodies, ignoring stored markup', () => {
    for (const source of [
        { plainBody: 'Hi {{recipient_first_name}}', htmlBody: '<img src="{{unsafe}}">' },
        { plain: 'Hi {{recipient_first_name}}', html: '<p>{{unsafe}}</p>' },
    ]) {
        const { variables, values } = resolveTemplateVariables(source, {
            toRecipients: ['"Doe, Jane" <jane@example.org>'],
        })
        assert.deepEqual(variables, ['recipient_first_name'])
        assert.equal(renderTemplate(source, values).body, 'Hi Jane')
    }
})

test('missing names are not guessed from email, Cc or Bcc, and custom keys cannot read the draft', () => {
    const { values, missing } = resolveTemplateVariables(template, {
        toRecipients: ['one@example.org', 'Two <two@example.org>'],
        from: 'me@example.org', custom_field: 'private',
    })
    assert.equal(values.recipient_email, 'one@example.org')
    assert.equal(values.sender_email, 'me@example.org')
    assert.deepEqual(missing, ['recipient_first_name', 'sender_name', 'custom_field'])
    assert.deepEqual(resolveTemplateVariables({ body: '{{recipient_email}} {{bccRecipients}}' }, {
        ccRecipients: ['cc@example.org'], bccRecipients: ['hidden@example.org'],
    }).values, { recipient_email: '', bccRecipients: '' })
})

test('blank fields remain visible and typed values are literal, single-pass replacements', () => {
    const body = '{{ field }} / {{field}} / {{other}}'
    const { values, missing } = resolveTemplateVariables({ body }, {}, { field: ' \t', other: '$& $1 {{field}}' })
    assert.deepEqual(missing, ['field'])
    assert.equal(renderTemplate({ body }, values).body, '{{ field }} / {{field}} / $& $1 {{field}}')
    assert.equal(renderTemplate({ body }, { field: 'ok' }).body, 'ok / ok / {{other}}')
})

test('keeps the subject on one line and preserves plain body line breaks', () => {
    const result = renderTemplate({ subject: 'Hi\n{{name}}', body: '{{name}}' }, { name: 'A\r\nBcc: test' })
    assert.deepEqual(result, { subject: 'Hi A Bcc: test', body: 'A\r\nBcc: test' })
})

test('escapes both template and values exactly once in HTML mode', () => {
    const source = { subject: '<script>{{x}}</script>', body: '<a href="{{x}}">&amp;\n{{x}}</a>' }
    const x = `"'><img src=x onerror=alert(1)>&`
    const safe = '&quot;&#39;&gt;&lt;img src=x onerror=alert(1)&gt;&amp;'
    assert.equal(renderTemplate(source, { x }).subject, `<script>${x}</script>`)
    assert.deepEqual(renderTemplate(source, { x }, { html: true }), {
        subject: `&lt;script&gt;${safe}&lt;/script&gt;`,
        body: `&lt;a href=&quot;${safe}&quot;&gt;&amp;amp;\n${safe}&lt;/a&gt;`,
    })
})

test('prototype keys behave as ordinary fields and never resolve inherited properties', () => {
    const body = '{{__proto__}} {{constructor}} {{toString}}'
    const edits = Object.create({ constructor: 'inherited' })
    assert.equal(renderTemplate({ body }, edits).body, body)
    const { missing, values } = resolveTemplateVariables({ body }, {}, { ['__proto__']: 'literal' })
    assert.deepEqual(missing, ['constructor', 'toString'])
    assert.equal(Object.getPrototypeOf(values), Object.prototype)
    assert.equal(renderTemplate({ body }, values).body, 'literal {{constructor}} {{toString}}')
})

test('all six starters have unique ids and can be completed without leftover tokens', () => {
    assert.deepEqual(STARTER_TEMPLATES.map(({ name }) => name), [
        'Follow-up', 'Meeting request', 'Introduction', 'Out of office', 'Invoice sent', 'Thank you',
    ])
    assert.equal(new Set(STARTER_TEMPLATES.map(({ id }) => id)).size, 6)
    for (const starter of STARTER_TEMPLATES) {
        const fields = extractTemplateVariables(starter)
        assert.ok(fields.length)
        const edits = Object.fromEntries(fields.map((key) => [key, 'sample']))
        const { values, missing } = resolveTemplateVariables(starter, {}, edits)
        assert.deepEqual(missing, [])
        const { subject, body } = renderTemplate(starter, values)
        assert.ok(subject.trim() && body.trim())
        assert.doesNotMatch(subject + body, /[{}<>]/)
    }
})
