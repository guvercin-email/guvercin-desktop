import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { isMainModule } from './is-main.mjs'

const run = promisify(execFile)
const SCRIPTS = path.dirname(fileURLToPath(import.meta.url))

test('isMainModule matches the entry script and nothing else', () => {
  const self = fileURLToPath(import.meta.url)
  assert.equal(isMainModule(import.meta.url, self), true)
  assert.equal(isMainModule(import.meta.url, path.relative(process.cwd(), self)), true)
  assert.equal(isMainModule(import.meta.url, path.join(SCRIPTS, 'check-egress.mjs')), false)
  assert.equal(isMainModule(import.meta.url, ''), false)
  assert.equal(isMainModule(pathToFileURL(path.join(SCRIPTS, 'missing.mjs')).href, path.join(SCRIPTS, 'missing.mjs')), true)
})

// Node resolves the symlink when it loads the entry module but leaves argv[1]
// alone, so a plain string comparison made every script below skip its main
// and exit 0 without checking or writing anything.
test('the scripts still run when started through a symlinked checkout', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'guvercin-link-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const link = path.join(dir, 'scripts')
  try {
    await symlink(SCRIPTS, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`cannot create a symlink here: ${error.code}`)
    return
  }

  assert.equal(isMainModule(pathToFileURL(path.join(SCRIPTS, 'is-main.mjs')).href, path.join(link, 'is-main.mjs')), true)

  const egress = await run(process.execPath, [path.join(link, 'check-egress.mjs')])
  assert.match(egress.stdout, /Egress check OK/)

  const packaging = await run(process.execPath, [path.join(link, 'generate-packaging.mjs'), '--help'])
  assert.match(packaging.stdout, /Usage: node scripts\/generate-packaging\.mjs/)

  await assert.rejects(
    run(process.execPath, [path.join(link, 'generate-latest-json.mjs')]),
    (error) => error.code === 1 && /--dir is required/.test(error.stderr),
  )
})
