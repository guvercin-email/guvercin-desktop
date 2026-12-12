import assert from 'node:assert/strict'
import test from 'node:test'
import {
    createIdentity,
    createSnippet,
    deleteIdentity,
    deleteSnippet,
    expandSnippetVariables,
    listIdentities,
    listSnippets,
    updateIdentity,
    updateSnippet,
} from './identitiesApi.js'

function mockFetch(t, body, status = 200) {
    const calls = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { pathname } = new URL(url)
        calls.push([options.method, pathname, options.body && JSON.parse(options.body)])
        return new Response(JSON.stringify(body), { status })
    })
    return calls
}

test('fills every known placeholder, as often as it appears', () => {
    assert.equal(
        expandSnippetVariables('{name} <{email}> on {date}, {name}', { name: 'Ayşe', email: 'a@example.com', date: '1 May' }),
        'Ayşe <a@example.com> on 1 May, Ayşe',
    )
})

test('keeps unknown placeholders and those without a value', () => {
    assert.equal(expandSnippetVariables('{name} {date} {company} {Name}', { name: '' }), ' {date} {company} {Name}')
    assert.equal(expandSnippetVariables('{email}'), '{email}')
    assert.equal(expandSnippetVariables(undefined, { name: 'x' }), '')
})

test('does not expand placeholders or patterns found in values', () => {
    assert.equal(expandSnippetVariables('{name}', { name: '{email} $&', email: 'a@example.com' }), '{email} $&')
})

test('escapes values only for HTML', () => {
    const vars = { name: `<b a="1">&'` }
    assert.equal(expandSnippetVariables('<p>{name}</p>', vars, { html: true }), '<p>&lt;b a=&quot;1&quot;&gt;&amp;&#39;</p>')
    assert.equal(expandSnippetVariables('{name}', vars), vars.name)
})

test('maps identity and snippet operations to their endpoints', async (t) => {
    const calls = mockFetch(t, [])
    const body = { name: 'x' }

    await listIdentities(1)
    await createIdentity(1, body)
    await updateIdentity(1, 2, body)
    await deleteIdentity(1, 2)
    await listSnippets(1)
    await createSnippet(1, body)
    await updateSnippet(1, 3, body)
    await deleteSnippet(1, 3)

    assert.deepEqual(calls, [
        ['GET', '/api/identities/1', undefined],
        ['POST', '/api/identities/1', body],
        ['PUT', '/api/identities/1/2', body],
        ['DELETE', '/api/identities/1/2', undefined],
        ['GET', '/api/snippets/1', undefined],
        ['POST', '/api/snippets/1', body],
        ['PUT', '/api/snippets/1/3', body],
        ['DELETE', '/api/snippets/1/3', undefined],
    ])
})

test('reports the message the backend sends with an error', async (t) => {
    mockFetch(t, { status: 'error', message: 'Invalid email address.' }, 400)
    await assert.rejects(createIdentity(1, {}), { message: 'Invalid email address.' })
})
