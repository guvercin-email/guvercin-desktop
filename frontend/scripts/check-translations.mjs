import { readdir, readFile } from 'node:fs/promises'

const locales = new URL('../src/locales/', import.meta.url)
const entries = await readdir(locales, { withFileTypes: true })
const catalogs = new Map()

for (const entry of entries.filter((file) => file.isDirectory())) {
  const file = new URL(`${entry.name}/translation.json`, locales)
  const catalog = JSON.parse(await readFile(file, 'utf8'))
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)
    || Object.values(catalog).some((value) => typeof value !== 'string')) {
    throw new Error(`Invalid translation catalog for ${entry.name}`)
  }
  catalogs.set(entry.name, catalog)
}

const english = catalogs.get('en')
if (!english || !Object.keys(english).length || Object.values(english).some((value) => !value.trim())) {
  throw new Error('The English fallback catalog must have a value for every key')
}

let incomplete = 0
for (const [locale, catalog] of catalogs) {
  const missing = Object.keys(english).filter((key) => !Object.hasOwn(catalog, key) || !catalog[key].trim())
  if (!missing.length) continue
  incomplete += 1
  console.warn(`${locale} falls back to English for ${missing.length} keys`)
  if (process.argv.includes('--strict')) console.warn(missing.join('\n'))
}

console.log(`Checked ${catalogs.size} catalogs. ${incomplete} use English fallback.`)
if (incomplete && process.argv.includes('--strict')) process.exitCode = 1
