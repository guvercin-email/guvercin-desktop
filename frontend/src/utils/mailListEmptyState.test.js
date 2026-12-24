import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailListEmptyKind } from './mailListEmptyState.js'

test('an empty folder says it is downloading while the first sync runs', () => {
    assert.equal(mailListEmptyKind({ listMode: 'folder', downloading: true }), 'downloading')
    assert.equal(mailListEmptyKind({ listMode: 'folder', syncing: true }), 'downloading')
    assert.equal(mailListEmptyKind({ listMode: 'folder' }), 'empty')
    assert.equal(mailListEmptyKind(), 'empty')
})

test('search results never claim a download is running', () => {
    assert.equal(mailListEmptyKind({ listMode: 'search', downloading: true }), 'no-results')
    assert.equal(mailListEmptyKind({ listMode: 'search', searchFailed: true }), 'none')
    assert.equal(mailListEmptyKind({ listMode: 'search', searchFailed: true, syncing: true }), 'none')
})
