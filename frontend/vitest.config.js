import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitest/config'

const desktopStub = fileURLToPath(new URL('./src/demo/desktop.js', import.meta.url))

// Component tests under src/__tests__ only. Kept apart from vite.config.js so the
// demo aliases and manual chunks never leak into tests. The plain Node suites in
// src/utils and src/components run through `node --test` (npm run test:node).
export default defineConfig({
  resolve: {
    // The desktop build's resolution of the two build-time virtual modules
    // (see demoAliases in vite.config.js): no demo install, no demo badge.
    alias: [
      { find: 'guvercin:bootstrap', replacement: desktopStub },
      { find: 'guvercin:demo-badge', replacement: desktopStub },
    ],
  },
  test: {
    include: ['src/__tests__/**/*.test.{js,jsx}'],
    exclude: ['e2e/**', 'node_modules/**', 'src/utils/**', 'src/components/**'],
    environment: 'node', // each file keeps its own `// @vitest-environment jsdom` directive
  },
})
