import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isDesktopRuntime } from './runtime.js'

test('the desktop shell is detected by __TAURI_INTERNALS__, not the optional __TAURI__ global', () => {
    assert.equal(isDesktopRuntime({ __TAURI_INTERNALS__: {} }), true)
    assert.equal(isDesktopRuntime({ __TAURI__: {} }), false) // the old check's only signal is not enough
    assert.equal(isDesktopRuntime({}), false)
    assert.equal(isDesktopRuntime(undefined), false)
    assert.equal(isDesktopRuntime(null), false)
    // No `window` at all (Node without a DOM) is not the desktop shell.
    assert.equal(isDesktopRuntime(), false)
})
