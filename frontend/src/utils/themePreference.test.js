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

test('an imported dark theme marks the root as dark-based so icon and logo rules apply', async (t) => {
    const { window } = new JSDOM('', { url: 'https://example.test/' })
    const { document, localStorage } = window
    const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage }
    Object.assign(globalThis, { window, document, localStorage })
    t.after(() => {
        Object.assign(globalThis, previous)
        window.close()
    })

    const fetched = []
    t.mock.method(globalThis, 'fetch', (url) => {
        fetched.push(url)
        const name = url.includes('dark') ? 'dark' : 'light'
        return Promise.resolve(Response.json({ name, vars: { '--c-bg': name === 'dark' ? '#141517' : '#ffffff' } }))
    })
    upsertCustomTheme({ name: 'midnight-custom', vars: { '--c-bg': '#101418', '--c-text-1': '#e8e8e8' } })
    upsertCustomTheme({ name: 'paper-custom', vars: { '--c-bg': '#fbf8f1', '--c-text-1': '#1a1a1a' } })

    const root = document.documentElement
    await applyThemePreference({ mode: 'manual', name: 'midnight-custom' })
    assert.equal(root.dataset.theme, 'midnight-custom')
    assert.equal(root.dataset.themeBase, 'dark')
    assert.ok(fetched.some((url) => url.includes('/themes/builtin/dark.json')))

    await applyThemePreference({ mode: 'manual', name: 'paper-custom' })
    assert.equal(root.dataset.theme, 'paper-custom')
    assert.equal(root.dataset.themeBase, 'light')

    await applyThemePreference({ mode: 'manual', name: 'dark' })
    assert.equal(root.dataset.theme, 'dark')
    assert.equal(root.dataset.themeBase, 'dark')
})
