#!/usr/bin/env node
/**
 * Strict translation catalog parity check.
 *
 * - Validates every locale catalog under frontend/src/locales/<lang>/translation.json
 *   is a flat JSON object mapping keys to non-empty strings.
 * - Checks interpolation placeholder names against English in every catalog.
 * - Enforces 0 extra keys across ALL locales compared to the English fallback catalog.
 * - Enforces strict 0-missing / 0-extra parity for primary maintained locales (en, tr).
 * - With --strict-all, also fails if any secondary locale has missing keys.
 */
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const PRIMARY_LOCALES = ['en', 'tr']
const strictAll = process.argv.includes('--strict-all')

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const localesDir = path.join(repoRoot, 'frontend', 'src', 'locales')

const entries = await readdir(localesDir, { withFileTypes: true })
const catalogs = new Map()
const errors = []

function findDuplicateJsonKeys(raw) {
  const seen = new Set()
  const duplicates = new Set()
  for (const match of raw.matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:/gm)) {
    const key = JSON.parse(`"${match[1]}"`)
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  return [...duplicates]
}

for (const entry of entries.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const filePath = path.join(localesDir, entry.name, 'translation.json')
  let raw
  let catalog
  try {
    raw = await readFile(filePath, 'utf8')
    catalog = JSON.parse(raw)
  } catch (err) {
    errors.push(`Failed to parse ${entry.name}/translation.json: ${err.message}`)
    continue
  }

  const duplicateKeys = findDuplicateJsonKeys(raw)
  if (duplicateKeys.length > 0) {
    errors.push(
      `${entry.name}: ${duplicateKeys.length} duplicate key(s): ${duplicateKeys.slice(0, 10).join(', ')}`,
    )
  }

  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    errors.push(`Invalid translation catalog for ${entry.name}: expected a JSON object`)
    continue
  }

  const badEntries = Object.entries(catalog).filter(
    ([, value]) => typeof value !== 'string' || !value.trim(),
  )
  if (badEntries.length > 0) {
    errors.push(
      `${entry.name}: ${badEntries.length} non-string or empty translation value(s): ${badEntries
        .slice(0, 5)
        .map(([k]) => k)
        .join(', ')}`,
    )
  }

  catalogs.set(entry.name, catalog)
}

const english = catalogs.get('en')
if (!english || Object.keys(english).length === 0) {
  console.error('Missing or empty English fallback catalog (en/translation.json)')
  process.exit(1)
}

const englishKeys = Object.keys(english)
const englishKeySet = new Set(englishKeys)

const PLACEHOLDER_REGEX = /\{\{\s*-?\s*([^,{}]+)(?:,[^{}]*)?\}\}/g

function placeholders(value) {
  return [...new Set(Array.from(value.matchAll(PLACEHOLDER_REGEX),
    ([, name]) => name.trim()))].sort().join(', ')
}

function hasMalformedPlaceholders(value) {
  const stripped = value.replace(PLACEHOLDER_REGEX, '')
  return stripped.includes('{{') || stripped.includes('}}')
}

const expectedPlaceholders = new Map(englishKeys
  .filter((key) => typeof english[key] === 'string')
  .map((key) => [key, placeholders(english[key])]))

let fallbackLocales = 0
let totalExtraKeys = 0

for (const [locale, catalog] of catalogs) {
  const keys = Object.keys(catalog)
  const extra = keys.filter((k) => !englishKeySet.has(k))
  const missing = englishKeys.filter((k) => !Object.hasOwn(catalog, k) || typeof catalog[k] !== 'string' || !catalog[k].trim())

  for (const key of keys) {
    const expected = expectedPlaceholders.get(key)
    if (expected === undefined || typeof catalog[key] !== 'string') continue
    if (hasMalformedPlaceholders(catalog[key])) {
      errors.push(`${locale}: malformed placeholder braces in "${key}"`)
    }
    const actual = placeholders(catalog[key])
    if (actual !== expected) {
      errors.push(`${locale}: placeholder mismatch in "${key}" (expected [${expected}], got [${actual}])`)
    }
  }

  if (extra.length > 0) {
    totalExtraKeys += extra.length
    errors.push(`${locale}: ${extra.length} extra key(s) not in en: ${extra.slice(0, 10).join(', ')}`)
  }

  if (PRIMARY_LOCALES.includes(locale)) {
    if (missing.length > 0) {
      errors.push(`${locale}: ${missing.length} missing key(s): ${missing.slice(0, 10).join(', ')}`)
    }
  } else if (missing.length > 0) {
    fallbackLocales += 1
    if (strictAll) {
      errors.push(`${locale}: ${missing.length} missing key(s)`)
    }
  }
}

for (const primary of PRIMARY_LOCALES) {
  if (!catalogs.has(primary)) {
    errors.push(`Required primary locale missing: ${primary}`)
  }
}

if (errors.length > 0) {
  console.error('Translation parity check failed:')
  for (const err of errors) {
    console.error(`  - ${err}`)
  }
  process.exit(1)
}

console.log(
  `Translation parity OK: primary locales (${PRIMARY_LOCALES.join(', ')}) have ${englishKeys.length} keys (0 missing, 0 extra). ` +
    `Checked ${catalogs.size} catalogs (0 placeholder mismatches, ${totalExtraKeys} extra keys, ${fallbackLocales} secondary locales using English fallback).`,
)
