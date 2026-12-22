/**
 * Whether the module at `moduleUrl` is the script Node was started with.
 *
 * Comparing `process.argv[1]` with `import.meta.url` as plain strings is not
 * enough: Node resolves symlinks when it loads the entry module but leaves
 * `argv[1]` as typed, and Windows paths differ in drive-letter case. Either
 * mismatch made the script skip its own `main` and exit 0 without doing
 * anything, so a check run from a symlinked checkout always "passed". Both
 * sides are resolved to their real, canonical paths first.
 */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

function canonical(file) {
  try {
    return realpathSync.native(file)
  } catch {
    return path.resolve(file)
  }
}

export function isMainModule(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false
  return canonical(entry) === canonical(fileURLToPath(moduleUrl))
}
