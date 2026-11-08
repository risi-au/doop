import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { frameRuntime } from './src/frame-runtime/vitePlugin.ts'

/* Dev ports. The defaults are the only ones anyone normally needs; the env
   overrides exist so a second worktree can run its own pair without fighting
   the first for :4300/:4400. PORT is the same variable the server reads, so
   the proxy always points at whichever backend this `npm run dev` started. */
const apiPort = Number(process.env.PORT || 4400)
const webPort = Number(process.env.VITE_PORT || 4300)
const api = `http://localhost:${apiPort}`

/* Test files are sorted into projects by name, and each project starts only what its files need:
   a run of unit files starts no server template and no Chromium. A file that starts a server is
   named *.server.test.ts, one that drives Chromium *.browser.test.ts (a browser file may start a
   server too); tests/harness.ts and tests/browser.ts refuse a file in the wrong project. */
const notTests = ['**/node_modules/**', '**/.claude/**']
const serverTests = 'tests/**/*.server.test.{ts,tsx}'
const browserTests = 'tests/**/*.browser.test.{ts,tsx}'
const clipboardTests = [
  'tests/canvasClipboard.browser.test.ts',
  'tests/elementContextMenu.browser.test.ts',
  'tests/pageCanvas.browser.test.ts',
]

export default defineConfig({
  plugins: [react(), tailwindcss(), frameRuntime()],
  test: {
    /* agent worktrees live under .claude/ inside the repo; their copies of the
       suite must not run as ours */
    exclude: notTests,
    setupFiles: ['tests/setup.ts'],
    /* runs on every invocation; the projects below carry the setup that costs */
    globalSetup: ['tests/globalSetup.ts'],
    /* an expect.poll in a browser test reads the page through several round
       trips (a frame's iframe, then its document); on a loaded runner one read
       alone has outlasted vitest's 1s default, and the poll failed without
       ever seeing an answer. 15s, the bound of every other page wait. */
    expect: { poll: { timeout: 15_000 } },
    /* vitest runs a project's globalSetup only when one of its files is selected; the template
       and Chromium are started once per run whichever projects ask (runSetup() in
       tests/globalSetup.server.ts) */
    projects: [
      {
        test: {
          name: 'browser',
          include: [browserTests],
          exclude: [...notTests, ...clipboardTests],
          globalSetup: ['tests/globalSetup.browser.ts'],
        },
      },
      // Browser contexts share the system clipboard, so these files must run one at a time.
      {
        test: {
          name: 'clipboard',
          include: clipboardTests,
          fileParallelism: false,
          globalSetup: ['tests/globalSetup.browser.ts'],
        },
      },
      { test: { name: 'server', include: [serverTests], globalSetup: ['tests/globalSetup.server.ts'] } },
      { test: { name: 'unit', exclude: [...notTests, serverTests, browserTests] } },
    ],
    /* seven files drive a real Chromium; closing one under a full parallel
       run can outlast the 10s default */
    hookTimeout: 30_000,
    /* a timeout is there to catch a test that hangs, not one that ran on a
       busy machine: vitest's 5s default is sized for unit tests, and here
       tests boot servers, migrate databases and drive Chromium on shared CI
       cores, where a 300ms test can take 5s. Slow tests still show in the
       report (slowTestThreshold) without failing the run. */
    testTimeout: 30_000,
    slowTestThreshold: 2_000,
  },
  /* Error tracking resolves minified stack frames through the .map next to
     each bundle. The source is public (AGPL), so the maps are too; browsers
     only fetch them when devtools open. */
  build: { sourcemap: true },
  /* mupdf finds its .wasm next to its own module through `import.meta.url`;
     pre-bundling would move the module and lose the file */
  optimizeDeps: { exclude: ['mupdf'] },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: webPort,
    /* local-only: the Tailscale HTTPS name that fronts this dev server */
    allowedHosts: ['omarchy.tail7a2884.ts.net'],
    /* cargo's build output is huge and, on Windows, its binaries stay locked
       while the shell runs (EBUSY); nothing under it is ever served by vite */
    watch: {
      ignored: ['**/desktop/src-tauri/target/**'],
    },
    /* the doop-sync snippet posts to /ingest from foreign origins; vite
       answers CORS preflights itself before the proxy, so its default
       same-origin policy would block what the express server (prod) allows */
    cors: true,
    proxy: {
      /* changeOrigin stays OFF so the backend sees the web origin's Host and
         better-auth builds OAuth discovery/authorize URLs on that origin —
         the one that serves the login page and that MCP clients connect to */
      '/api': { target: api },
      '/mcp': { target: api },
      '/local-agent': { target: api },
      /* frame images only — a bare '/i' prefix would swallow /integrations */
      '/i/': { target: api },
      '/a/': { target: api },
      '/u/': { target: api },
      '/ingest': { target: api },
      /* the editor extension's server routes; /editor/connect is the app's page */
      '/editor/exchange': { target: api },
      '/editor/embed': { target: api },
      '/editor/whoami': { target: api },
      '/editor/sign-out': { target: api },
      /* the doop CLI's sign-in exchange and device polls; /cli/connect and /cli/device are the app's pages */
      '/cli/exchange': { target: api },
      '/cli/sign-out': { target: api },
      '/cli/device/code': { target: api },
      '/cli/device/token': { target: api },
      '/relay': { target: api },
      '/blog': { target: api },
      '/robots.txt': { target: api },
      '/sitemap.xml': { target: api },
      '/.well-known': { target: api },
      '/ws': { target: `ws://localhost:${apiPort}`, ws: true },
    },
  },
})
