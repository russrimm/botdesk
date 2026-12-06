/**
 * Captures screenshots of the running app (mock hub + Vite dev server) into src/web/.shots/.
 * Usage: BASE_URL=http://localhost:5173 npm run shots -w @botdesk/web
 * Playwright lives in tests/e2e (not hoisted), so it is loaded from there.
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Locator {
  click(options?: object): Promise<void>;
  first(): Locator;
  waitFor(options?: object): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}
interface Page {
  goto(url: string, options?: object): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options?: object): Locator;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  waitForSelector(selector: string, options?: object): Promise<unknown>;
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  mouse: { move(x: number, y: number, options?: object): Promise<void>; click(x: number, y: number): Promise<void> };
  on(event: string, handler: (arg: { text(): string; type(): string }) => void): void;
}
interface Context {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: object): Promise<Context>;
  close(): Promise<void>;
}

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '..', '..', '..', 'tests', 'e2e', 'package.json'));
const { chromium } = require('playwright') as { chromium: { launch(options: object): Promise<Browser> } };

const base = process.env['BASE_URL'] ?? 'http://localhost:5173';
const out = resolve(here, '..', '.shots');
mkdirSync(out, { recursive: true });

const problems: string[] = [];
const shot = async (page: Page, name: string): Promise<void> => {
  await page.screenshot({ path: join(out, `${name}.png`) });
  console.log(`saved .shots/${name}.png`);
};

async function open(page: Page, hash: string, wait = 600): Promise<void> {
  await page.goto(`${base}/#${hash}`);
  await page.waitForTimeout(wait);
}

async function run(): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    // ---- desktop ------------------------------------------------------------
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: 'light' });
    const page = await desktop.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(`console error: ${msg.text()}`);
    });
    await page.goto(`${base}/`);
    await page.waitForSelector('.roster__link', { timeout: 20_000 });
    // Trigger the mock's unprompted events (unread badges, status dots) and give them time to arrive.
    await fetch(`${process.env['MOCK_URL'] ?? 'http://localhost:8787'}/mock/ambient`, { method: 'POST' }).catch(() => undefined);
    await page.waitForTimeout(7500);
    await open(page, '/bots/bot_scout', 1500);
    await shot(page, '01-conversation-desktop');

    // Computer viewer: take control and type something.
    await open(page, '/bots/bot_scout', 500);
    await page.getByRole('button', { name: 'Take control' }).first().click();
    await page.waitForTimeout(1200);
    const surface = page.locator('[data-testid="screen-surface"]').first();
    const box = await surface.boundingBox();
    if (box) {
      await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.42);
      await page.mouse.click(box.x + box.width * 0.62, box.y + box.height * 0.42);
      await page.keyboard.type('standing desk');
      await page.waitForTimeout(900);
    }
    await shot(page, '02-computer-desktop');
    await page.getByRole('button', { name: 'I’m done' }).first().click();

    await open(page, '/vault', 900);
    await shot(page, '03-vault-desktop');
    await open(page, '/routines', 900);
    await shot(page, '04-routines-desktop');
    await open(page, '/rules', 900);
    await shot(page, '05-rules-desktop');
    await open(page, '/bots/bot_scout', 700);
    await page.getByRole('tab', { name: /Inbox/ }).first().click();
    await page.waitForTimeout(600);
    await shot(page, '06-inbox-desktop');
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(400);
    await shot(page, '07-palette-desktop');
    await page.keyboard.press('Escape');
    await open(page, '/settings', 900);
    await shot(page, '08-settings-desktop');
    await desktop.close();

    const tablet = await browser.newContext({ viewport: { width: 1024, height: 768 }, colorScheme: 'light' });
    const tabletPage = await tablet.newPage();
    await tabletPage.goto(`${base}/#/bots/bot_scout`);
    await tabletPage.waitForSelector('.msg', { timeout: 20_000 });
    await tabletPage.waitForTimeout(1200);
    await tabletPage.getByRole('button', { name: /Show computer panel/ }).first().click();
    await tabletPage.waitForTimeout(800);
    await shot(tabletPage, '08b-tablet-panel');
    await tablet.close();

    const dark = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    const darkPage = await dark.newPage();
    await darkPage.goto(`${base}/#/bots/bot_scout`);
    await darkPage.waitForSelector('.msg', { timeout: 20_000 });
    await darkPage.waitForTimeout(1500);
    await shot(darkPage, '09-conversation-dark');
    await dark.close();

    // ---- mobile -------------------------------------------------------------
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'light' });
    const phone = await mobile.newPage();
    phone.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(`mobile console error: ${msg.text()}`);
    });
    await phone.goto(`${base}/#/`);
    await phone.waitForSelector('.roster__link', { timeout: 20_000 });
    await phone.waitForTimeout(1200);
    await shot(phone, '10-bots-mobile');
    await open(phone, '/bots/bot_scout', 1500);
    await shot(phone, '11-conversation-mobile');
    await open(phone, '/computer', 1800);
    await shot(phone, '12-computer-mobile');
    await open(phone, '/inbox', 1000);
    await shot(phone, '13-inbox-mobile');
    await open(phone, '/vault', 1000);
    await shot(phone, '14-vault-mobile');
    await open(phone, '/routines', 1000);
    await shot(phone, '15-routines-mobile');
    await open(phone, '/more', 800);
    await shot(phone, '16-more-mobile');
    await mobile.close();
  } finally {
    await browser.close();
  }
  if (problems.length > 0) {
    console.log(`\n${problems.length} console problem(s):`);
    for (const p of problems) console.log(` - ${p}`);
  }
}

run().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
