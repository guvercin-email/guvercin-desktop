import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const demoFile = (name) => fileURLToPath(new URL(`./src/demo/${name}`, import.meta.url))

// The Tauri modules the UI imports, and the browser stand-ins the demo uses
// instead. The backend is replaced at the fetch layer — see src/demo/server.js.
const TAURI_STUBS = {
  '@tauri-apps/api/core': 'core',
  '@tauri-apps/api/event': 'event',
  '@tauri-apps/api/window': 'window',
  '@tauri-apps/api/webviewWindow': 'webviewWindow',
  '@tauri-apps/plugin-deep-link': 'plugin-deep-link',
  '@tauri-apps/plugin-dialog': 'plugin-dialog',
  '@tauri-apps/plugin-log': 'plugin-log',
  '@tauri-apps/plugin-notification': 'plugin-notification',
  '@tauri-apps/plugin-process': 'plugin-process',
  '@tauri-apps/plugin-updater': 'plugin-updater',
}

// `vite --mode demo` builds the same UI as a plain website over an in-memory
// backend: the "try it in your browser" build served at try.guvercin.email.
// Nothing leaves the tab, and a reload restores the sample data.
function demoAliases(demo) {
  const aliases = [
    { find: 'guvercin:bootstrap', replacement: demoFile(demo ? 'install.js' : 'desktop.js') },
    { find: 'guvercin:demo-badge', replacement: demoFile(demo ? 'DemoBadge.jsx' : 'desktop.js') },
  ]
  if (demo) {
    for (const [find, stub] of Object.entries(TAURI_STUBS)) {
      aliases.push({ find, replacement: demoFile(`tauri/${stub}.js`) })
    }
  }
  return aliases
}

// The demo page gets its own title and description, and stays out of search
// results so it does not compete with guvercin.email for the name.
const demoHtml = {
  name: 'guvercin-demo-html',
  transformIndexHtml(html) {
    return html
      .replace(/<title>[^<]*<\/title>/, '<title>Try guvercin</title>')
      .replace(
        /<meta name="description" content="[^"]*" \/>/,
        '<meta name="description" content="Try guvercin’s mail, calendar, contacts and tasks in your browser with sample data." />\n  <meta name="robots" content="noindex" />',
      )
  },
}

// Group related vendor modules across route chunks. The editor and document
// export groups stay behind the dynamic imports that use them.
const VENDOR_CHUNKS = {
  ...Object.fromEntries([
    'prosemirror-commands', 'prosemirror-gapcursor', 'prosemirror-history',
    'prosemirror-inputrules', 'prosemirror-keymap', 'prosemirror-model',
    'prosemirror-schema-basic', 'prosemirror-schema-list', 'prosemirror-state',
    'prosemirror-transform', 'prosemirror-view',
  ].map((name) => [name, 'editor'])),
  // Only reached from the "export as PDF" path, which imports them
  // dynamically — keep them off the startup path.
  'pdf-lib': 'documents',
  html2canvas: 'documents',
  i18next: 'i18n',
  'react-i18next': 'i18n',
  react: 'react',
  'react-dom': 'react',
  'react-router': 'react',
  'react-router-dom': 'react',
}

export default defineConfig(({ mode }) => {
  const demo = mode === 'demo'
  return {
    plugins: demo ? [react(), demoHtml] : [react()],
    resolve: { alias: demoAliases(demo) },
    build: {
      // The async PDF export bundle is about 640 kB. Keep the warning for larger chunks.
      chunkSizeWarningLimit: 700,
      rollupOptions: {
        output: {
          // Groups by package; see VENDOR_CHUNKS above.
          manualChunks(id) {
            const match = id.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)
            return match ? VENDOR_CHUNKS[match[1]] : undefined
          },
        },
      },
    },
    server: {
      host: '127.0.0.1',
      port: demo ? 5174 : 5173,
      strictPort: true,
    },
  }
})
