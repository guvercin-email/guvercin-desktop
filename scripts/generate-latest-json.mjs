#!/usr/bin/env node
/**
 * Builds the `latest.json` manifest tauri-plugin-updater reads.
 *
 * The release workflow collects every installer plus the minisign `.sig` files
 * `tauri build` writes next to the updater bundles when TAURI_SIGNING_PRIVATE_KEY
 * is set. This script pairs each signed bundle with its signature and maps it to
 * the updater's platform keys:
 *
 *   guvercin.app.tar.gz             → darwin-aarch64, darwin-x86_64 (universal build)
 *   guvercin_<v>_x64-setup.exe      → windows-x86_64 (NSIS)
 *   guvercin_<v>_amd64.AppImage     → linux-x86_64
 *
 * Each platform is also published under its `{os}-{arch}-{installer}` key, which
 * the plugin looks up first. Signed .deb/.rpm/.msi packages only get their
 * installer-specific key so they never shadow the self-replacing bundle on the
 * generic key.
 *
 * Every package the release ships must be signed, not just the generic bundles:
 * an installed .deb/.rpm looks up `linux-x86_64-deb`/`-rpm` first and otherwise
 * falls back to `linux-x86_64` — the AppImage, which the deb/rpm installer
 * rejects, so those users would be offered an update that can never install.
 *
 * Outcomes:
 *   - no .sig files at all (e.g. a fork without the signing secret): nothing is
 *     written and the script exits 0, so the workflow can allow unsigned forks;
 *   - a signature without its bundle, a shipped package without a signature, two
 *     bundles for the same key, or a required platform missing: exit 1, because a
 *     half-signed manifest would strand some users on an old version.
 *
 * Usage:
 *   node scripts/generate-latest-json.mjs --dir artifacts --tag v1.2.3 \
 *     --repo owner/name [--out artifacts/latest.json] [--notes "..."] \
 *     [--pub-date 2026-01-01T00:00:00Z] \
 *     [--require darwin-aarch64,darwin-x86_64,windows-x86_64,linux-x86_64]
 */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isMainModule } from './is-main.mjs'
import { STRICT_SEMVER as SEMVER } from './semver.mjs'

export const DEFAULT_REQUIRED_PLATFORMS = ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'linux-x86_64']

export class ManifestError extends Error {}

function bundleArches(stem, fallback = ['x86_64']) {
  const lower = stem.toLowerCase()
  // The bundler puts the architecture after the version. A prerelease can
  // itself contain words like arm64, so only read the final suffix.
  if (/(^|[_.-])(aarch64|arm64)$/.test(lower)) return ['aarch64']
  if (/(^|[_.-])(x86_64|x64|amd64|intel)$/.test(lower)) return ['x86_64']
  if (/(^|[_.-])(i686|x86|i386)$/.test(lower)) return ['i686']
  return fallback
}

/**
 * Classifies an artifact file name. Returns null when the file is not something
 * the updater can install, otherwise `{ os, arches, installer, primary }`, where
 * `primary` marks bundles that must be signed whenever signing is on and that
 * also claim the generic `{os}-{arch}` key.
 */
export function classifyBundle(name) {
  if (name.endsWith('.app.tar.gz')) {
    // Without an arch in the name it is the universal-apple-darwin build.
    return { os: 'darwin', arches: bundleArches(name.slice(0, -'.app.tar.gz'.length), ['aarch64', 'x86_64']), installer: 'app', primary: true }
  }
  if (/-setup\.exe$/i.test(name)) {
    return { os: 'windows', arches: bundleArches(name.slice(0, -'-setup.exe'.length)), installer: 'nsis', primary: true }
  }
  if (name.endsWith('.AppImage')) {
    return { os: 'linux', arches: bundleArches(name.slice(0, -'.AppImage'.length)), installer: 'appimage', primary: true }
  }
  if (/\.msi$/i.test(name)) {
    const stem = name.replace(/(?:_[a-z]{2,3}(?:-[a-z0-9]{2,8})+)?\.msi$/i, '')
    return { os: 'windows', arches: bundleArches(stem), installer: 'msi', primary: false }
  }
  if (name.endsWith('.deb')) {
    return { os: 'linux', arches: bundleArches(name.slice(0, -'.deb'.length)), installer: 'deb', primary: false }
  }
  if (name.endsWith('.rpm')) {
    return { os: 'linux', arches: bundleArches(name.slice(0, -'.rpm'.length)), installer: 'rpm', primary: false }
  }
  return null
}

export function versionFromTag(tag) {
  const version = String(tag ?? '').trim().replace(/^v/, '')
  if (!SEMVER.test(version)) throw new ManifestError(`Not a semantic version tag: "${tag}"`)
  return version
}

export function downloadUrl({ repo, tag, name }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo ?? ''))) throw new ManifestError(`Invalid repository "${repo}" (expected owner/name)`)
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
}

/**
 * Builds the manifest from a directory listing.
 *
 * @param {object} options
 * @param {string[]} options.files      file names in the artifacts directory
 * @param {Record<string,string>} options.signatures  `.sig` file name → contents
 * @returns {object|null} the manifest, or null when nothing is signed
 */
export function buildManifest({ files, signatures, tag, repo, notes, pubDate, required = DEFAULT_REQUIRED_PLATFORMS }) {
  const version = versionFromTag(tag)
  const present = new Set(files)
  const sigNames = files.filter((name) => name.endsWith('.sig'))
  if (sigNames.length === 0) return null

  const problems = []
  const platforms = {}
  const claim = (key, entry, source) => {
    if (platforms[key]) {
      problems.push(`Both ${platforms[key].source} and ${source} map to ${key}`)
      return
    }
    platforms[key] = { ...entry, source }
  }

  for (const sigName of sigNames) {
    const bundle = sigName.slice(0, -'.sig'.length)
    if (!present.has(bundle)) {
      problems.push(`${sigName} has no matching bundle ${bundle}`)
      continue
    }
    const kind = classifyBundle(bundle)
    if (!kind) {
      problems.push(`${sigName} signs ${bundle}, which is not an updater bundle`)
      continue
    }
    const signature = String(signatures[sigName] ?? '').trim()
    if (!signature) {
      problems.push(`${sigName} is empty`)
      continue
    }
    const entry = { signature, url: downloadUrl({ repo, tag, name: bundle }) }
    for (const arch of kind.arches) {
      claim(`${kind.os}-${arch}-${kind.installer}`, entry, bundle)
      if (kind.primary) claim(`${kind.os}-${arch}`, entry, bundle)
    }
  }

  for (const name of files) {
    const kind = classifyBundle(name)
    if (!kind || present.has(`${name}.sig`)) continue
    problems.push(
      kind.primary
        ? `${name} is an updater bundle but ${name}.sig is missing`
        : `${name} is shipped but ${name}.sig is missing, so ${kind.installer} installs would fall back to the ${kind.os}-${kind.arches.join('/')} bundle they cannot install`,
    )
  }

  for (const key of required) {
    if (!platforms[key]) problems.push(`No signed bundle for required platform ${key}`)
  }

  if (problems.length) {
    throw new ManifestError(`Refusing to write a partial latest.json:\n  - ${problems.join('\n  - ')}`)
  }

  const sorted = Object.fromEntries(
    Object.keys(platforms).sort().map((key) => {
      const { signature, url } = platforms[key]
      return [key, { signature, url }]
    }),
  )
  return {
    version,
    notes: notes ?? `See https://github.com/${repo}/releases/tag/${tag}`,
    pub_date: new Date(pubDate ?? Date.now()).toISOString(),
    platforms: sorted,
  }
}

export function parseArgs(argv) {
  const options = {}
  const flags = { '--dir': 'dir', '--tag': 'tag', '--repo': 'repo', '--out': 'out', '--notes': 'notes', '--pub-date': 'pubDate', '--require': 'require' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    const key = flags[flag]
    if (!Object.hasOwn(flags, flag)) throw new ManifestError(`Unknown argument: ${arg}`)
    const value = inline ?? argv[++i]
    if (value === undefined || (inline === undefined && value.startsWith('--'))) {
      throw new ManifestError(`Missing value for ${flag}`)
    }
    options[key] = value
  }
  if (!options.dir) throw new ManifestError('--dir is required')
  if (!options.tag) throw new ManifestError('--tag is required')
  if (!options.repo) throw new ManifestError('--repo is required')
  if (options.pubDate !== undefined && Number.isNaN(Date.parse(options.pubDate))) {
    throw new ManifestError(`Invalid --pub-date: ${options.pubDate}`)
  }
  options.required = options.require === undefined
    ? DEFAULT_REQUIRED_PLATFORMS
    : options.require.split(',').map((s) => s.trim()).filter(Boolean)
  delete options.require
  options.out ??= path.join(options.dir, 'latest.json')
  return options
}

/** Reads the artifacts directory and writes latest.json. Returns the manifest or null. */
export async function generateLatestJson({ dir, out, tag, repo, notes, pubDate, required, log = console.log }) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort()
  const signatures = {}
  for (const name of files) {
    if (name.endsWith('.sig')) signatures[name] = await readFile(path.join(dir, name), 'utf8')
  }
  const manifest = buildManifest({ files, signatures, tag, repo, notes, pubDate, required })
  if (!manifest) {
    log(`No .sig files in ${dir}: updater signing is off, so latest.json is not generated.`)
    return null
  }
  await writeFile(out, `${JSON.stringify(manifest, null, 2)}\n`)
  log(`Wrote ${out} for ${manifest.version}: ${Object.keys(manifest.platforms).join(', ')}`)
  return manifest
}

async function main() {
  try {
    await generateLatestJson(parseArgs(process.argv.slice(2)))
  } catch (error) {
    console.error(error instanceof ManifestError ? error.message : error)
    process.exitCode = 1
  }
}

if (isMainModule(import.meta.url)) {
  await main()
}
