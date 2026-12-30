import test from 'node:test'
import assert from 'node:assert/strict'
import { changeFavoriteFolder, favoriteFolders, moveFavorite, readMailboxDisplay, renamedFolder, setFavorite, updateMailboxDisplay } from './favoriteFolders.js'

test('only INBOX ignores case, paths stay distinct and invalid settings are ignored', () => {
    assert.deepEqual(favoriteFolders(['inbox', 'INBOX', 'A/X', 'B/X', 'a/X', 'A/X',
        '', null, 12, '../A', 'A/./X', '/A', 'A//X', 'B\nC']), ['INBOX', 'A/X', 'B/X', 'a/X'])
    assert.deepEqual(favoriteFolders({}), [])
    assert.deepEqual(setFavorite(['INBOX'], 'Inbox', true), ['INBOX'])
    assert.deepEqual(setFavorite(['INBOX'], 'Inbox', false), [])
    assert.deepEqual(moveFavorite(['A', 'hidden', 'B'], 'B', 'A'), ['B', 'hidden', 'A'])
})

test('rename and delete affect only the exact path and slash descendants', () => {
    const paths = ['A', 'AB', 'A/B', 'A/B/C', 'A.B', 'Z/B']
    assert.deepEqual(changeFavoriteFolder(paths, 'A', 'Z'), ['Z', 'AB', 'Z/B', 'Z/B/C', 'A.B'])
    assert.deepEqual(changeFavoriteFolder(paths, 'A'), ['AB', 'A.B', 'Z/B'])
    assert.equal(renamedFolder(paths, ['A', 'AB', 'A/C', 'A/C/C', 'A.B', 'Z/B'], 'A/B'), 'A/C')
    assert.equal(renamedFolder(paths, paths, 'A'), null)
    assert.equal(renamedFolder(['A', 'A/B'], ['C', 'C/D'], 'A'), null)
    assert.equal(renamedFolder(['A', 'B'], ['C', 'D'], 'A'), null)
    assert.equal(renamedFolder(['A/B'], ['C/B'], 'A/B'), null)
})

test('read-modify-write preserves other settings and accounts and surfaces storage errors', (t) => {
    const data = new Map()
    t.after(() => { delete globalThis.localStorage })
    globalThis.localStorage = {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    }
    const pin = ({ favorites }) => ({ favorites: setFavorite(favorites, 'INBOX', true) })
    const previous = { hidden: ['A'], colors: { work: 'blue' }, favorites: ['B'], future: true }
    data.set('mailbox_display_1', JSON.stringify(previous))
    updateMailboxDisplay(1, pin)
    assert.deepEqual(readMailboxDisplay(1), { ...previous, favorites: ['B', 'INBOX'] })
    assert.deepEqual(readMailboxDisplay(2), {})
    assert.throws(() => updateMailboxDisplay(null, pin))
    data.set('mailbox_display_2', '{')
    assert.deepEqual(readMailboxDisplay(2), {})
    assert.throws(() => updateMailboxDisplay(2, pin))
    assert.equal(data.get('mailbox_display_2'), '{')
    localStorage.setItem = () => { throw new Error('quota') }
    assert.throws(() => updateMailboxDisplay(1, pin), /quota/)
    localStorage.getItem = () => { throw new Error('denied') }
    assert.deepEqual(readMailboxDisplay(1), {})
})
