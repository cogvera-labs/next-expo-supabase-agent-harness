import { defineConfig, devices } from '@playwright/test'

// The web-e2e browser lane's Playwright config. Deliberately minimal: one Chromium project
// against a production Next server this file builds and starts (see `webServer` below). The
// lane (the web-e2e job, CI only) starts the Supabase local stack first, so the landing
// route's getVerifiedUser() resolves (anonymous) rather than erroring, and the NEXT_PUBLIC_*
// build vars come from the job env — they are public by construction (see .env.example
// block (b)).
//
// This file is owned by the browser toolchain, not the app's tsc/eslint: it is listed in
// eslint.config.mjs `ignores` and is NOT in apps/web/tsconfig `include`. Playwright transpiles
// it (and the specs) with its own esbuild. tools/check-web-e2e.mjs is what holds the lane to a
// non-vacuous, axe-bearing suite before Playwright ever runs.
const isCI = Boolean(process.env.CI)
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:3000'

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: true,
  // CI must never pass because a spec was left focused (.only); the runner already guards
  // an EMPTY suite, forbidOnly guards a narrowed one.
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      // NEW HEADLESS, NOT THE HEADLESS SHELL. Without a `channel`, a headless run launches
      // Playwright's separate `chromium-headless-shell` build. On one Mac (an M4 Max under
      // macOS 26.6) on 2026-12-04, from 08:40 to 09:16 AWST, the shell Playwright 1.65 pins
      // (Chrome Headless Shell 159.0.8154.6, revision 1255) produced no animation frames:
      // requestAnimationFrame never fired, every click waited forever for its element to be
      // stable, axe's analyze() never returned, and 7 of the 14 specs timed out. In the same
      // minutes new headless (revision 1255) and the previous shell (156.0.8078.4, revision
      // 1248) still produced frames. From 08:55 to 09:07 the display toggled on and off about
      // every 5 s. The trigger is not isolated: two idle display sleeps that evening, of 15
      // and 41 minutes, gave no stall, and neither did a run with an empty HOME.
      //
      // `channel: 'chromium'` runs the full Chromium build in new headless mode, which
      // Playwright's documentation calls the real browser and more suitable for high-accuracy
      // end-to-end testing. It is a robustness choice, not a proven fix for that stall: new
      // headless kept producing frames where the shell stalled. The web-e2e job's
      // `playwright install --with-deps chromium` already installs that build.
      // SOURCE: [corpus: playwright/new-headless]
      use: { ...devices['Desktop Chrome'], channel: 'chromium' },
    },
  ],
  webServer: {
    // A PRODUCTION build, not `next dev`, and the security-headers spec is why.
    //
    // `next dev` serves a different application: HMR injects `eval`, the dev overlay
    // injects its own scripts, and nonce propagation behaves differently because pages
    // are compiled per request. A CSP suite pointed at it asserts properties of a build
    // nobody ships — it reported `script-src blocked eval` for Next's own hot reloader
    // and "Next did not stamp the nonce" for a dev-time render, neither of which says
    // anything about production. Both disappear against `next start`, and a real
    // regression in either would still red.
    //
    // The cost is one `next build` per lane: 35 to 49 s for this app, measured cold on a
    // four-core Linux machine at 1.1.0 (the chain's web-compile step runs the same build).
    // That is the price of the suite testing the artifact that gets deployed.
    command: 'pnpm run build && pnpm run start',
    url: BASE_URL,
    reuseExistingServer: !isCI,
    timeout: 180_000,
  },
})
