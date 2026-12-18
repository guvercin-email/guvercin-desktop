#!/usr/bin/env node
/**
 * Theme token parity and CSS custom property guard.
 *
 * - Validates builtin theme catalogs (light.json, dark.json) have identical token
 *   keys and non-empty string values.
 * - Scans every CSS file under frontend/src/ and verifies every var(--...)
 *   reference resolves to either a builtin theme token, a CSS custom property
 *   definition, or an inline fallback value.
 */
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const themesDir = path.join(repoRoot, 'frontend', 'public', 'themes', 'builtin')
const srcDir = path.join(repoRoot, 'frontend', 'src')

async function collectCssFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectCssFiles(fullPath)))
    } else if (entry.isFile() && entry.name.endsWith('.css')) {
      files.push(fullPath)
    }
  }
  return files.sort()
}

function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
}

function lineNumberAt(source, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1
  }
  return line
}

const errors = []

// 1. Load and validate builtin themes
const themeEntries = (await readdir(themesDir, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
  .sort((a, b) => a.name.localeCompare(b.name))

const themes = new Map()
for (const entry of themeEntries) {
  const filePath = path.join(themesDir, entry.name)
  let parsed
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'))
  } catch (err) {
    errors.push(`Failed to parse builtin theme ${entry.name}: ${err.message}`)
    continue
  }

  if (!parsed || typeof parsed !== 'object' || !parsed.vars || typeof parsed.vars !== 'object' || Array.isArray(parsed.vars)) {
    errors.push(`Invalid builtin theme ${entry.name}: expected a "vars" object`)
    continue
  }

  const invalidVars = Object.entries(parsed.vars).filter(
    ([key, value]) => !key.startsWith('--') || typeof value !== 'string' || !value.trim(),
  )
  if (invalidVars.length > 0) {
    errors.push(
      `${entry.name}: ${invalidVars.length} invalid token(s): ${invalidVars
        .slice(0, 5)
        .map(([k]) => k)
        .join(', ')}`,
    )
  }

  themes.set(entry.name, new Set(Object.keys(parsed.vars)))
}

const lightTokens = themes.get('light.json')
const darkTokens = themes.get('dark.json')
if (!lightTokens || !darkTokens) {
  errors.push('Missing required builtin theme files (light.json and dark.json)')
} else {
  for (const [themeName, tokens] of themes) {
    if (themeName === 'light.json') continue
    const missingInTheme = [...lightTokens].filter((k) => !tokens.has(k))
    const extraInTheme = [...tokens].filter((k) => !lightTokens.has(k))
    if (missingInTheme.length > 0) {
      errors.push(`${themeName} is missing ${missingInTheme.length} token(s) from light.json: ${missingInTheme.join(', ')}`)
    }
    if (extraInTheme.length > 0) {
      errors.push(`${themeName} has ${extraInTheme.length} extra token(s) not in light.json: ${extraInTheme.join(', ')}`)
    }
  }
}

const builtinThemeTokens = new Set()
if (lightTokens && darkTokens) {
  for (const key of lightTokens) {
    if ([...themes.values()].every((tokens) => tokens.has(key))) {
      builtinThemeTokens.add(key)
    }
  }
}

// 2. Scan all CSS files under frontend/src/
const cssFiles = await collectCssFiles(srcDir)
const definedInCss = new Set()
const cssContents = []

for (const filePath of cssFiles) {
  const raw = await readFile(filePath, 'utf8')
  const clean = stripCssComments(raw)
  cssContents.push({ filePath, clean })

  for (const match of clean.matchAll(/(?:^|[\s{;])(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedInCss.add(match[1])
  }
}

let totalVarRefs = 0
let fallbackOnlyRefs = 0
const uniqueUsedTokens = new Set()

for (const { filePath, clean } of cssContents) {
  const relPath = path.relative(repoRoot, filePath)
  for (const match of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(,)?\s*(?=([^)\s])?)/g)) {
    const token = match[1]
    const hasFallback = Boolean(match[2] && match[3])
    totalVarRefs += 1
    uniqueUsedTokens.add(token)

    const isDefined = builtinThemeTokens.has(token) || definedInCss.has(token)
    if (!isDefined) {
      if (hasFallback) {
        fallbackOnlyRefs += 1
      } else {
        const line = lineNumberAt(clean, match.index ?? 0)
        errors.push(`${relPath}:${line} uses undefined CSS variable "${token}" with no fallback`)
      }
    }
  }
}

if (errors.length > 0) {
  console.error('Theme token check failed:')
  for (const err of errors) {
    console.error(`  - ${err}`)
  }
  process.exit(1)
}

console.log(
  `Theme tokens OK: ${builtinThemeTokens.size} builtin light/dark tokens in parity, ` +
    `${definedInCss.size} CSS-defined tokens, ${totalVarRefs} var() references (${uniqueUsedTokens.size} unique) ` +
    `across ${cssFiles.length} CSS files (${fallbackOnlyRefs} fallback-only).`,
)
