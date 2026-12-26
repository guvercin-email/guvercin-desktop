import { invoke } from '@tauri-apps/api/core'
import { isDesktopRuntime } from '../utils/runtime.js'

const THEME_MODE_KEY = 'theme_mode'
const THEME_NAME_KEY = 'theme_name'

const CUSTOM_THEME_INDEX_KEY = 'custom_themes_index'
const CUSTOM_THEME_PREFIX = 'custom_theme_'

export const BUILTIN_THEMES = ['light', 'dark']

export function getStoredThemePreference() {
  const mode = localStorage.getItem(THEME_MODE_KEY) || 'manual'
  // The browser demo opens in dark; the desktop app defaults to light. Picking a
  // theme in Settings writes the key, so it overrides either default.
  const name = localStorage.getItem(THEME_NAME_KEY)
    || (import.meta.env?.MODE === 'demo' ? 'dark' : 'light')
  return { mode, name }
}

export function setStoredThemePreference(mode, name) {
  localStorage.setItem(THEME_MODE_KEY, mode)
  localStorage.setItem(THEME_NAME_KEY, name)
}

export function getSystemPreferredThemeName() {
  try {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function resolveEffectiveThemeName(pref) {
  if (!pref || pref.mode !== 'manual') return getSystemPreferredThemeName()
  return pref.name || 'light'
}

async function isTauri() {
  return isDesktopRuntime()
}

async function invokeTauri(command, args) {
  return invoke(command, args)
}

function readCustomThemeJson(name) {
  const raw = localStorage.getItem(`${CUSTOM_THEME_PREFIX}${name}`)
  return raw || null
}

function getCustomThemeIndex() {
  try {
    const raw = localStorage.getItem(CUSTOM_THEME_INDEX_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter(Boolean) : []
  } catch {
    return []
  }
}

function setCustomThemeIndex(names) {
  localStorage.setItem(CUSTOM_THEME_INDEX_KEY, JSON.stringify(names))
}

export function upsertCustomTheme(theme) {
  const validation = validateTheme(theme)
  if (!validation.ok) return validation

  const name = validation.theme.name
  localStorage.setItem(`${CUSTOM_THEME_PREFIX}${name}`, JSON.stringify(validation.theme))

  const index = new Set(getCustomThemeIndex())
  index.add(name)
  setCustomThemeIndex(Array.from(index).sort())

  return { ok: true, theme: validation.theme }
}

/** Mirrors `sanitize_theme_name` in src-tauri/src/lib.rs: the name a theme file is stored under. */
export function nativeThemeName(input) {
  return String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Until W1-09 the desktop app misdetected itself as a browser, so themes imported
 * there were saved to WebView localStorage instead of the app's theme directory.
 * Copy each one that the native store lacks into it, once. The localStorage copy
 * stays for one release so a downgrade can still find it.
 */
async function migrateWebViewThemes(nativeNames, names) {
  for (const legacyName of getCustomThemeIndex()) {
    const name = nativeThemeName(legacyName)
    if (!name || nativeNames.has(name)) continue
    const validated = validateTheme(readCustomThemeJson(legacyName))
    if (!validated.ok) continue
    try {
      await invokeTauri('write_user_theme', { name, json: JSON.stringify(validated.theme) })
    } catch (error) {
      console.warn('[themeManager] Could not move a theme into the app theme folder:', error)
      continue
    }
    nativeNames.add(name)
    names.add(name)
    // The native store renames `My Theme` to `my-theme`; keep a selection pointing at it.
    if (name !== legacyName) {
      for (const key of [THEME_NAME_KEY, 'temp_theme_name']) {
        if (localStorage.getItem(key) === legacyName) localStorage.setItem(key, name)
      }
    }
  }
}

export async function getAvailableThemes() {
  const names = new Set(BUILTIN_THEMES)
  if (await isTauri()) {
    let user
    try {
      user = await invokeTauri('list_user_themes', {})
    } catch (error) {
      console.warn('[themeManager] Could not list user themes:', error)
    }
    if (Array.isArray(user)) {
      const nativeNames = new Set(user.filter(Boolean).map(String))
      nativeNames.forEach((n) => names.add(n))
      await migrateWebViewThemes(nativeNames, names)
    } else {
      // The native store is unreachable; the WebView copies still load (see loadThemeJson).
      getCustomThemeIndex().forEach((n) => names.add(n))
    }
  } else {
    getCustomThemeIndex().forEach((n) => names.add(n))
  }
  return Array.from(names)
}

export function validateTheme(input) {
  let theme = input
  if (typeof input === 'string') {
    try {
      theme = JSON.parse(input)
    } catch {
      return { ok: false, error: 'invalid_json' }
    }
  }

  if (!theme || typeof theme !== 'object') return { ok: false, error: 'invalid_object' }

  const name = typeof theme.name === 'string' ? theme.name.trim() : ''
  const label = typeof theme.label === 'string' ? theme.label.trim() : ''
  const vars = theme.vars
  if (!name) return { ok: false, error: 'missing_name' }
  if (!vars || typeof vars !== 'object') return { ok: false, error: 'missing_vars' }

  const normalizedVars = {}
  for (const [key, value] of Object.entries(vars)) {
    if (typeof key !== 'string' || !key.startsWith('--')) continue
    if (typeof value !== 'string') continue
    normalizedVars[key] = value
  }

  if (Object.keys(normalizedVars).length === 0) return { ok: false, error: 'empty_vars' }

  return {
    ok: true,
    theme: {
      name,
      label: label || name,
      vars: normalizedVars,
    },
  }
}

export async function loadThemeJson(themeName) {
  if (!themeName) throw new Error('Theme name missing')

  const name = String(themeName)

  if (BUILTIN_THEMES.includes(name)) {
    const res = await fetch(`/themes/builtin/${encodeURIComponent(name)}.json`, { cache: 'no-store' })
    if (!res.ok) throw new Error(`Failed to load builtin theme: ${name}`)
    const json = await res.json()
    const v = validateTheme(json)
    if (!v.ok) throw new Error('Invalid builtin theme JSON')
    return v.theme
  }

  if (await isTauri()) {
    let raw
    try {
      raw = await invokeTauri('read_user_theme', { name })
    } catch (error) {
      // A theme selected before its migration ran still lives in WebView storage.
      const legacy = validateTheme(readCustomThemeJson(name))
      if (legacy.ok) return legacy.theme
      throw error
    }
    const v = validateTheme(raw)
    if (!v.ok) throw new Error('Invalid user theme JSON')
    return v.theme
  }

  const raw = readCustomThemeJson(name)
  const v = validateTheme(raw)
  if (!v.ok) throw new Error('Theme not found')
  return v.theme
}

export function applyThemeVars(vars) {
  if (!vars || typeof vars !== 'object') return
  const root = document.documentElement
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value)
  }
}

function parseCssColor(value) {
  const text = String(value ?? '').trim().toLowerCase()
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text)
  if (hex) {
    const digits = hex[1].length <= 4 ? [...hex[1].slice(0, 3)].map((d) => d + d) : hex[1].slice(0, 6).match(/../g)
    return digits.map((d) => parseInt(d, 16))
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/.exec(text)
  return rgb ? rgb.slice(1, 4).map(Number) : null
}

function relativeLuminance([r, g, b]) {
  const channel = (c) => {
    const v = Math.min(255, Math.max(0, c)) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

const BACKGROUND_TOKENS = ['--c-bg', '--c-surface-1', '--c-surface-2', '--bg-primary']

/**
 * The builtin a custom theme is layered on, so tokens it does not set (an older
 * theme lacks many, such as `--c-focus-ring`) come from the builtin of the same
 * brightness. Going by the OS preference instead gave a light theme on a dark
 * desktop the dark focus ring: #f5c518 on #f4f4f2, 1.60:1.
 */
export function baseThemeNameFor(theme, fallback = 'light') {
  for (const token of BACKGROUND_TOKENS) {
    const color = parseCssColor(theme?.vars?.[token])
    // 0.179 is where black and white text have equal contrast on the colour.
    if (color) return relativeLuminance(color) > 0.179 ? 'light' : 'dark'
  }
  return fallback
}

/**
 * Focus tokens for a custom theme that does not define them. Before v6 the focus
 * ring followed the theme's `--c-accent-2`; keep that rather than painting the
 * builtin's ring colour, chosen for the builtin's background, over the theme.
 */
function customFocusVars(themeVars) {
  const vars = {}
  if (!themeVars['--c-focus-ring'] && themeVars['--c-accent-2']) {
    vars['--c-focus-ring'] = 'var(--c-accent-2)'
  }
  if (themeVars['--c-focus-ring'] || vars['--c-focus-ring']) {
    if (!themeVars['--focus-ring-primary']) vars['--focus-ring-primary'] = '0 0 0 2px var(--c-focus-ring)'
    if (!themeVars['--focus-ring-primary-strong']) vars['--focus-ring-primary-strong'] = '0 0 0 2px var(--c-focus-ring)'
  }
  return vars
}

let applyRevision = 0
let appliedVariables = new Set()

export async function applyThemePreference(pref) {
  const revision = ++applyRevision
  const effectiveName = resolveEffectiveThemeName(pref)
  const theme = await loadThemeJson(effectiveName)
  const builtin = BUILTIN_THEMES.includes(effectiveName)
  const baseName = builtin ? effectiveName : baseThemeNameFor(theme, getSystemPreferredThemeName())
  const base = builtin ? null : await loadThemeJson(baseName).catch(() => null)
  if (revision === applyRevision) {
    const vars = base ? { ...base.vars, ...customFocusVars(theme.vars), ...theme.vars } : { ...theme.vars }
    const root = document.documentElement
    for (const previous of appliedVariables) {
      if (!Object.hasOwn(vars, previous)) root.style.removeProperty(previous)
    }
    applyThemeVars(vars)
    appliedVariables = new Set(Object.keys(vars))
    root.dataset.theme = theme.name
    // Brightness of the active theme ('light' | 'dark'). An imported theme keeps
    // its own name in data-theme, so CSS that has to know "is this dark" (icon
    // inversion, logo variant, color-scheme) matches data-theme-base instead.
    root.dataset.themeBase = baseName
  }
  return { effectiveName: theme.name, theme }
}

export function listenToSystemThemeChanges(onChange) {
  if (!window.matchMedia) return () => {}
  const mql = window.matchMedia('(prefers-color-scheme: dark)')
  const handler = () => onChange?.()
  try {
    mql.addEventListener('change', handler)
    return () => mql.removeEventListener('change', handler)
  } catch {
    mql.addListener(handler)
    return () => mql.removeListener(handler)
  }
}
