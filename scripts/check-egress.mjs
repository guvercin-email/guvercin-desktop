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

  // Optional sender avatar & brand icon resolution (rust-backend/src/avatar.rs)
  'dns.google': 'BIMI TXT record lookup via DNS-over-HTTPS',
  'profiles.google.com': 'Google sender profile photo lookup',
  'www.gravatar.com': 'Gravatar sender avatar lookup',
  'www.google.com': 'Domain favicon lookup (/s2/favicons)',

  // App release check (frontend/src/utils/updater.js)
  'github.com': 'Guvercin GitHub Releases update check',

  // Non-network CalDAV/CardDAV XML namespace URIs (rust-backend/src/dav.rs)
  'apple.com': 'CalDAV Apple XML namespace URI (non-network)',
  'calendarserver.org': 'CalDAV CalendarServer XML namespace URI (non-network)',
}

const PLACEHOLDER_HOST_PATTERNS = [
  /(^|\.)example\.(com|org|net|test)$/i,
  /\.invalid$/i,
]

const URL_REGEX = /https?:\/\/[A-Za-z0-9._:%-]+(?:\/[^\s"'`<>)\]]*)?/g

const SKIP_DIRS = new Set(['node_modules', 'locales', 'demo', 'dist', 'target'])
const SOURCE_EXTS = new Set(['.rs', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'])

export function isAllowedHost(host) {
  const normalized = host.toLowerCase().replace(/\.$/, '')
  if (Object.hasOwn(ALLOWED_PROVIDERS, normalized)) return true
  return PLACEHOLDER_HOST_PATTERNS.some((re) => re.test(normalized))
}

function stripRustTestModule(content) {
  const idx = content.search(/^\s*#\[cfg\(test\)\]/m)
  return idx === -1 ? content : content.slice(0, idx)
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
    path.join(repoRoot, 'frontend', 'src'),
  ]

  const findings = []
  const seenProviders = new Set()

  for (const root of scanRoots) {
    const files = await walkSourceFiles(root)
    for (const file of files) {
      const raw = await readFile(file, 'utf8')
      const content = file.endsWith('.rs') ? stripRustTestModule(raw) : raw
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        for (const match of lines[i].matchAll(URL_REGEX)) {
          const url = match[0]
          const host = url.replace(/^https?:\/\//, '').split(/[/?#:]/)[0].toLowerCase()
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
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
