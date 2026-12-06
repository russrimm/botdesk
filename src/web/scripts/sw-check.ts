/**
 * Real-browser check of the production build's service worker (run against the mock hub serving `dist`):
 *   npm run build -w @botdesk/web
 *   PORT=8787 npx tsx mock/server.ts --dist        (from src/web)
 *   npx tsx scripts/sw-check.ts                    (BASE_URL defaults to http://localhost:8787)
 *
 * It proves, with Chromium's own `fromServiceWorker` flag, that the worker serves the app shell and static
 * assets but never touches /api, /files, /hooks or /.auth, and that its caches never hold them.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Response {
  url(): string;
  status(): number;
  fromServiceWorker(): boolean;
}
interface Page {
  goto(url: string, options?: object): Promise<Response | null>;
  reload(options?: object): Promise<Response | null>;
  evaluate(expression: string): Promise<unknown>;
  on(event: 'response', handler: (response: Response) => void): void;
  waitForSelector(selector: string, options?: object): Promise<unknown>;
  title(): Promise<string>;
  textContent(selector: string): Promise<string | null>;
}
interface Context {
  newPage(): Promise<Page>;
  setOffline(offline: boolean): Promise<void>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: object): Promise<Context>;
  close(): Promise<void>;
}

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '..', '..', '..', 'tests', 'e2e', 'package.json'));
const { chromium } = require('playwright') as { chromium: { launch(options: object): Promise<Browser> } };

const base = process.env['BASE_URL'] ?? 'http://localhost:8787';
const failures: string[] = [];
const check = (ok: boolean, label: string, detail = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(label);
};

async function run(): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'allow' });
    const page = await context.newPage();
    const seen: { path: string; fromServiceWorker: boolean; status: number }[] = [];
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.origin === new URL(base).origin) seen.push({ path: url.pathname, fromServiceWorker: response.fromServiceWorker(), status: response.status() });
    });

    await page.goto(`${base}/`);
    await page.waitForSelector('.roster__link', { timeout: 20_000 });
    await page.evaluate('navigator.serviceWorker.ready.then((r) => r.active && r.active.state)');
    // Reload so the active worker controls the page.
    seen.length = 0;
    await page.reload();
    await page.waitForSelector('.roster__link', { timeout: 20_000 });
    check((await page.evaluate('navigator.serviceWorker.controller !== null')) === true, 'service worker controls the page');

    const shell = seen.filter((r) => r.path === '/' || r.path.startsWith('/assets/'));
    check(shell.length > 0 && shell.every((r) => r.fromServiceWorker), 'app shell and bundled assets come from the worker (precache)', shell.map((r) => r.path).join(', '));

    // Data and auth routes: plain fetches and real navigations.
    seen.length = 0;
    await page.evaluate(`Promise.all([
      fetch('/api/bots').then((r) => r.status),
      fetch('/api/me').then((r) => r.status),
      fetch('/files/thumb_1').then((r) => r.status),
      fetch('/hooks/rt_1', { method: 'POST' }).then((r) => r.status),
      fetch('/.auth/me').then((r) => r.status),
    ])`);
    for (const path of ['/api/bots', '/api/me', '/files/thumb_1', '/hooks/rt_1', '/.auth/me']) {
      const hit = seen.find((r) => r.path === path);
      check(hit !== undefined && !hit.fromServiceWorker, `fetch ${path} goes straight to the network`, hit ? `status ${hit.status}` : 'no response seen');
    }
    for (const path of ['/api/bots', '/.auth/me', '/files/thumb_1', '/hooks/rt_1', '/ws']) {
      const response = await page.goto(`${base}${path}`);
      check(response !== null && !response.fromServiceWorker(), `navigating to ${path} is not answered by the worker (no app shell)`, response ? `status ${response.status()}` : 'no response');
    }
    await page.goto(`${base}/`);
    await page.waitForSelector('.roster__link', { timeout: 20_000 });

    const cached = (await page.evaluate(
      `caches.keys().then(async (names) => { const urls = []; for (const name of names) { const cache = await caches.open(name); for (const request of await cache.keys()) urls.push(new URL(request.url).pathname); } return urls; })`,
    )) as string[];
    const forbidden = cached.filter((p) => /^\/(?:api|files|hooks|\.auth|ws)/.test(p));
    check(cached.length > 0 && forbidden.length === 0, 'caches hold app files only', `${cached.length} cached, ${forbidden.length} forbidden`);

    // Offline: the shell still loads from the cache; data does not.
    await context.setOffline(true);
    await page.reload();
    await page.waitForSelector('#root *', { timeout: 15_000 });
    check((await page.title()).includes('BotDesk'), 'the app shell opens offline');
    check((await page.textContent('body'))?.includes('Can’t reach BotDesk') === true, 'offline shows the friendly connection error, not stale data');
    await context.setOffline(false);
    await context.close();
  } finally {
    await browser.close();
  }
}

await run();
if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll service worker checks passed.');
