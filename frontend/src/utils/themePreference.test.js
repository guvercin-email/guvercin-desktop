import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { applyThemePreference, upsertCustomTheme } from '../theme/themeManager.js'

test('the newest theme wins an out-of-order load and clears custom variables on reset', async (t) => {
    const { window } = new JSDOM('', { url: 'https://example.test/' })
    const { document, localStorage } = window
    const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage }
    Object.assign(globalThis, { window, document, localStorage })
    t.after(() => {
        Object.assign(globalThis, previous)
        window.close()
    })

    const response = (name) => Response.json({ name, vars: { '--test-color': name } })
    let finishDark
    t.mock.method(globalThis, 'fetch', (url) => url.includes('dark')
        ? new Promise((resolve) => { finishDark = () => resolve(response('dark')) })
        : Promise.resolve(response('light')))
    upsertCustomTheme({ name: 'custom', vars: { '--test-color': 'blue', '--custom-only': 'red' } })

    const dark = applyThemePreference({ mode: 'manual', name: 'dark' })
    await applyThemePreference({ mode: 'manual', name: 'custom' })
    finishDark()
    await dark
    const root = document.documentElement
    assert.equal(root.dataset.theme, 'custom')
    assert.equal(root.style.getPropertyValue('--custom-only'), 'red')

    await applyThemePreference({ mode: 'manual', name: 'light' })
    assert.equal(root.dataset.theme, 'light')
    assert.equal(root.style.getPropertyValue('--custom-only'), '')
    assert.equal(root.style.getPropertyValue('--test-color'), 'light')
})
