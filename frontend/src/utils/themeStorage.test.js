import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import {
    applyThemePreference,
    baseThemeNameFor,
    getAvailableThemes,
    loadThemeJson,
    nativeThemeName,
} from '../theme/themeManager.js'
import { importThemeFromFile } from '../theme/importThemeFile.js'

const BUILTIN = {
    light: { name: 'light', vars: { '--c-bg': '#f4f4f2', '--c-accent-2': '#a87600', '--c-focus-ring': '#a87600', '--focus-ring-primary': '0 0 0 2px #a87600' } },
    dark: { name: 'dark', vars: { '--c-bg': '#141517', '--c-accent-2': '#f5c518', '--c-focus-ring': '#f5c518', '--focus-ring-primary': '0 0 0 2px #f5c518' } },
}

function setup(t, { desktop = false, osDark = false } = {}) {
    const { window } = new JSDOM('', { url: 'https://example.test/' })
    const previous = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage }
    Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage })
    window.matchMedia = () => ({ matches: osDark, addEventListener() {}, removeEventListener() {} })
    t.mock.method(globalThis, 'fetch', async (url) => Response.json(BUILTIN[String(url).includes('dark') ? 'dark' : 'light']))
    const files = new Map()
    const calls = []
    if (desktop) {
        window.__TAURI_INTERNALS__ = {
            invoke: async (command, args) => {
                calls.push([command, args])
                if (command === 'list_user_themes') return [...files.keys()].sort()
                if (command === 'write_user_theme') return void files.set(nativeThemeName(args.name), args.json)
                if (command === 'read_user_theme') {
                    const raw = files.get(nativeThemeName(args.name))
                    if (!raw) throw new Error('No such file or directory')
                    return raw
                }
                throw new Error(`unexpected ${command}`)
            },
        }
    }
    t.after(() => {
        Object.assign(globalThis, previous)
        window.close()
    })
    return { window, files, calls }
}

function storeWebViewTheme(theme) {
    localStorage.setItem(`custom_theme_${theme.name}`, JSON.stringify(theme))
    const index = JSON.parse(localStorage.getItem('custom_themes_index') || '[]')
    localStorage.setItem('custom_themes_index', JSON.stringify([...index, theme.name]))
}

test('a custom theme is layered on the builtin of its own brightness', () => {
    assert.equal(baseThemeNameFor({ vars: { '--c-bg': '#fdf6e3' } }, 'dark'), 'light')
    assert.equal(baseThemeNameFor({ vars: { '--c-bg': 'rgb(0, 43, 54)' } }, 'light'), 'dark')
    assert.equal(baseThemeNameFor({ vars: { '--c-surface-1': '#fff' } }, 'dark'), 'light')
    // Nothing to judge by: follow the OS, whose builtin then also supplies the background.
    assert.equal(baseThemeNameFor({ vars: { '--c-text-1': '#000' } }, 'dark'), 'dark')
    assert.equal(baseThemeNameFor({ vars: { '--c-bg': 'var(--x)' } }, 'light'), 'light')
})

test('a legacy light theme on a dark desktop does not inherit the dark focus ring', async (t) => {
    setup(t, { osDark: true })
    storeWebViewTheme({ name: 'paper', vars: { '--c-bg': '#fdf6e3', '--c-text-1': '#222222' } })
    await applyThemePreference({ mode: 'manual', name: 'paper' })
    const style = document.documentElement.style
    assert.equal(style.getPropertyValue('--c-focus-ring'), '#a87600')
    assert.equal(style.getPropertyValue('--c-bg'), '#fdf6e3')
})

test('a legacy theme that sets --c-accent-2 keeps it as its focus ring', async (t) => {
    setup(t, { osDark: true })
    storeWebViewTheme({ name: 'mint', vars: { '--c-bg': '#ffffff', '--c-accent-2': '#00695c' } })
    await applyThemePreference({ mode: 'manual', name: 'mint' })
    const style = document.documentElement.style
    assert.equal(style.getPropertyValue('--c-focus-ring'), 'var(--c-accent-2)')
    assert.equal(style.getPropertyValue('--focus-ring-primary'), '0 0 0 2px var(--c-focus-ring)')
    assert.equal(style.getPropertyValue('--c-accent-2'), '#00695c')
})

test('a theme that defines its own focus ring keeps it', async (t) => {
    setup(t)
    storeWebViewTheme({ name: 'night', vars: { '--c-bg': '#101010', '--c-focus-ring': '#66ccff' } })
    await applyThemePreference({ mode: 'manual', name: 'night' })
    const style = document.documentElement.style
    assert.equal(style.getPropertyValue('--c-focus-ring'), '#66ccff')
    assert.equal(style.getPropertyValue('--c-accent-2'), '#f5c518') // dark base, not the light OS default
})

test('the desktop app moves themes stranded in WebView storage into the theme folder once', async (t) => {
    const { files, calls } = setup(t, { desktop: true })
    const legacy = { name: 'My Theme', label: 'My Theme', vars: { '--c-bg': '#ffffff' } }
    storeWebViewTheme(legacy)
    storeWebViewTheme({ name: 'broken', vars: {} })
    localStorage.setItem('theme_name', 'My Theme')

    assert.deepEqual(await getAvailableThemes(), ['light', 'dark', 'my-theme'])
    assert.deepEqual(JSON.parse(files.get('my-theme')).vars, legacy.vars)
    assert.equal(localStorage.getItem('theme_name'), 'my-theme')
    // The WebView copy stays for one release, so a downgrade still finds it.
    assert.ok(localStorage.getItem('custom_theme_My Theme'))

    await getAvailableThemes()
    assert.equal(calls.filter(([command]) => command === 'write_user_theme').length, 1)
    assert.deepEqual((await loadThemeJson('my-theme')).vars, legacy.vars)
})

test('a theme selected before its migration ran still loads from WebView storage', async (t) => {
    const { calls } = setup(t, { desktop: true })
    storeWebViewTheme({ name: 'sepia', vars: { '--c-bg': '#f4ecd8' } })
    assert.deepEqual((await loadThemeJson('sepia')).vars, { '--c-bg': '#f4ecd8' })
    assert.deepEqual(calls.map(([command]) => command), ['read_user_theme'])
    await assert.rejects(() => loadThemeJson('missing'), /No such file/)
})

test('the browser build keeps custom themes in localStorage', async (t) => {
    const { calls } = setup(t)
    storeWebViewTheme({ name: 'paper', vars: { '--c-bg': '#fdf6e3' } })
    assert.deepEqual(await getAvailableThemes(), ['light', 'dark', 'paper'])
    assert.equal(calls.length, 0)
})

test('a theme imported in the desktop app lands in the theme folder, not WebView storage', async (t) => {
    const { window, files } = setup(t, { desktop: true })
    const previousReader = globalThis.FileReader
    globalThis.FileReader = window.FileReader
    t.after(() => { globalThis.FileReader = previousReader })
    const file = new window.File([JSON.stringify({ name: 'ocean', vars: { '--c-bg': '#003049' } })], 'ocean.json')
    assert.deepEqual(await importThemeFromFile(file, { skipTempKeys: true }), { ok: true, themeName: 'ocean' })
    assert.ok(files.has('ocean'))
    assert.equal(localStorage.getItem('custom_theme_ocean'), null)
})
