import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const root = resolve(import.meta.dirname, '../..');
const port = Number(process.env['E2E_PORT'] ?? 18790);
// The runner and every worker evaluate this file; they share one data directory through the environment. The process that
// created it removes it on exit, after Playwright has stopped the hub.
const ownsHome = process.env['BOTDESK_E2E_HOME'] === undefined;
const home = (process.env['BOTDESK_E2E_HOME'] ??= mkdtempSync(join(tmpdir(), 'botdesk-e2e-')));
if (ownsHome) process.on('exit', () => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
const webDist = join(root, 'src/web/dist');
if (!existsSync(join(webDist, 'index.html'))) {
  throw new Error('The web app is not built. Run `npm run build:web` from the repository root first.');
}

/**
 * The real web client against a real hub (dev auth, the scripted model, the `mock` computer). The scripted model makes
 * every run deterministic: each test loads the answers it needs through `POST /api/dev/model-script`. Live-model
 * scenarios against real Chromium are in `scripts/live-e2e.mjs`.
 */
export default defineConfig({
  testDir: './specs',
  outputDir: './.results',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: 'node --import tsx src/hub/src/main.ts',
    cwd: root,
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    timeout: 90_000,
    env: {
      PORT: String(port),
      HOST: '127.0.0.1',
      AUTH_MODE: 'dev',
      MODEL_MODE: 'scripted',
      COMPUTER_BACKEND: 'mock',
      BOTDESK_HOME: home,
      WEB_DIST: webDist,
      LOG_LEVEL: 'warn',
      // Another hub on this machine may own the default mail port.
      MAIL_SMTP_PORT: '0',
      INITIATIVE_ENABLED: '0',
    },
  },
});
