import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Node 25+ defines its own `localStorage` global, which stops Vitest from
// installing jsdom's working one. Turn it off wherever Node knows the flag.
const nodeWebStorageFlag = '--no-experimental-webstorage'
const execArgv = process.allowedNodeEnvironmentFlags.has(nodeWebStorageFlag)
  ? [nodeWebStorageFlag]
  : []

// Node is the default test environment (routing/command/layout unit tests).
// Component render tests opt into jsdom with a `// @vitest-environment jsdom`
// docblock at the top of the file. `globals: true` lets @testing-library/react
// register its automatic per-test cleanup.
export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'node',
    execArgv,
    setupFiles: ['./src/test/setup.ts'],
    // The real-SQLite helper reads migrations relative to its own file URL, which
    // Vite's browser transform (used for jsdom tests) would rewrite.
    server: { deps: { external: [/packages\/db\/testing\//] } },
  },
})
