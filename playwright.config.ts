import { defineConfig, devices } from '@playwright/test';

// One port per run, chosen here and inherited by the worker processes through the environment.
process.env.WAYB_E2E_PORT ??= String(41_000 + Math.floor(Math.random() * 8_000));
const port = Number(process.env.WAYB_E2E_PORT);

/**
 * Browser tests run against the built page, so the content policy applies. The machine is shared
 * with interactive work: one worker, and one browser engine per run, e.g.
 * `npx playwright test --project=chromium`.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'out/e2e/results',
  workers: 1,
  fullyParallel: false,
  timeout: 180_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${port}/`,
    acceptDownloads: true,
  },
  webServer: {
    command: `npm run build && npx vite preview --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
