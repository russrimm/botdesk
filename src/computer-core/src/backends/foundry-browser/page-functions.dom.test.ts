/**
 * The Hub-authored `browser_evaluate` functions, executed by a REAL browser (Chromium) against real DOM, because the fake
 * Playwright Workspaces server runs them against a hand-written DOM shim. The remote service itself is not involved.
 *
 * `browser_evaluate` takes a function declaration (`() => ...`, or `(element) => ...` with a target) and invokes it, so the
 * helper below evaluates the source to a function handle and calls it, with the target element as its argument.
 */
import type { Browser, BrowserContext, Frame, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FIELD_PROBE_FUNCTION,
  FILL_ATTRIBUTE,
  MARK_SECRET_FUNCTION,
  PAGE_INFO_FUNCTION,
  activeTagFunction,
  extractFunction,
  literalEchoFunction,
  tagSelector,
  untagFunction,
} from './page-functions';

let browser: Browser | undefined;
let context: BrowserContext | undefined;

beforeAll(async () => {
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
    context = await browser.newContext();
  } catch {
    browser = undefined;
  }
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

const FRAME_HTML = '<!doctype html><title>frame</title><input id="card" type="password">';

async function open(html: string, url = 'https://acme.test/login'): Promise<Page> {
  if (!context) throw new Error('no browser');
  const page = await context.newPage();
  const withoutFragment = url.split('#')[0];
  await page.route('**/*', (route) => {
    const target = route.request().url();
    if (target === withoutFragment) return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    if (target.startsWith('https://evil.test/')) return route.fulfill({ status: 200, contentType: 'text/html', body: FRAME_HTML });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto(url);
  return page;
}

/** Evaluates `source` (wrapped in parentheses, like the service may do) and calls it with the element behind `selector`. */
async function call(scope: Page | Frame, source: string, selector?: string): Promise<unknown> {
  const fn = await scope.evaluateHandle(`(${source})`);
  if (selector === undefined) return fn.evaluate((f) => (f as () => unknown)());
  const element = await scope.locator(selector).elementHandle();
  return fn.evaluate((f, el) => (f as (target: unknown) => unknown)(el), element);
}

function parse(value: unknown): Record<string, unknown> {
  expect(typeof value).toBe('string');
  return JSON.parse(value as string) as Record<string, unknown>;
}

const FORM = `<!doctype html><title>Login page</title>
  <input id="u" type="text" autocomplete="username">
  <input id="p" type="password" autocomplete="current-password">
  <input id="otp" type="text" autocomplete="one-time-code">
  <input id="ro" type="text" readonly>
  <input id="file" type="file">
  <textarea id="ta"></textarea>
  <div id="ce" contenteditable="true">x</div>
  <button id="b">Go</button>`;

describe('page functions in a real browser: field probe', () => {
  it('describes password, one-time-code and ordinary fields (and the document that owns them)', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    expect(parse(await call(page, FIELD_PROBE_FUNCTION, '#p'))).toEqual({
      ok: true,
      url: 'https://acme.test/login',
      origin: 'https://acme.test',
      tag: 'INPUT',
      type: 'password',
      isPassword: true,
      sensitive: true,
      editable: true,
    });
    expect(parse(await call(page, FIELD_PROBE_FUNCTION, '#otp'))).toMatchObject({ isPassword: false, sensitive: true, editable: true });
    expect(parse(await call(page, FIELD_PROBE_FUNCTION, '#u'))).toMatchObject({ isPassword: false, sensitive: false, editable: true });
    for (const [selector, editable] of [['#ta', true], ['#ce', true], ['#ro', false], ['#file', false], ['#b', false]] as const) {
      expect(parse(await call(page, FIELD_PROBE_FUNCTION, selector)), selector).toMatchObject({ editable });
    }
    await page.close();
  });

  it('reports the document of an element inside an iframe, not the page that embeds it', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(`${FORM}<iframe src="https://evil.test/frame" width="200" height="60"></iframe>`);
    const frame = await (await page.locator('iframe').elementHandle())?.contentFrame();
    if (!frame) throw new Error('no frame');
    expect(parse(await call(frame, FIELD_PROBE_FUNCTION, '#card'))).toMatchObject({
      ok: true,
      url: 'https://evil.test/frame',
      origin: 'https://evil.test',
      isPassword: true,
    });
    await page.close();
  });

  it('reads the address and title of the page', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    expect(parse(await call(page, PAGE_INFO_FUNCTION))).toEqual({ url: 'https://acme.test/login', title: 'Login page' });
    await page.close();
  });
});

describe('page functions in a real browser: tagging the focused element', () => {
  it('tags and describes the focused field, pierces open shadow roots, refuses frames and reports no focus', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(
      `${FORM}<div id="host"></div><iframe src="https://evil.test/frame" width="200" height="60"></iframe>
       <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input id="inner" type="password">';</script>`,
    );
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(parse(await call(page, activeTagFunction('n1')))).toEqual({ ok: false, reason: 'none' });

    await page.focus('#p');
    expect(parse(await call(page, activeTagFunction('n2')))).toMatchObject({ ok: true, tag: 'INPUT', type: 'password', isPassword: true, sensitive: true, editable: true });
    expect(await page.locator(tagSelector('n2')).count()).toBe(1);
    expect(await page.locator('#p').getAttribute(FILL_ATTRIBUTE)).toBe('n2');

    await page.evaluate(() => (document.getElementById('host')?.shadowRoot?.getElementById('inner') as HTMLElement).focus());
    expect(parse(await call(page, activeTagFunction('n3')))).toMatchObject({ ok: true, tag: 'INPUT', type: 'password' });

    await page.frameLocator('iframe').locator('#card').focus();
    expect(parse(await call(page, activeTagFunction('n4')))).toEqual({ ok: false, reason: 'frame' });
    await page.close();
  });

  it('untag removes the tag and can mark the field as holding a secret, which later probes report as sensitive', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    await page.focus('#u');
    await call(page, activeTagFunction('n5'));
    expect(await page.locator(tagSelector('n5')).count()).toBe(1);
    expect(await call(page, untagFunction(true), tagSelector('n5'))).toBe('ok');
    expect(await page.locator(tagSelector('n5')).count()).toBe(0);
    expect(parse(await call(page, FIELD_PROBE_FUNCTION, '#u'))).toMatchObject({ sensitive: true });

    await page.focus('#ta');
    await call(page, activeTagFunction('n6'));
    await call(page, untagFunction(false), tagSelector('n6'));
    expect(parse(await call(page, FIELD_PROBE_FUNCTION, '#ta'))).toMatchObject({ sensitive: false });
    expect(await call(page, MARK_SECRET_FUNCTION, '#ro')).toBe('ok');
    expect(parse(await call(page, FIELD_PROBE_FUNCTION, '#ro'))).toMatchObject({ sensitive: true });
    await page.close();
  });

  it('literal echo tells whether a field still holds exactly the secret NAME', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    await page.fill('#u', 'acme-username');
    expect(parse(await call(page, literalEchoFunction('acme-username'), '#u'))).toEqual({ literal: true });
    expect(parse(await call(page, literalEchoFunction('other-name'), '#u'))).toEqual({ literal: false });
    await page.fill('#u', 'substituted-value');
    expect(parse(await call(page, literalEchoFunction('acme-username'), '#u'))).toEqual({ literal: false });
    // A name with quotes cannot break out of the string literal.
    expect(parse(await call(page, literalEchoFunction('a"); alert(1); ("'), '#u'))).toEqual({ literal: false });
    await page.close();
  });
});

describe('page functions in a real browser: extract', () => {
  const ARTICLE = `<!doctype html><title>Article</title><body>
    <h1>Headline</h1>
    <p>First paragraph with <a href="https://example.com/a">a link</a>.</p>
    <input id="secret" type="text" value="typed-secret-value">
    <div id="main"><p>Scoped text</p><a href="/rel">Relative</a></div>
    <a href="#top">Top</a><a href="javascript:void(0)">Bad</a>`;

  it('reads innerText (never input values) and the links, skipping anchors and non-web schemes', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(ARTICLE);
    const result = parse(await call(page, extractFunction({ maxChars: 10_000, maxLinks: 50 })));
    expect(result).toMatchObject({ url: 'https://acme.test/login', title: 'Article', truncated: false });
    expect(String(result['text'])).toContain('Headline');
    expect(String(result['text'])).not.toContain('typed-secret-value');
    expect(result['links']).toEqual([
      { text: 'a link', href: 'https://example.com/a' },
      { text: 'Relative', href: 'https://acme.test/rel' },
    ]);
    await page.close();
  });

  it('scopes to a selector, reports a missing element and truncates', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(ARTICLE);
    const scoped = parse(await call(page, extractFunction({ selector: '#main', maxChars: 10_000, maxLinks: 50 })));
    expect(String(scoped['text'])).toContain('Scoped text');
    expect(String(scoped['text'])).not.toContain('Headline');
    expect(scoped['links']).toEqual([{ text: 'Relative', href: 'https://acme.test/rel' }]);
    expect(parse(await call(page, extractFunction({ selector: '#nope', maxChars: 100, maxLinks: 5 })))).toMatchObject({ missing: true });
    const cut = parse(await call(page, extractFunction({ maxChars: 5, maxLinks: 1 })));
    expect(cut['truncated']).toBe(true);
    expect(String(cut['text']).length).toBe(10);
    expect(cut['links']).toHaveLength(1);
    // A selector with quotes is data, not code.
    expect(parse(await call(page, extractFunction({ selector: '"); alert(1); ("', maxChars: 100, maxLinks: 5 })))).toMatchObject({ error: true });
    await page.close();
  });
});
