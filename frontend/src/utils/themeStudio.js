// Studio v2 files are color overrides. Fonts, shadows and other CSS stay on
// the installed builtin selected by base.
export const MAX_THEME_BYTES = 256 * 1024
export const SWATCH_TOKENS = Object.freeze({
  background: '--c-bg',
  surface: '--c-surface-1',
  primary: '--c-primary',
  text: '--c-text-1',
  muted: '--c-text-2',
  border: '--c-border-1',
})

const DEFAULTS = {
  light: {
    background: '#f4f4f2', surface: '#f8f8f6', primary: '#f2c200',
    text: '#161718', muted: '#4b4e52', border: '#d5d5d3',
  },
  dark: {
    background: '#141517', surface: '#191a1d', primary: '#f5c518',
    text: '#f2f3f5', muted: '#b4b8c0', border: '#393a3d',
  },
}

export function defaultSwatches(base) {
  if (base !== 'light' && base !== 'dark') throw new TypeError('Invalid theme base')
  return { ...DEFAULTS[base] }
}

export function isHexColor(value, allowAlpha = false) {
  return typeof value === 'string' && (/^#[0-9a-f]{6}$/i.test(value)
    || (allowAlpha && /^#[0-9a-f]{8}$/i.test(value)))
}

// Keep fractional sRGB channels through composition. Rounding to 8-bit here
// or blending linear luminances can change a borderline AA result.
function composite(hex, under) {
  if (!isHexColor(hex, true)) throw new TypeError('Invalid hex color')
  const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  if (hex.length === 7) return rgb
  const alpha = parseInt(hex.slice(7), 16) / 255
  if (alpha === 1) return rgb
  if (!under) throw new TypeError('An opaque backdrop is required')
  return rgb.map((value, i) => alpha * value + (1 - alpha) * under[i])
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function relativeLuminance(color, backdrop) {
  return luminance(composite(color, backdrop === undefined ? null : composite(backdrop)))
}

/** Foreground over background, with an opaque backdrop for translucent backgrounds. */
export function contrastRatio(foreground, background, backdrop) {
  const bg = composite(background, backdrop === undefined ? null : composite(backdrop))
  const a = luminance(composite(foreground, bg))
  const b = luminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const CHECKS = [
  ['text', '--c-text-1', '--c-bg', 4.5],
  ['muted', '--c-text-2', '--c-bg', 4.5],
  ['button', '--c-primary-contrast', '--c-primary', 4.5],
  ['focus', '--c-focus-ring', '--c-bg', 3],
  ['surface', '--c-text-1', '--c-surface-1', 4.5],
]

export function evaluateContrast({ vars }) {
  return CHECKS.map(([id, foreground, background, threshold]) => {
    const ratio = contrastRatio(vars[foreground], vars[background], vars['--c-bg'])
    return { id, foreground, background, threshold, ratio, pass: ratio >= threshold }
  })
}

// Match themeManager.baseThemeNameFor for opaque hex, even when the legacy
// importer discards the v2 metadata. Never silently change the user's base.
export function matchesBase({ base, vars }) {
  return base === (relativeLuminance(vars['--c-bg']) > 0.179 ? 'light' : 'dark')
}

export function isThemeLabel(value) {
  return typeof value === 'string' && /[^\s\p{M}]/u.test(value) && [...value.trim()].length <= 80
    && !/[<>\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
}

export function themeName(label) {
  const slug = label.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '')
  if (slug === 'light' || slug === 'dark') return `custom-${slug}`
  // Keep non-Latin names distinct without putting user text in a path.
  return slug || `theme-${Array.from(label, c => c.codePointAt(0).toString(16)).join('-')}`
    .slice(0, 48).replace(/-$/, '')
}

function readableInk(color) {
  return contrastRatio('#000000', color) >= contrastRatio('#ffffff', color) ? '#000000' : '#ffffff'
}

export function buildTheme({ base, label, swatches = defaultSwatches(base) }) {
  if (base !== 'light' && base !== 'dark') throw new TypeError('Invalid theme base')
  if (!isThemeLabel(label)) throw new TypeError('Invalid theme label')
  const vars = {}
  for (const [key, token] of Object.entries(SWATCH_TOKENS)) {
    if (!isHexColor(swatches?.[key])) throw new TypeError(`Invalid swatch: ${key}`)
    vars[token] = swatches[key]
  }

  const { background, surface, primary, muted } = swatches
  const dark = base === 'dark'
  const focus = dark ? '#f5c518' : '#a87600'
  label = label.trim()
  return {
    format: 'guvercin.theme', version: 2, base, name: themeName(label), label,
    vars: {
      ...vars,
      '--c-surface-2': surface,
      '--c-text-3': muted,
      '--c-primary-contrast': readableInk(primary),
      '--c-primary-soft': `${primary}21`,
      '--c-focus-ring': contrastRatio(primary, background) >= 3 ? primary
        : contrastRatio(focus, background) >= 3 ? focus : readableInk(background),
      '--c-danger-text': dark ? '#fecaca' : '#991b1b',
      '--c-success-text': dark ? '#bbf7d0' : '#166534',
    },
  }
}

// Editing one swatch should leave unrelated overrides from a v2 file intact.
export function editSwatch(theme, key, value) {
  if (!Object.hasOwn(SWATCH_TOKENS, key) || !isHexColor(value)) throw new TypeError('Invalid swatch')
  const swatches = Object.fromEntries(Object.entries(SWATCH_TOKENS)
    .map(([field, token]) => [field, theme.vars[token]]))
  swatches[key] = value
  const derived = buildTheme({ base: theme.base, label: theme.label, swatches }).vars
  const vars = { ...theme.vars, [SWATCH_TOKENS[key]]: value }
  if (key === 'primary') {
    vars['--c-primary-contrast'] = derived['--c-primary-contrast']
    vars['--c-primary-soft'] = derived['--c-primary-soft']
  }
  if (key === 'background' || key === 'primary') vars['--c-focus-ring'] = derived['--c-focus-ring']
  if (key === 'surface') vars['--c-surface-2'] = value
  if (key === 'muted') vars['--c-text-3'] = value
  return { ...theme, vars }
}

const THEME_KEYS = ['format', 'version', 'base', 'name', 'label', 'vars']

function validateTheme(theme) {
  if (!theme || theme.format !== 'guvercin.theme' || theme.version !== 2
    || Object.keys(theme).some(key => !THEME_KEYS.includes(key))
    || typeof theme.name !== 'string' || !/^[a-z0-9-]{1,48}$/.test(theme.name)
    || /^-|-$|--/.test(theme.name)
    || theme.name === 'light' || theme.name === 'dark'
    || !isThemeLabel(theme.label) || !theme.vars || typeof theme.vars !== 'object'
    || Array.isArray(theme.vars) || !Object.keys(theme.vars).length) {
    throw new TypeError('Invalid theme')
  }

  // Resolve a partial v2 palette before preview. Only copy explicitly allowed
  // hex values, never arbitrary custom properties from the legacy loader.
  const { base, label, name, vars } = theme
  const swatches = defaultSwatches(base)
  for (const [key, token] of Object.entries(SWATCH_TOKENS)) {
    if (Object.hasOwn(vars, token)) swatches[key] = vars[token]
  }
  const result = buildTheme({ base, label, swatches })
  result.name = name
  for (const [token, value] of Object.entries(vars)) {
    if (!Object.hasOwn(result.vars, token) || !isHexColor(value, token === '--c-primary-soft')) {
      throw new TypeError('Invalid theme variable')
    }
    result.vars[token] = value
  }
  if (!matchesBase(result)) throw new TypeError('Background does not match theme base')
  return result
}

/** Read into the editor only. A low-contrast file can be repaired before use. */
export function importThemeJson(json) {
  if (typeof json !== 'string' || json.length > MAX_THEME_BYTES
    || new TextEncoder().encode(json).length > MAX_THEME_BYTES) {
    throw new TypeError('Invalid theme file')
  }
  return validateTheme(JSON.parse(json))
}

export function exportThemeJson(theme) {
  const clean = validateTheme(theme)
  if (evaluateContrast(clean).some(check => !check.pass)) throw new TypeError('Insufficient contrast')
  return JSON.stringify(clean, null, 2)
}
