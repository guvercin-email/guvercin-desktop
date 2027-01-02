import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { baseThemeNameFor, nativeThemeName, validateTheme } from '../theme/themeManager.js'
import {
  buildTheme, contrastRatio, defaultSwatches, editSwatch, evaluateContrast, exportThemeJson,
  importThemeJson, isHexColor, matchesBase, MAX_THEME_BYTES, relativeLuminance, SWATCH_TOKENS,
} from './themeStudio.js'

const sample = (base = 'light') => buildTheme({ base, label: '  Liman • Kıyı  ' })
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`)

test('WCAG 2.2 linearizes each channel on the correct side of the sRGB breakpoint', () => {
  assert.equal(relativeLuminance('#000000'), 0)
  assert.equal(relativeLuminance('#FFFFFF'), 1)
  assert.equal(relativeLuminance('#ff0000'), 0.2126)
  assert.equal(relativeLuminance('#00ff00'), 0.7152)
  assert.equal(relativeLuminance('#0000FF'), 0.0722)
  close(relativeLuminance('#0a0a0a'), 10 / 255 / 12.92)
  close(relativeLuminance('#0b0b0b'), ((11 / 255 + 0.055) / 1.055) ** 2.4)
  assert.equal(contrastRatio('#000000', '#ffffff'), 21)
  assert.equal(contrastRatio('#ffffff', '#000000'), 21)
  assert.equal(contrastRatio('#828282', '#828282'), 1)
  close(contrastRatio('#6c7075', '#f4f4f2'), 4.527135037205809)
})

test('alpha is applied in sRGB, including fractional channels and nested overlays', () => {
  assert.equal(contrastRatio('#ffffff00', '#123456'), 1)
  assert.equal(contrastRatio('#000000ff', '#ffffff'), 21)
  close(relativeLuminance('#00000080', '#ffffff'), relativeLuminance('#7f7f7f'))
  close(contrastRatio('#ff000080', '#f4f4f2'), 2.359655291169179)
  close(contrastRatio('#00000080', '#ffffff80', '#000000'), contrastRatio('#00000080', '#808080'))
  assert.throws(() => relativeLuminance('#ffffff50'), /backdrop/)
  assert.throws(() => contrastRatio('#112233', '#ffffff80'), /backdrop/)
})

test('only complete hex strings are allowed and only overlays opt in to alpha', () => {
  assert.ok(isHexColor('#aB1234'))
  assert.ok(isHexColor('#aB123400', true))
  assert.equal(isHexColor('#aB123400'), false)
  for (const value of [null, {}, ['#ffffff'], 123456, '', 'red', '#abc', '#abcd', '#1234567',
    '#gf00ff', '#abcdef\n', ' #abcdef', 'abcdef', 'rgb(0,0,0)', 'var(--x)', 'url(x)',
    '#ffffff; background: url(x)', '#ffffff!important', '#ffffff/* */']) {
    assert.equal(isHexColor(value, true), false)
    assert.throws(() => contrastRatio(value, '#ffffff'))
    assert.throws(() => contrastRatio('#ffffff', value))
  }
  for (const key of Object.keys(SWATCH_TOKENS)) {
    const swatches = { ...defaultSwatches('light'), [key]: '#abcdef00' }
    assert.throws(() => buildTheme({ base: 'light', label: 'Demo', swatches }))
    delete swatches[key]
    assert.throws(() => buildTheme({ base: 'light', label: 'Demo', swatches }))
  }
})

for (const base of ['light', 'dark']) {
  test(`${base} defaults pass all five checks and round-trip through studio and the existing loader`, () => {
    const theme = sample(base)
    const builtin = JSON.parse(readFileSync(new URL(`../../public/themes/builtin/${base}.json`, import.meta.url)))
    assert.equal(theme.base, base)
    assert.equal(theme.label, 'Liman • Kıyı')
    for (const [key, token] of Object.entries(SWATCH_TOKENS)) {
      if (key !== 'border') assert.equal(theme.vars[token], builtin.vars[token])
    }
    for (const [token, color] of Object.entries(theme.vars)) {
      assert.ok(Object.hasOwn(builtin.vars, token))
      assert.ok(isHexColor(color, token === '--c-primary-soft'))
    }
    const checks = evaluateContrast(theme)
    assert.deepEqual(checks.map(c => c.threshold), [4.5, 4.5, 4.5, 3, 4.5])
    assert.ok(checks.every(c => c.pass))
    const json = exportThemeJson(theme)
    assert.deepEqual(importThemeJson(json), theme)
    const legacy = validateTheme(json)
    assert.equal(legacy.ok, true)
    assert.deepEqual(legacy.theme.vars, theme.vars)
    assert.equal(baseThemeNameFor(legacy.theme, base === 'dark' ? 'light' : 'dark'), base)
  })
}

test('custom swatches drive the palette, readable button ink and soft overlay', () => {
  const swatches = {
    background: '#ffffff', surface: '#fafafa', primary: '#102060',
    text: '#222222', muted: '#444444', border: '#aaaaaa', extra: 'url(x)',
  }
  const { vars } = buildTheme({ label: 'Blue', base: 'light', swatches })
  for (const [key, token] of Object.entries(SWATCH_TOKENS)) assert.equal(vars[token], swatches[key])
  assert.equal(vars['--c-primary-contrast'], '#ffffff')
  assert.equal(vars['--c-focus-ring'], swatches.primary)
  assert.equal(vars['--c-primary-soft'], '#10206021')
  assert.equal(sample().vars['--c-primary-contrast'], '#000000')
  assert.ok(!JSON.stringify(vars).includes('url'))
})

test('checks use the specified pairs and unrounded ratios even when both display 4.50', () => {
  const theme = sample()
  Object.assign(theme.vars, {
    '--c-bg': '#ffffff', '--c-surface-1': '#707972', '--c-text-1': '#707972',
    '--c-text-2': '#70787c', '--c-primary-contrast': '#f2c200', '--c-focus-ring': '#ffffff',
  })
  const checks = evaluateContrast(theme)
  assert.deepEqual(checks.map(c => [c.id, c.pass]), [
    ['text', false], ['muted', true], ['button', false], ['focus', false], ['surface', false],
  ])
  close(checks[0].ratio, 4.49979546274635)
  close(checks[1].ratio, 4.500079269521034)
  assert.deepEqual(checks.slice(2).map(c => c.ratio), [1, 1, 1])
  assert.throws(() => exportThemeJson(theme), /contrast/)
  assert.deepEqual(importThemeJson(JSON.stringify(theme)), theme)
})

test('focus needs 3:1 even if a slightly lower ratio rounds to 3.00', () => {
  const theme = sample()
  theme.vars['--c-bg'] = '#ffffff'
  theme.vars['--c-focus-ring'] = '#959595'
  const focus = evaluateContrast(theme).find(c => c.id === 'focus')
  assert.equal(focus.ratio.toFixed(2), '3.00')
  assert.equal(focus.pass, false)
  assert.throws(() => exportThemeJson(theme), /contrast/)
  theme.vars['--c-focus-ring'] = '#949494'
  assert.doesNotThrow(() => exportThemeJson(theme))
})

test('swatch edits update dependent colors without mutating the original or accepting CSS', () => {
  const theme = sample()
  const updated = editSwatch(theme, 'primary', '#123456')
  assert.equal(updated.vars['--c-primary-contrast'], '#ffffff')
  assert.equal(updated.vars['--c-primary-soft'], '#12345621')
  assert.equal(updated.vars['--c-focus-ring'], '#123456')
  assert.equal(editSwatch(theme, 'muted', '#222222').vars['--c-text-3'], '#222222')
  assert.equal(editSwatch(theme, 'surface', '#abcdef').vars['--c-surface-2'], '#abcdef')
  assert.throws(() => editSwatch(theme, 'primary', 'red'))
  assert.throws(() => editSwatch(theme, '__proto__', '#ffffff'))
  assert.deepEqual(theme, sample())
})

test('names are safe for native import and labels remain human-readable', () => {
  for (const label of ['Light', 'dark', 'a'.repeat(80), '夕暮れ', 'مرحبا', 'L’été à la mer']) {
    const theme = buildTheme({ base: 'dark', label })
    assert.match(theme.name, /^[a-z0-9-]{1,48}$/)
    assert.equal(nativeThemeName(theme.name), theme.name)
    assert.ok(!['light', 'dark'].includes(theme.name))
    assert.equal(importThemeJson(exportThemeJson(theme)).label, label)
  }
  for (const label of [true, '', '  ', 'a'.repeat(81), '<script>', 'file\u202ejson', 'x\0y']) {
    assert.throws(() => buildTheme({ base: 'dark', label }))
  }
  assert.throws(() => buildTheme({ base: 'system', label: 'Draft' }))
})

test('v2 import fills missing swatches from the explicit base, preserving safe overrides', () => {
  const vars = { '--c-primary': '#112233', '--c-primary-soft': '#11223380', '--c-focus-ring': '#eeeeee' }
  const theme = importThemeJson(JSON.stringify({ ...sample('dark'), name: 'midnight', vars }))
  assert.equal(theme.name, 'midnight')
  assert.equal(theme.vars['--c-bg'], '#141517')
  assert.equal(theme.vars['--c-primary-contrast'], '#ffffff')
  for (const [token, value] of Object.entries(vars)) assert.equal(theme.vars[token], value)
  assert.deepEqual(importThemeJson(exportThemeJson(theme)), theme)
})

test('invalid metadata, unknown properties and arbitrary CSS cannot enter or leave the studio', () => {
  for (const patch of [
    { format: 'guvercin.pack' }, { version: '2' }, { extra: {} }, { base: 'auto' },
    { name: 'light' }, { name: 'dark' }, { name: '-dark' }, { name: 'a'.repeat(49) }, { name: '../escape' },
    { label: '<img>' }, { vars: [] }, { vars: {} }, { vars: null },
    { vars: { '--c-bg': '#ffffff00' } }, { vars: { '--c-primary-soft': 'url(x)' } },
    { vars: { '--font-sans': '#112233' } }, { vars: { '--c-text-1': 'var(--other)' } },
    { vars: { '--c-focus-ring': '#abc123; color:red' } }, { vars: { '--c-bg': ['#ffffff'] } },
    { vars: { ['__proto__']: '#ffffff' } }, { ['__proto__']: {} },
  ]) {
    const invalid = { ...sample(), ...patch }
    assert.throws(() => exportThemeJson(invalid))
    assert.throws(() => importThemeJson(JSON.stringify(invalid)))
  }
  assert.throws(() => importThemeJson('{'))
  const large = JSON.stringify({ ...sample(), label: '界'.repeat(MAX_THEME_BYTES / 2) })
  assert.throws(() => importThemeJson(large), /file/)
})

test('an incompatible background never silently changes the selected base', () => {
  const theme = buildTheme({ base: 'dark', label: 'Night', swatches: defaultSwatches('light') })
  assert.equal(theme.base, 'dark')
  assert.equal(matchesBase(theme), false)
  assert.throws(() => exportThemeJson(theme), /base/)
  assert.throws(() => importThemeJson(JSON.stringify(theme)), /base/)
})
