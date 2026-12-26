import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  normalizeVersion,
  parseChecksums,
  parseCliArgs,
  syncPackagingManifests,
} from './generate-packaging.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGING_SRC = path.join(REPO_ROOT, 'packaging')

const DMG_HASH = 'a'.repeat(64)
const EXE_HASH = 'b'.repeat(64)
const DEB_HASH = 'c'.repeat(64)

test('normalizeVersion accepts semver with or without leading v and rejects invalid values', () => {
  assert.equal(normalizeVersion('0.7.0'), '0.7.0')
  assert.equal(normalizeVersion('v1.2.3'), '1.2.3')
  assert.equal(normalizeVersion('V0.7.0-rc.1'), '0.7.0-rc.1')
  assert.throws(() => normalizeVersion(''), /non-empty/)
  assert.throws(() => normalizeVersion('not-a-version'), /Invalid semantic version/)
})

test('normalizeVersion enforces strict SemVer identifiers', () => {
  for (const tag of ['v00.9.0', 'v0.09.0', 'v1.0.0-01', 'v1.0.0-a..b', 'v1.0.0-', 'v1.0.0+', 'v1.2.3.4']) {
    assert.throws(() => normalizeVersion(tag), /Invalid semantic version/, tag)
  }
  for (const tag of ['v1.0.0-0.3.7', 'v1.0.0-x.7.z.92', 'v1.0.0+20130313144700', 'v1.0.0-beta+exp.sha.5114f85']) {
    assert.equal(normalizeVersion(tag), tag.slice(1))
  }
})

test('parseChecksums parses standard sha256sum formats, comments, and paths', () => {
  const input = [
    '# Release checksums',
    '',
    `${DMG_HASH.toUpperCase()}  ./dist/guvercin_0.7.0_universal.dmg`,
    `${EXE_HASH} *guvercin_0.7.0_x64-setup.exe`,
    `${DEB_HASH}  guvercin_0.7.0_amd64.deb`,
  ].join('\n')

  const map = parseChecksums(input)
  assert.equal(map.get('guvercin_0.7.0_universal.dmg'), DMG_HASH)
  assert.equal(map.get('guvercin_0.7.0_x64-setup.exe'), EXE_HASH)
  assert.equal(map.get('guvercin_0.7.0_amd64.deb'), DEB_HASH)
})

test('parseChecksums throws on malformed lines', () => {
  assert.throws(() => parseChecksums('short-hash  file.dmg'), /Invalid SHA256SUMS line 1/)
})

test('parseChecksums rejects conflicting checksums for the same release filename', () => {
  const sameFile = `${DMG_HASH}  guvercin.dmg\n${DMG_HASH.toUpperCase()}  dist/guvercin.dmg`
  assert.equal(parseChecksums(sameFile).get('guvercin.dmg'), DMG_HASH)
  assert.throws(
    () => parseChecksums(`${sameFile}\n${EXE_HASH}  other/guvercin.dmg`),
    /Conflicting checksums for "guvercin\.dmg" on line 3/,
  )
})

test('parseCliArgs supports flags, equals syntax, and positional arguments', () => {
  assert.deepEqual(
    parseCliArgs(['--version', '0.7.0', '--checksums', 'SHA256SUMS.txt', '--dry-run']),
    {
      version: '0.7.0',
      checksumsPath: 'SHA256SUMS.txt',
      packagingDir: null,
      dryRun: true,
      help: false,
    },
  )

  assert.deepEqual(parseCliArgs(['0.8.0', '/tmp/SHA256SUMS.txt']), {
    version: '0.8.0',
    checksumsPath: '/tmp/SHA256SUMS.txt',
    packagingDir: null,
    dryRun: false,
    help: false,
  })

  assert.deepEqual(parseCliArgs(['--version=0.9.0', '--checksums=sums.txt']), {
    version: '0.9.0',
    checksumsPath: 'sums.txt',
    packagingDir: null,
    dryRun: false,
    help: false,
  })

  assert.throws(() => parseCliArgs(['--bogus']), /Unknown option/)
})

test('syncPackagingManifests updates all manifests deterministically', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'guvercin-pkg-test-'))
  try {
    const pkgDir = path.join(tmpDir, 'packaging')
    await cp(PACKAGING_SRC, pkgDir, { recursive: true })

    const sumsPath = path.join(tmpDir, 'SHA256SUMS.txt')
    await writeFile(
      sumsPath,
      [
        `${DMG_HASH}  guvercin_0.7.0_universal.dmg`,
        `${EXE_HASH}  guvercin_0.7.0_x64-setup.exe`,
        `${DEB_HASH}  guvercin_0.7.0_amd64.deb`,
      ].join('\n'),
      'utf8',
    )

    const first = await syncPackagingManifests({
      version: 'v0.7.0',
      checksumsPath: sumsPath,
      packagingDir: pkgDir,
    })
    assert.equal(first.version, '0.7.0')
    assert.ok(first.updatedFiles.every((item) => item.changed))

    const cask = await readFile(path.join(pkgDir, 'homebrew', 'guvercin.rb'), 'utf8')
    assert.match(cask, /version "0\.7\.0"/)
    assert.match(cask, new RegExp(`sha256 "${DMG_HASH}"`))

    const wingetVer = await readFile(path.join(pkgDir, 'winget', 'Guvercin.Guvercin.yaml'), 'utf8')
    assert.match(wingetVer, /^PackageVersion: 0\.7\.0$/m)

    const wingetInst = await readFile(
      path.join(pkgDir, 'winget', 'Guvercin.Guvercin.installer.yaml'),
      'utf8',
    )
    assert.match(wingetInst, /^PackageVersion: 0\.7\.0$/m)
    assert.match(
      wingetInst,
      /InstallerUrl: https:\/\/github\.com\/guvercin-email\/guvercin-desktop\/releases\/download\/v0\.7\.0\/guvercin_0\.7\.0_x64-setup\.exe/,
    )
    assert.match(wingetInst, new RegExp(`InstallerSha256: ${EXE_HASH.toUpperCase()}`))

    const wingetLocale = await readFile(
      path.join(pkgDir, 'winget', 'Guvercin.Guvercin.locale.en-US.yaml'),
      'utf8',
    )
    assert.match(wingetLocale, /^PackageVersion: 0\.7\.0$/m)
    assert.match(
      wingetLocale,
      /ReleaseNotesUrl: https:\/\/github\.com\/guvercin-email\/guvercin-desktop\/releases\/tag\/v0\.7\.0/,
    )

    const pkgbuild = await readFile(path.join(pkgDir, 'aur', 'PKGBUILD'), 'utf8')
    assert.match(pkgbuild, /^pkgver=0\.7\.0$/m)
    assert.match(pkgbuild, /^pkgrel=1$/m)
    assert.match(pkgbuild, new RegExp(`^sha256sums=\\('${DEB_HASH}'\\)$`, 'm'))

    const flatpak = await readFile(
      path.join(pkgDir, 'flatpak', 'email.guvercin.Guvercin.yml'),
      'utf8',
    )
    assert.match(
      flatpak,
      /url: https:\/\/github\.com\/guvercin-email\/guvercin-desktop\/releases\/download\/v0\.7\.0\/guvercin_0\.7\.0_amd64\.deb/,
    )
    assert.match(flatpak, new RegExp(`sha256: ${DEB_HASH}`))

    // Second run must be a no-op (deterministic)
    const second = await syncPackagingManifests({
      version: '0.7.0',
      checksumsPath: sumsPath,
      packagingDir: pkgDir,
    })
    assert.ok(second.updatedFiles.every((item) => !item.changed))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('syncPackagingManifests fails when a required artifact checksum is missing', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'guvercin-pkg-missing-'))
  try {
    const pkgDir = path.join(tmpDir, 'packaging')
    await cp(PACKAGING_SRC, pkgDir, { recursive: true })

    const sumsPath = path.join(tmpDir, 'SHA256SUMS.txt')
    await writeFile(sumsPath, `${DMG_HASH}  guvercin_0.7.0_universal.dmg\n`, 'utf8')

    await assert.rejects(
      syncPackagingManifests({
        version: '0.7.0',
        checksumsPath: sumsPath,
        packagingDir: pkgDir,
      }),
      /Missing required checksum for "guvercin_0\.7\.0_x64-setup\.exe"/,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('a missing required manifest leaves earlier manifests untouched', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'guvercin-pkg-incomplete-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const packagingDir = path.join(dir, 'packaging')
  await cp(PACKAGING_SRC, packagingDir, { recursive: true })
  const cask = path.join(packagingDir, 'homebrew', 'guvercin.rb')
  const original = await readFile(cask, 'utf8')
  const checksumsPath = path.join(dir, 'SHA256SUMS.txt')
  await writeFile(checksumsPath, [
    `${DMG_HASH}  guvercin_0.9.0_universal.dmg`,
    `${EXE_HASH}  guvercin_0.9.0_x64-setup.exe`,
    `${DEB_HASH}  guvercin_0.9.0_amd64.deb`,
  ].join('\n'))
  await rm(path.join(packagingDir, 'aur', 'PKGBUILD'))

  await assert.rejects(syncPackagingManifests({ version: 'v0.9.0', checksumsPath, packagingDir }), { code: 'ENOENT' })
  assert.equal(await readFile(cask, 'utf8'), original)
})

// The manifests were published as MIT while the project is Apache-2.0 with the
// Commons Clause, which forbids selling it — a far narrower grant.
test('package manifests declare the project license, not MIT', async () => {
  const cargo = await readFile(path.join(REPO_ROOT, 'frontend', 'src-tauri', 'Cargo.toml'), 'utf8')
  assert.match(cargo, /^license = "Apache-2\.0 WITH Commons-Clause"$/m)
  assert.match(await readFile(path.join(REPO_ROOT, 'LICENSE'), 'utf8'), /COMMONS CLAUSE/)

  const pkgbuild = await readFile(path.join(PACKAGING_SRC, 'aur', 'PKGBUILD'), 'utf8')
  assert.match(pkgbuild, /^license=\('LicenseRef-Apache-2\.0-with-Commons-Clause'\)$/m)

  const locale = await readFile(path.join(PACKAGING_SRC, 'winget', 'Guvercin.Guvercin.locale.en-US.yaml'), 'utf8')
  assert.match(locale, /^License: Apache-2\.0 with Commons Clause$/m)

  for (const text of [pkgbuild, locale]) assert.doesNotMatch(text, /\bMIT\b/)
})

// `brew uninstall --zap` must not leave a login item behind that points at the
// removed app, nor the Finder Quick Action that launches it.
test('the Homebrew zap stanza removes everything the app writes outside its bundle', async () => {
  const cask = await readFile(path.join(PACKAGING_SRC, 'homebrew', 'guvercin.rb'), 'utf8')
  for (const entry of [
    '~/Library/Application Support/com.guvercin.app',
    '~/Library/LaunchAgents/com.guvercin.app.plist',
    '~/Library/Logs/com.guvercin.app',
    '~/Library/Services/Send with guvercin.workflow',
  ]) {
    assert.ok(cask.includes(`"${entry}"`), entry)
  }
})
