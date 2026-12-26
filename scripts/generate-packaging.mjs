#!/usr/bin/env node
/**
 * Deterministically syncs version and SHA-256 checksums across Guvercin's
 * package manager manifests from a release SHA256SUMS.txt file.
 *
 * Usage:
 *   node scripts/generate-packaging.mjs --version 0.7.0 --checksums path/to/SHA256SUMS.txt
 *   node scripts/generate-packaging.mjs 0.7.0 path/to/SHA256SUMS.txt
 */
import { access, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import { STRICT_SEMVER as SEMVER_RE } from './semver.mjs'

const RELEASE_BASE_URL = 'https://github.com/guvercin-email/guvercin-desktop/releases'
const SHA256_LINE_RE = /^([a-fA-F0-9]{64})\s+\*?(.+)$/

export function normalizeVersion(rawVersion) {
  if (typeof rawVersion !== 'string' || rawVersion.trim() === '') {
    throw new Error('Version must be a non-empty string.')
  }
  const cleaned = rawVersion.trim().replace(/^v/i, '')
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid semantic version: "${rawVersion}"`)
  }
  return cleaned
}

export function parseChecksums(content) {
  const map = new Map()
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = SHA256_LINE_RE.exec(trimmed)
    if (!match) {
      throw new Error(`Invalid SHA256SUMS line ${i + 1}: "${trimmed}"`)
    }
    const hash = match[1].toLowerCase()
    const rawFile = match[2].trim()
    const filename = path.posix.basename(rawFile.replace(/\\/g, '/'))
    if (map.has(filename) && map.get(filename) !== hash) {
      throw new Error(`Conflicting checksums for "${filename}" on line ${i + 1}.`)
    }
    map.set(filename, hash)
  }
  return map
}

export function updateHomebrewCask(content, { version, dmgSha256 }) {
  let updated = content.replace(/^(\s*version\s+")[^"]+(")/m, `$1${version}$2`)
  updated = updated.replace(/^(\s*sha256\s+")[a-fA-F0-9]{64}(")/m, `$1${dmgSha256.toLowerCase()}$2`)
  return updated
}

export function updateWingetVersion(content, { version }) {
  return content.replace(/^(PackageVersion:\s*).+$/m, `$1${version}`)
}

export function updateWingetInstaller(content, { version, exeSha256 }) {
  const installerUrl = `${RELEASE_BASE_URL}/download/v${version}/guvercin_${version}_x64-setup.exe`
  let updated = content.replace(/^(PackageVersion:\s*).+$/m, `$1${version}`)
  updated = updated.replace(/^(\s*InstallerUrl:\s*).+$/m, `$1${installerUrl}`)
  updated = updated.replace(/^(\s*InstallerSha256:\s*)[a-fA-F0-9]{64}$/m, `$1${exeSha256.toUpperCase()}`)
  return updated
}

export function updateWingetLocale(content, { version }) {
  const releaseNotesUrl = `${RELEASE_BASE_URL}/tag/v${version}`
  let updated = content.replace(/^(PackageVersion:\s*).+$/m, `$1${version}`)
  updated = updated.replace(/^(ReleaseNotesUrl:\s*).+$/m, `$1${releaseNotesUrl}`)
  return updated
}

export function updateAurPkgbuild(content, { version, debSha256 }) {
  let updated = content.replace(/^(pkgver=).+$/m, `$1${version}`)
  updated = updated.replace(/^(pkgrel=).+$/m, '$11')
  updated = updated.replace(/^(sha256sums=\(')[a-fA-F0-9]{64}('\))$/m, `$1${debSha256.toLowerCase()}$2`)
  return updated
}

export function updateFlatpakManifest(content, { version, debSha256 }) {
  const debUrl = `${RELEASE_BASE_URL}/download/v${version}/guvercin_${version}_amd64.deb`
  let updated = content.replace(/^(\s*url:\s*).+guvercin_[^\s]+_amd64\.deb$/m, `$1${debUrl}`)
  updated = updated.replace(/^(\s*sha256:\s*)[a-fA-F0-9]{64}$/m, `$1${debSha256.toLowerCase()}`)
  return updated
}

function requireChecksum(checksums, filename) {
  const hash = checksums.get(filename)
  if (!hash) {
    throw new Error(`Missing required checksum for "${filename}" in SHA256SUMS file.`)
  }
  return hash
}

async function fileExists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

export async function syncPackagingManifests({ version: rawVersion, checksumsPath, packagingDir, dryRun = false }) {
  const version = normalizeVersion(rawVersion)
  const checksumContent = await readFile(checksumsPath, 'utf8')
  const checksums = parseChecksums(checksumContent)

  const dmgSha256 = requireChecksum(checksums, `guvercin_${version}_universal.dmg`)
  const exeSha256 = requireChecksum(checksums, `guvercin_${version}_x64-setup.exe`)
  const debSha256 = requireChecksum(checksums, `guvercin_${version}_amd64.deb`)

  const targets = [
    {
      file: path.join(packagingDir, 'homebrew', 'guvercin.rb'),
      transform: (c) => updateHomebrewCask(c, { version, dmgSha256 }),
      required: true,
    },
    {
      file: path.join(packagingDir, 'winget', 'Guvercin.Guvercin.yaml'),
      transform: (c) => updateWingetVersion(c, { version }),
      required: true,
    },
    {
      file: path.join(packagingDir, 'winget', 'Guvercin.Guvercin.installer.yaml'),
      transform: (c) => updateWingetInstaller(c, { version, exeSha256 }),
      required: true,
    },
    {
      file: path.join(packagingDir, 'winget', 'Guvercin.Guvercin.locale.en-US.yaml'),
      transform: (c) => updateWingetLocale(c, { version }),
      required: true,
    },
    {
      file: path.join(packagingDir, 'aur', 'PKGBUILD'),
      transform: (c) => updateAurPkgbuild(c, { version, debSha256 }),
      required: true,
    },
    {
      file: path.join(packagingDir, 'flatpak', 'email.guvercin.Guvercin.yml'),
      transform: (c) => updateFlatpakManifest(c, { version, debSha256 }),
      required: false,
    },
  ]

  const updates = []
  for (const target of targets) {
    if (!target.required && !(await fileExists(target.file))) continue
    const original = await readFile(target.file, 'utf8')
    const next = target.transform(original)
    updates.push({ file: target.file, changed: next !== original, content: next })
  }
  if (!dryRun) {
    for (const { file, changed, content } of updates) {
      if (changed) await writeFile(file, content, 'utf8')
    }
  }

  return {
    version,
    checksums: {
      dmg: dmgSha256,
      exe: exeSha256,
      deb: debSha256,
    },
    updatedFiles: updates.map(({ file, changed }) => ({ file, changed })),
  }
}

export function parseCliArgs(argv) {
  const positional = []
  let version = null
  let checksumsPath = null
  let packagingDir = null
  let dryRun = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--version' || arg === '-v') {
      version = argv[++i] ?? null
    } else if (arg.startsWith('--version=')) {
      version = arg.slice('--version='.length)
    } else if (arg === '--checksums' || arg === '-c') {
      checksumsPath = argv[++i] ?? null
    } else if (arg.startsWith('--checksums=')) {
      checksumsPath = arg.slice('--checksums='.length)
    } else if (arg === '--packaging-dir') {
      packagingDir = argv[++i] ?? null
    } else if (arg.startsWith('--packaging-dir=')) {
      packagingDir = arg.slice('--packaging-dir='.length)
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--help' || arg === '-h') {
      return { help: true }
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  if (!version && positional.length >= 1) version = positional[0]
  if (!checksumsPath && positional.length >= 2) checksumsPath = positional[1]

  return { version, checksumsPath, packagingDir, dryRun, help: false }
}

if (isMainModule(import.meta.url)) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2))
    if (parsed.help) {
      console.log(
        'Usage: node scripts/generate-packaging.mjs --version <semver> --checksums <SHA256SUMS.txt> [--packaging-dir <dir>] [--dry-run]',
      )
      process.exit(0)
    }
    if (!parsed.version || !parsed.checksumsPath) {
      console.error(
        'Error: Both version and checksums path are required.\nUsage: node scripts/generate-packaging.mjs --version <semver> --checksums <SHA256SUMS.txt>',
      )
      process.exit(1)
    }

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const packagingDir = parsed.packagingDir
      ? path.resolve(parsed.packagingDir)
      : path.join(repoRoot, 'packaging')

    const result = await syncPackagingManifests({
      version: parsed.version,
      checksumsPath: path.resolve(parsed.checksumsPath),
      packagingDir,
      dryRun: parsed.dryRun,
    })

    const mode = parsed.dryRun ? '[dry-run] ' : ''
    console.log(`${mode}Synced packaging manifests for v${result.version}:`)
    for (const item of result.updatedFiles) {
      console.log(`  - ${path.relative(repoRoot, item.file)} (${item.changed ? 'updated' : 'unchanged'})`)
    }
  } catch (err) {
    console.error(`Error: ${err.message}`)
    process.exit(1)
  }
}
