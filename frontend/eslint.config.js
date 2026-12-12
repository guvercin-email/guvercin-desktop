import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', 'dist-demo', 'src-tauri/target/**', 'src-tauri/gen/**', 'src-tauri/.tauri/**']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    rules: {
      // `caughtErrors: 'none'` — a great deal of this app is best-effort glue
      // around APIs that simply are not there in some contexts (Tauri commands
      // in a plain browser, localStorage behind a privacy setting). Swallowing
      // those is deliberate, and naming the error only to ignore it is noise.
      // The same reasoning drives allowEmptyCatch below.
      'no-unused-vars': [
        'error',
        { varsIgnorePattern: '^[A-Z_]', argsIgnorePattern: '^[A-Z_]', caughtErrors: 'none' },
      ],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
      'no-restricted-properties': [
        'error',
        {
          object: 'window',
          property: 'confirm',
          message: 'Use the custom confirmDialog() utility instead of window.confirm.',
        },
        {
          object: 'window',
          property: 'prompt',
          message: 'Use a custom dialog component instead of window.prompt.',
        },
      ],
      'react-refresh/only-export-components': 'off',
      'react-hooks/set-state-in-effect': 'off',
      // These two report what would stop the React Compiler from optimising a
      // component. The app does not use the compiler, and reading refs from
      // handlers created during render is how much of it is written.
      'react-hooks/refs': 'off',
      'react-hooks/preserve-manual-memoization': 'off',
    },
  },
  {
    // Node's test runner: `node --test src/utils/*.test.js`.
    files: ['**/*.test.{js,jsx}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
])
