#!/usr/bin/env node
/**
 * Lightweight outbound egress URL audit for Guvercin.
 *
 * Scans rust-backend/src and frontend/src for hardcoded http(s):// URLs and
 * fails if any production file references a host outside the documented
 * allowlist of expected providers, local origins, XML namespaces, or RFC 2606
 * placeholder domains.
 */
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { isMainModule } from './is-main.mjs'

export const ALLOWED_PROVIDERS = {
  // Local backend API, dev server, Tauri webview origin, OAuth loopback callback
  '127.0.0.1': 'Local loopback backend / OAuth callback',
  localhost: 'Local development / loopback',
  'tauri.localhost': 'Tauri desktop webview origin',

  // Google OAuth2 & explicit user-initiated Google sync (Calendar, Contacts, Tasks)
  'accounts.google.com': 'Google OAuth2 authorization endpoint',
  'oauth2.googleapis.com': 'Google OAuth2 token exchange/refresh',
  'openidconnect.googleapis.com': 'Google OIDC userinfo endpoint',
  'mail.google.com': 'Google OAuth2 IMAP/SMTP scope URI',
  'www.googleapis.com': 'Google OAuth2 scopes & Calendar v3 API',
  'people.googleapis.com': 'Google People (Contacts) API',
  'tasks.googleapis.com': 'Google Tasks API',

  // Microsoft OAuth2 and Outlook delegated mail scopes
  'login.microsoftonline.com': 'Microsoft Entra OAuth2 authorization and token endpoints',
  'outlook.office.com': 'Outlook OAuth2 IMAP/SMTP scope URIs',
  'graph.microsoft.com': 'Microsoft Graph v1.0 mail API (rust-backend/src/ms_graph_client.rs, not called by any route yet)',

  // Optional sender avatar & brand icon resolution (rust-backend/src/avatar.rs)
  'dns.google': 'BIMI TXT record lookup via DNS-over-HTTPS',
  'profiles.google.com': 'Google sender profile photo lookup',
  'www.gravatar.com': 'Gravatar sender avatar lookup',
  'www.google.com': 'Domain favicon lookup (/s2/favicons)',

  // Prefix of https://autoconfig.{domain}: the host is always the mail domain the user enters
  autoconfig: 'Mail autoconfiguration on the user\'s own domain (rust-backend/src/autoconfig.rs, not called by any route yet)',

  // Optional OpenPGP public key discovery fallback (rust-backend/src/pgp_routes.rs)
  'keys.openpgp.org': 'OpenPGP VKS public key discovery fallback (opt-in)',

  // App release check (frontend/src/utils/updater.js)
  'github.com': 'Guvercin GitHub Releases update check',

  // Non-network CalDAV/CardDAV XML namespace & Apple DTD URIs
  'apple.com': 'CalDAV Apple XML namespace URI (non-network)',
  'www.apple.com': 'Apple PropertyList DTD URI (non-network)',
  'calendarserver.org': 'CalDAV CalendarServer XML namespace URI (non-network)',
  'www.w3.org': 'SVG and XLink XML namespace URIs in the BIMI validator (non-network)',
}

const PLACEHOLDER_HOST_PATTERNS = [
  /(^|\.)example\.(com|org|net|test)$/i,
  /\.invalid$/i,
]

const URL_REGEX = /https?:\/\/(?:[A-Za-z0-9._:%-]+@)?(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._:%-]+)(?:[/?#][^\s"'`<>)\]]*)?/g

const SKIP_DIRS = new Set(['node_modules', 'locales', 'demo', 'dist', 'target'])
const SOURCE_EXTS = new Set(['.rs', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'])

export function isAllowedHost(host) {
  const normalized = host.toLowerCase().replace(/\.$/, '')
  if (Object.hasOwn(ALLOWED_PROVIDERS, normalized)) return true
  return PLACEHOLDER_HOST_PATTERNS.some((re) => re.test(normalized))
}

function extractHost(url) {
  const withoutScheme = url.replace(/^https?:\/\//i, '')
  const authority = withoutScheme.split(/[/?#]/)[0]
  const atIndex = authority.lastIndexOf('@')
  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1)
  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']')
    return (closeBracket === -1 ? hostPort : hostPort.slice(1, closeBracket)).toLowerCase()
  }
  return hostPort.split(':')[0].toLowerCase().replace(/\.$/, '')
}

function blankPreservingNewlines(text) {
  return text.replace(/[^\n]/g, ' ')
}

/**
 * Strips every `#[cfg(test)]` annotated Rust item (module, function, impl, use, etc.)
 * while preserving line numbers and keeping any subsequent production code intact.
 */
export function stripRustTestItems(content) {
  const len = content.length

  function skipLineComment(i) {
    while (i < len && content[i] !== '\n') i += 1
    return i
  }

  function skipBlockComment(i) {
    let depth = 1
    i += 2
    while (i < len && depth > 0) {
      if (content[i] === '/' && content[i + 1] === '*') {
        depth += 1
        i += 2
      } else if (content[i] === '*' && content[i + 1] === '/') {
        depth -= 1
        i += 2
      } else {
        i += 1
      }
    }
    return i
  }

  function skipRawString(i) {
    // Starts at 'r' or 'b' followed by 'r'
    let j = i
    if (content[j] === 'b') j += 1
    if (content[j] !== 'r') return -1
    j += 1
    let hashes = 0
    while (j < len && content[j] === '#') {
      hashes += 1
      j += 1
    }
    if (content[j] !== '"') return -1
    j += 1
    while (j < len) {
      if (content[j] === '"') {
        let matched = 0
        while (matched < hashes && content[j + 1 + matched] === '#') matched += 1
        if (matched === hashes) return j + 1 + hashes
      }
      j += 1
    }
    return len
  }

  function skipString(i) {
    i += 1
    while (i < len) {
      if (content[i] === '\\') {
        i += 2
      } else if (content[i] === '"') {
        return i + 1
      } else {
        i += 1
      }
    }
    return len
  }

  function skipCharLiteral(i) {
    // Distinguish 'a' / '\n' / '\x7f' / '\u{...}' from lifetimes like 'a
    if (content[i + 1] === '\\') {
      let j = i + 2
      while (j < len && content[j] !== "'" && content[j] !== '\n') j += 1
      return content[j] === "'" ? j + 1 : i + 1
    }
    if (i + 2 < len && content[i + 2] === "'") return i + 3
    return i + 1
  }

  function advanceToken(i) {
    const c = content[i]
    if (c === '/' && content[i + 1] === '/') return skipLineComment(i)
    if (c === '/' && content[i + 1] === '*') return skipBlockComment(i)
    if (c === '"') return skipString(i)
    if (c === 'r' || (c === 'b' && content[i + 1] === 'r')) {
      const end = skipRawString(i)
      if (end !== -1) return end
    }
    if (c === "'") return skipCharLiteral(i)
    return i + 1
  }

  const regex = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/g
  let result = ''
  let lastIndex = 0
  let match
  while ((match = regex.exec(content)) !== null) {
    const start = match.index
    if (start < lastIndex) continue

    // Scan forward from end of #[cfg(test)] to find the end of the annotated item.
    let i = start + match[0].length
    let braceDepth = 0
    let parenDepth = 0
    let bracketDepth = 0
    let seenBrace = false

    while (i < len) {
      const c = content[i]
      if (c === '/' && (content[i + 1] === '/' || content[i + 1] === '*')) {
        i = advanceToken(i)
        continue
      }
      if (c === '"' || c === "'" || c === 'r' || (c === 'b' && content[i + 1] === 'r')) {
        const next = advanceToken(i)
        if (next > i + 1) {
          i = next
          continue
        }
      }
      if (c === '(') {
        parenDepth += 1
      } else if (c === ')') {
        parenDepth = Math.max(0, parenDepth - 1)
      } else if (c === '[') {
        bracketDepth += 1
      } else if (c === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1)
      } else if (c === '{') {
        braceDepth += 1
        seenBrace = true
      } else if (c === '}') {
        braceDepth = Math.max(0, braceDepth - 1)
        if (seenBrace && braceDepth === 0) {
          i += 1
          break
        }
      } else if (c === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        i += 1
        break
      }
      i += 1
    }

    result += content.slice(lastIndex, start)
    result += blankPreservingNewlines(content.slice(start, i))
    lastIndex = i
    regex.lastIndex = i
  }

  result += content.slice(lastIndex)
  return result
}

async function walkSourceFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      await walkSourceFiles(path.join(dir, entry.name), out)
    } else {
      const ext = path.extname(entry.name)
      if (!SOURCE_EXTS.has(ext)) continue
      if (/\.test\.[a-z]+$/i.test(entry.name)) continue
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

export async function scanEgress(repoRoot) {
  const scanRoots = [
    path.join(repoRoot, 'rust-backend', 'src'),
    path.join(repoRoot, 'frontend', 'src-tauri', 'src'),
    path.join(repoRoot, 'frontend', 'src'),
  ]

  const findings = []
  const seenProviders = new Set()

  for (const root of scanRoots) {
    const files = await walkSourceFiles(root)
    for (const file of files) {
      const raw = await readFile(file, 'utf8')
      const content = file.endsWith('.rs') ? stripRustTestItems(raw) : raw
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        for (const match of lines[i].matchAll(URL_REGEX)) {
          const url = match[0]
          const host = extractHost(url)
          if (isAllowedHost(host)) {
            seenProviders.add(host)
          } else {
            findings.push({
              file: path.relative(repoRoot, file),
              line: i + 1,
              host,
              url,
            })
          }
        }
      }
    }
  }

  return { findings, seenProviders: [...seenProviders].sort() }
}

if (isMainModule(import.meta.url)) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { findings, seenProviders } = await scanEgress(repoRoot)
  if (findings.length > 0) {
    console.error(`Unexpected hardcoded outbound URL(s) detected (${findings.length}):`)
    for (const f of findings) {
      console.error(`  - ${f.file}:${f.line} [${f.host}] ${f.url}`)
    }
    process.exit(1)
  }
  console.log(
    `Egress check OK: 0 unexpected hardcoded outbound URLs. Verified ${seenProviders.length} allowed hosts/namespaces.`,
  )
}
