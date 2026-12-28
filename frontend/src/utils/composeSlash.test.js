import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorState, TextSelection } from 'prosemirror-state'
import { schema } from 'prosemirror-schema-basic'
import { editorDraftKey, normalizeComposeDraft } from './compose.js'
import { slashOptions, slashTrigger } from './composeSlash.js'

test('slash boundaries and Turkish and English aliases', () => {
    function trigger(text) {
        const doc = schema.node('doc', null, [schema.node('paragraph', null, schema.text(text))])
        return slashTrigger(EditorState.create({ doc, selection: TextSelection.atEnd(doc) }))
    }
    for (const text of ['a/b', 'https://', 'https://example.test/path', 'a /3', 'x /abc.']) {
        assert.equal(trigger(text), null)
    }
    const items = ['snippet', 'template', 'signature', 'slots'].map((kind) => ({ kind }))
    for (const [text, kind] of [
        ['/şab', 'template'], ['text /tem', 'template'], ['/metin', 'snippet'], ['/snippet', 'snippet'],
        [' /İMZA', 'signature'], ['/sig', 'signature'], ['/uygun', 'slots'], ['/calendar', 'slots'],
    ]) {
        const { from, to, query } = trigger(text)
        assert.equal(text.slice(from - 1, to - 1), '/' + query)
        assert.deepEqual(slashOptions(items, query), [{ kind }])
    }
})

test('unsaved draft identities survive edits and stay out of persisted data', () => {
    const first = normalizeComposeDraft({})
    const edited = normalizeComposeDraft({ ...first, subject: 'Change' })
    const other = normalizeComposeDraft({})
    assert.equal(edited[editorDraftKey], first[editorDraftKey])
    assert.notEqual(first[editorDraftKey], other[editorDraftKey])
    assert.equal(JSON.stringify(first), JSON.stringify(other))
})
