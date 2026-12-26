import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  DEFAULT_REQUIRED_PLATFORMS,
  ManifestError,
  buildManifest,
  classifyBundle,
  downloadUrl,
  generateLatestJson,
  parseArgs,
  versionFromTag,
} from './generate-latest-json.mjs'

const run = promisify(execFile)
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'generate-latest-json.mjs')
const REPO = 'guvercin-email/guvercin-desktop'
const TAG = 'v0.7.0'
const PUB_DATE = '2026-12-20T10:00:00.000Z'

// What the three release jobs upload, merged into one directory. tauri-cli
// signs .deb and .rpm bundles as well as the self-replacing ones.
const RELEASE_FILES = {
  'guvercin_0.7.0_universal.dmg': 'dmg',
  'guvercin.app.tar.gz': 'mac-bundle',
  'guvercin.app.tar.gz.sig': 'c2lnLW1hYw==\n',
  'guvercin_0.7.0_x64-setup.exe': 'exe',
  'guvercin_0.7.0_x64-setup.exe.sig': 'c2lnLXdpbg==',
  'guvercin_0.7.0_amd64.AppImage': 'appimage',
  'guvercin_0.7.0_amd64.AppImage.sig': 'c2lnLWxpbnV4\r\n',
  'guvercin_0.7.0_amd64.deb': 'deb',
  'guvercin_0.7.0_amd64.deb.sig': 'c2lnLWRlYg==',
  'guvercin-0.7.0-1.x86_64.rpm': 'rpm',
  'guvercin-0.7.0-1.x86_64.rpm.sig': 'c2lnLXJwbQ==',
  'SHA256SUMS-Linux.txt': 'sums',
}

function signaturesOf(files) {
  return Object.fromEntries(Object.entries(files).filter(([name]) => name.endsWith('.sig')))
}

function build(files = RELEASE_FILES, extra = {}) {
  return buildManifest({
    files: Object.keys(files),
    signatures: signaturesOf(files),
    tag: TAG,
    repo: REPO,
    pubDate: PUB_DATE,
    ...extra,
  })
}

function without(...names) {
  return Object.fromEntries(Object.entries(RELEASE_FILES).filter(([name]) => !names.includes(name)))
}

async function tempDir(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'latest-json-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [name, contents] of Object.entries(files)) await writeFile(path.join(dir, name), contents)
  return dir
}

test('classifyBundle recognises every updater bundle and its architecture', () => {
  assert.deepEqual(classifyBundle('guvercin.app.tar.gz'), { os: 'darwin', arches: ['aarch64', 'x86_64'], installer: 'app', primary: true })
  assert.deepEqual(classifyBundle('guvercin_aarch64.app.tar.gz').arches, ['aarch64'])
  assert.deepEqual(classifyBundle('guvercin_x64.app.tar.gz').arches, ['x86_64'])
  assert.deepEqual(classifyBundle('guvercin_0.7.0_x64-setup.exe'), { os: 'windows', arches: ['x86_64'], installer: 'nsis', primary: true })
  assert.deepEqual(classifyBundle('guvercin_0.7.0_arm64-setup.exe').arches, ['aarch64'])
  assert.deepEqual(classifyBundle('guvercin_0.7.0_x86-setup.exe').arches, ['i686'])
  assert.deepEqual(classifyBundle('guvercin_0.7.0_amd64.AppImage'), { os: 'linux', arches: ['x86_64'], installer: 'appimage', primary: true })
  assert.deepEqual(classifyBundle('guvercin_0.7.0_aarch64.AppImage').arches, ['aarch64'])
  assert.deepEqual(classifyBundle('guvercin_0.7.0_x64_en-US.msi'), { os: 'windows', arches: ['x86_64'], installer: 'msi', primary: false })
  assert.equal(classifyBundle('guvercin_0.7.0_amd64.deb').installer, 'deb')
  assert.equal(classifyBundle('guvercin-0.7.0-1.x86_64.rpm').installer, 'rpm')
})

test('classifyBundle ignores files the updater cannot install', () => {
  for (const name of ['guvercin_0.7.0_universal.dmg', 'SHA256SUMS.txt', 'guvercin.app.tar.gz.sig', 'latest.json', 'app.exe', 'guvercin.tar.gz']) {
    assert.equal(classifyBundle(name), null, name)
  }
})

test('installer architecture comes from the suffix even when a prerelease contains an architecture', () => {
  for (const name of [
    'guvercin_0.9.0-arm64_x64-setup.exe',
    'guvercin_0.9.0-arm64_x64_en-US.msi',
    'guvercin_0.9.0-arm64_amd64.AppImage',
    'guvercin_0.9.0-arm64_amd64.deb',
    'guvercin-0.9.0-arm64-1.x86_64.rpm',
  ]) {
    assert.deepEqual(classifyBundle(name).arches, ['x86_64'], name)
  }
  assert.deepEqual(classifyBundle('guvercin_0.9.0-amd64_arm64_en-US.msi').arches, ['aarch64'])
})

test('versionFromTag strips the v prefix and rejects non-semver tags', () => {
  assert.equal(versionFromTag('v0.7.0'), '0.7.0')
  assert.equal(versionFromTag('1.2.3'), '1.2.3')
  assert.equal(versionFromTag('v1.0.0-beta.2'), '1.0.0-beta.2')
  assert.throws(() => versionFromTag('v1.2'), ManifestError)
  assert.throws(() => versionFromTag('release'), ManifestError)
  assert.throws(() => versionFromTag(''), ManifestError)
  assert.throws(() => versionFromTag(undefined), ManifestError)
})

test('versionFromTag enforces strict SemVer identifiers', () => {
  for (const tag of ['v00.9.0', 'v0.09.0', 'v1.0.0-01', 'v1.0.0-a..b', 'v1.0.0-', 'v1.0.0+', 'v1.2.3.4']) {
    assert.throws(() => versionFromTag(tag), ManifestError, tag)
  }
  for (const tag of ['v1.0.0-0.3.7', 'v1.0.0-x.7.z.92', 'v1.0.0+20130313144700', 'v1.0.0-beta+exp.sha.5114f85']) {
    assert.equal(versionFromTag(tag), tag.slice(1))
  }
})

test('downloadUrl points at the tagged release asset and encodes the name', () => {
  assert.equal(
    downloadUrl({ repo: REPO, tag: TAG, name: 'guvercin.app.tar.gz' }),
    'https://github.com/guvercin-email/guvercin-desktop/releases/download/v0.7.0/guvercin.app.tar.gz',
  )
  assert.equal(
    downloadUrl({ repo: REPO, tag: TAG, name: 'a b#c.AppImage' }),
    'https://github.com/guvercin-email/guvercin-desktop/releases/download/v0.7.0/a%20b%23c.AppImage',
  )
  assert.throws(() => downloadUrl({ repo: 'nope', tag: TAG, name: 'x' }), ManifestError)
  assert.throws(() => downloadUrl({ repo: 'a/b/c', tag: TAG, name: 'x' }), ManifestError)
})

test('a full signed release maps all four platforms to their bundle and exact signature', () => {
  const manifest = build()
  assert.equal(manifest.version, '0.7.0')
  assert.equal(manifest.pub_date, PUB_DATE)
  assert.equal(manifest.notes, 'See https://github.com/guvercin-email/guvercin-desktop/releases/tag/v0.7.0')
  const base = 'https://github.com/guvercin-email/guvercin-desktop/releases/download/v0.7.0'
  const mac = { signature: 'c2lnLW1hYw==', url: `${base}/guvercin.app.tar.gz` }
  const win = { signature: 'c2lnLXdpbg==', url: `${base}/guvercin_0.7.0_x64-setup.exe` }
  const linux = { signature: 'c2lnLWxpbnV4', url: `${base}/guvercin_0.7.0_amd64.AppImage` }
  const deb = { signature: 'c2lnLWRlYg==', url: `${base}/guvercin_0.7.0_amd64.deb` }
  const rpm = { signature: 'c2lnLXJwbQ==', url: `${base}/guvercin-0.7.0-1.x86_64.rpm` }
  assert.deepEqual(manifest.platforms, {
    'darwin-aarch64': mac,
    'darwin-aarch64-app': mac,
    'darwin-x86_64': mac,
    'darwin-x86_64-app': mac,
    'linux-x86_64': linux,
    'linux-x86_64-appimage': linux,
    'linux-x86_64-deb': deb,
    'linux-x86_64-rpm': rpm,
    'windows-x86_64': win,
    'windows-x86_64-nsis': win,
  })
  for (const key of DEFAULT_REQUIRED_PLATFORMS) assert.ok(manifest.platforms[key], key)
})

test('platform keys come out sorted so the manifest diff is stable', () => {
  const keys = Object.keys(build().platforms)
  assert.deepEqual(keys, [...keys].sort())
})

test('signed .deb/.rpm/.msi packages get only their installer-specific key', () => {
  const manifest = build({
    ...RELEASE_FILES,
    'guvercin_0.7.0_amd64.deb.sig': 'ZGVi',
    'guvercin-0.7.0-1.x86_64.rpm.sig': 'cnBt',
    'guvercin_0.7.0_x64_en-US.msi': 'msi',
    'guvercin_0.7.0_x64_en-US.msi.sig': 'bXNp',
  })
  assert.equal(manifest.platforms['linux-x86_64-deb'].signature, 'ZGVi')
  assert.equal(manifest.platforms['linux-x86_64-rpm'].signature, 'cnBt')
  assert.equal(manifest.platforms['windows-x86_64-msi'].signature, 'bXNp')
  // The generic keys stay on the bundles that can replace themselves.
  assert.match(manifest.platforms['linux-x86_64'].url, /\.AppImage$/)
  assert.match(manifest.platforms['windows-x86_64'].url, /-setup\.exe$/)
})

test('a shipped .deb/.rpm without a signature fails instead of falling back to the AppImage', () => {
  // The updater looks up linux-x86_64-deb first and otherwise takes the generic
  // linux-x86_64 entry, the AppImage, which the .deb installer then rejects.
  for (const name of ['guvercin_0.7.0_amd64.deb', 'guvercin-0.7.0-1.x86_64.rpm']) {
    assert.throws(
      () => build(without(`${name}.sig`)),
      (error) => error instanceof ManifestError
        && error.message.includes(`${name} is shipped but ${name}.sig is missing`)
        && /fall back to the linux-x86_64 bundle/.test(error.message),
    )
  }
  // A release without those packages at all is still complete.
  assert.ok(build(without('guvercin_0.7.0_amd64.deb', 'guvercin_0.7.0_amd64.deb.sig', 'guvercin-0.7.0-1.x86_64.rpm', 'guvercin-0.7.0-1.x86_64.rpm.sig')))
})

test('no signatures at all means signing is off: no manifest, no error', () => {
  const unsigned = Object.fromEntries(Object.entries(RELEASE_FILES).filter(([name]) => !name.endsWith('.sig')))
  assert.equal(build(unsigned), null)
  assert.equal(build({}), null)
})

test('an updater bundle without its signature fails the whole manifest', () => {
  assert.throws(
    () => build(without('guvercin_0.7.0_x64-setup.exe.sig')),
    (error) => error instanceof ManifestError
      && /guvercin_0\.7\.0_x64-setup\.exe\.sig is missing/.test(error.message)
      && /required platform windows-x86_64/.test(error.message),
  )
})

test('a signature whose bundle was not collected fails', () => {
  assert.throws(() => build(without('guvercin.app.tar.gz')), /guvercin\.app\.tar\.gz\.sig has no matching bundle/)
})

test('a signature for something that is not an updater bundle fails', () => {
  assert.throws(
    () => build({ ...RELEASE_FILES, 'guvercin_0.7.0_universal.dmg.sig': 'ZG1n' }),
    /signs guvercin_0\.7\.0_universal\.dmg, which is not an updater bundle/,
  )
})

test('an empty signature file fails', () => {
  assert.throws(() => build({ ...RELEASE_FILES, 'guvercin.app.tar.gz.sig': ' \n' }), /guvercin\.app\.tar\.gz\.sig is empty/)
})

test('two bundles claiming the same platform fail', () => {
  assert.throws(
    () => build({ ...RELEASE_FILES, 'guvercin_aarch64.app.tar.gz': 'arm', 'guvercin_aarch64.app.tar.gz.sig': 'YXJt' }),
    /Both guvercin(_aarch64)?\.app\.tar\.gz and guvercin(_aarch64)?\.app\.tar\.gz map to darwin-aarch64/,
  )
})

test('every missing required platform is reported, and the list can be narrowed', () => {
  const linuxOnly = {
    'guvercin_0.7.0_amd64.AppImage': 'appimage',
    'guvercin_0.7.0_amd64.AppImage.sig': 'c2ln',
  }
  assert.throws(() => build(linuxOnly), (error) => {
    for (const key of ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']) assert.match(error.message, new RegExp(key))
    assert.doesNotMatch(error.message, /platform linux-x86_64/)
    return true
  })
  assert.deepEqual(Object.keys(build(linuxOnly, { required: ['linux-x86_64'] }).platforms), ['linux-x86_64', 'linux-x86_64-appimage'])
})

test('custom notes and a bad tag are honoured', () => {
  assert.equal(build(RELEASE_FILES, { notes: 'Bug fixes.' }).notes, 'Bug fixes.')
  assert.throws(() => build(RELEASE_FILES, { tag: 'nightly' }), ManifestError)
})

test('parseArgs reads both flag styles and applies defaults', () => {
  const options = parseArgs(['--dir', 'artifacts', `--tag=${TAG}`, '--repo', REPO])
  assert.equal(options.dir, 'artifacts')
  assert.equal(options.tag, TAG)
  assert.equal(options.repo, REPO)
  assert.equal(options.out, path.join('artifacts', 'latest.json'))
  assert.deepEqual(options.required, DEFAULT_REQUIRED_PLATFORMS)

  const custom = parseArgs(['--dir', 'd', '--tag', TAG, '--repo', REPO, '--out', 'x.json', '--require', 'linux-x86_64, windows-x86_64', '--pub-date', PUB_DATE, '--notes', 'hi'])
  assert.equal(custom.out, 'x.json')
  assert.deepEqual(custom.required, ['linux-x86_64', 'windows-x86_64'])
  assert.equal(custom.pubDate, PUB_DATE)
  assert.equal(custom.notes, 'hi')
  assert.deepEqual(parseArgs(['--dir', 'd', '--tag', TAG, '--repo', REPO, '--require', '']).required, [])
})

test('parseArgs rejects missing, unknown and malformed arguments', () => {
  assert.throws(() => parseArgs(['--tag', TAG, '--repo', REPO]), /--dir is required/)
  assert.throws(() => parseArgs(['--dir', 'd', '--repo', REPO]), /--tag is required/)
  assert.throws(() => parseArgs(['--dir', 'd', '--tag', TAG]), /--repo is required/)
  assert.throws(() => parseArgs(['--dir']), /Missing value for --dir/)
  assert.throws(() => parseArgs(['--dir', 'd', '--bogus', 'x']), /Unknown argument: --bogus/)
  assert.throws(() => parseArgs(['--dir', 'd', 'constructor', 'x']), /Unknown argument: constructor/)
  assert.throws(() => parseArgs(['--dir', 'd', '--tag', TAG, '--repo', REPO, '--notes', '--out', 'x.json']), /Missing value for --notes/)
  assert.throws(() => parseArgs(['--dir', 'd', '--tag', TAG, '--repo', REPO, '--pub-date', 'yesterday']), /Invalid --pub-date/)
})

test('generateLatestJson writes latest.json from a real directory', async (t) => {
  const dir = await tempDir(t, RELEASE_FILES)
  const logs = []
  const manifest = await generateLatestJson({ dir, out: path.join(dir, 'latest.json'), tag: TAG, repo: REPO, pubDate: PUB_DATE, log: (line) => logs.push(line) })
  const written = JSON.parse(await readFile(path.join(dir, 'latest.json'), 'utf8'))
  assert.deepEqual(written, manifest)
  assert.equal(written.platforms['darwin-x86_64'].signature, 'c2lnLW1hYw==')
  assert.match(logs.join('\n'), /Wrote .*latest\.json for 0\.7\.0/)
})

test('generateLatestJson skips cleanly without signatures', async (t) => {
  const dir = await tempDir(t, { 'guvercin.app.tar.gz': 'x', 'guvercin_0.7.0_x64-setup.exe': 'y' })
  const logs = []
  assert.equal(await generateLatestJson({ dir, out: path.join(dir, 'latest.json'), tag: TAG, repo: REPO, log: (line) => logs.push(line) }), null)
  await assert.rejects(access(path.join(dir, 'latest.json')))
  assert.match(logs.join('\n'), /not generated/)
})

test('the CLI exits 0 and writes the manifest for a full release', async (t) => {
  const dir = await tempDir(t, RELEASE_FILES)
  const { stdout } = await run(process.execPath, [SCRIPT, '--dir', dir, '--tag', TAG, '--repo', REPO, '--pub-date', PUB_DATE])
  assert.match(stdout, /Wrote/)
  const written = JSON.parse(await readFile(path.join(dir, 'latest.json'), 'utf8'))
  assert.equal(written.version, '0.7.0')
  assert.equal(Object.keys(written.platforms).length, 10)
})

test('the CLI exits 0 without writing when nothing is signed', async (t) => {
  const dir = await tempDir(t, { 'guvercin_0.7.0_amd64.AppImage': 'x' })
  const { stdout } = await run(process.execPath, [SCRIPT, '--dir', dir, '--tag', TAG, '--repo', REPO])
  assert.match(stdout, /not generated/)
  await assert.rejects(access(path.join(dir, 'latest.json')))
})

test('the CLI exits 1 with a clear message on a partial release', async (t) => {
  const dir = await tempDir(t, without('guvercin_0.7.0_amd64.AppImage.sig'))
  await assert.rejects(
    run(process.execPath, [SCRIPT, '--dir', dir, '--tag', TAG, '--repo', REPO]),
    (error) => error.code === 1 && /Refusing to write a partial latest\.json/.test(error.stderr) && /AppImage\.sig is missing/.test(error.stderr),
  )
  await assert.rejects(access(path.join(dir, 'latest.json')))
})
