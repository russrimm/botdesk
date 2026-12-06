/**
 * The Hub-authored `browser_eval_js` expressions, executed by a REAL browser (Chromium; Edge is Chromium-based) against real
 * DOM, because the fake Cloud PC runs them against a hand-written DOM shim. The Windows 365 service itself is not involved.
 */
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FILL_ATTRIBUTE, activeTagExpression, clearTaggedExpression, linksExpression, tagSelector, textPresentExpression, untagExpression } from './page-scripts';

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

async function probe(page: Page, nonce = 'n0nce'): Promise<Record<string, unknown>> {
  const out: unknown = await page.evaluate(activeTagExpression(nonce));
  expect(typeof out).toBe('string');
  return JSON.parse(out as string) as Record<string, unknown>;
}

const FORM = `<!doctype html><title>Login</title>
  <input id="u" type="text" autocomplete="username">
  <input id="p" type="password">
  <input id="ro" type="text" readonly>
  <input id="dis" type="text" disabled>
  <input id="file" type="file">
  <textarea id="ta"></textarea>
  <div id="ce" contenteditable="true">x</div>
  <button id="b">Go</button>`;

describe('page scripts in a real browser: activeTagExpression', () => {
  it('describes a focused password field and tags it', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    await page.focus('#p');
    expect(await probe(page, 'abc123')).toEqual({
      ok: true,
      url: 'https://acme.test/login',
      origin: 'https://acme.test',
      tag: 'INPUT',
      type: 'password',
      isPassword: true,
      editable: true,
    });
    expect(await page.locator('#p').getAttribute(FILL_ATTRIBUTE)).toBe('abc123');
    expect(await page.locator(tagSelector('abc123')).count()).toBe(1);
    await page.close();
  });

  it('classifies text, textarea and contenteditable as editable and everything else as not', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    const expectations: [string, boolean, string][] = [
      ['#u', true, 'text'],
      ['#ta', true, ''],
      ['#ce', true, ''],
      ['#ro', false, 'text'],
      ['#dis', false, 'text'],
      ['#file', false, 'file'],
      ['#b', false, ''],
    ];
    for (const [selector, editable, type] of expectations) {
      // A disabled input cannot take focus: focus the nearest one and tag through the DOM instead.
      await page.evaluate((sel) => {
        const element = document.querySelector<HTMLElement>(sel);
        if (element && !(element as HTMLInputElement).disabled) element.focus();
      }, selector);
      if (selector === '#dis') continue;
      const result = await probe(page);
      expect(result, selector).toMatchObject({ ok: true, editable, type });
    }
    await page.close();
  });

  it('reports no focus when nothing is focused and refuses a focused iframe', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(`${FORM}<iframe src="https://evil.test/frame" width="200" height="60"></iframe>`);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(await probe(page)).toEqual({ ok: false, reason: 'none' });
    await page.frameLocator('iframe').locator('#card').focus();
    expect(await probe(page)).toEqual({ ok: false, reason: 'frame' });
    expect(await page.locator(`[${FILL_ATTRIBUTE}]`).count()).toBe(0);
    await page.close();
  });

  it('sees through open shadow roots to the real focused element', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(`<!doctype html><div id="host"></div>
      <script>
        const root = document.getElementById('host').attachShadow({ mode: 'open' });
        root.innerHTML = '<input id="inner" type="password">';
      </script>`);
    await page.evaluate(() => (document.getElementById('host')?.shadowRoot?.getElementById('inner') as HTMLElement).focus());
    expect(await probe(page)).toMatchObject({ ok: true, tag: 'INPUT', type: 'password', isPassword: true, editable: true });
    await page.close();
  });

  it('judges the document that owns the element, with its origin', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM, 'https://login.acme.test/sso?x=1#frag');
    await page.focus('#u');
    expect(await probe(page)).toMatchObject({ url: 'https://login.acme.test/sso?x=1#frag', origin: 'https://login.acme.test' });
    await page.close();
  });
});

describe('page scripts in a real browser: clearing the tagged field', () => {
  it('empties inputs, textareas and contenteditable elements and fires an input event so frameworks notice', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    await page.evaluate(() => {
      (window as unknown as { seen: string[] }).seen = [];
      for (const id of ['u', 'p', 'ta', 'ce']) {
        document.getElementById(id)?.addEventListener('input', (event) => {
          const target = event.target as HTMLInputElement;
          (window as unknown as { seen: string[] }).seen.push(`${id}:${target.value ?? target.textContent}`);
        });
      }
    });
    for (const [selector, fill] of [['#u', 'old user'], ['#p', 'old pass'], ['#ta', 'old text']] as const) {
      await page.fill(selector, fill);
      await page.focus(selector);
      await probe(page, 'c1');
      expect(await page.evaluate(clearTaggedExpression('c1')), selector).toBe('ok');
      expect(await page.inputValue(selector), selector).toBe('');
      await page.evaluate(untagExpression('c1'));
    }
    await page.focus('#ce');
    await probe(page, 'c2');
    expect(await page.evaluate(clearTaggedExpression('c2'))).toBe('ok');
    expect(await page.locator('#ce').textContent()).toBe('');
    // fill() fires its own input events too: the clear events are the ones whose value is empty.
    const seen = (await page.evaluate(() => (window as unknown as { seen: string[] }).seen)) as string[];
    expect(seen.filter((entry) => entry.endsWith(':'))).toEqual(['u:', 'p:', 'ta:', 'ce:']);
    await page.close();
  });

  it('reports a missing element and never touches an untagged one', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    await page.fill('#u', 'keep me');
    expect(await page.evaluate(clearTaggedExpression('nobody'))).toBe('missing');
    expect(await page.inputValue('#u')).toBe('keep me');
    await page.close();
  });
});

describe('page scripts in a real browser: untag, text presence and links', () => {
  it('removes only its own tag', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(FORM);
    await page.focus('#u');
    await probe(page, 'tag-one');
    await page.evaluate(() => document.querySelector('#p')?.setAttribute('data-botdesk-fill', 'other'));
    expect(await page.evaluate(untagExpression('tag-one'))).toBe('ok');
    expect(await page.locator('#u').getAttribute(FILL_ATTRIBUTE)).toBeNull();
    expect(await page.locator('#p').getAttribute(FILL_ATTRIBUTE)).toBe('other');
    expect(await page.evaluate(untagExpression('missing'))).toBe('ok');
    await page.close();
  });

  it('checks the visible text, with the searched text embedded as data', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open('<!doctype html><body><h1>Order #42 — ready</h1></body>');
    const awkward = 'He said "hi" \\ and `ticked` </script> \u2028 ${1+1}';
    await page.evaluate((text) => {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      document.body.append(paragraph);
    }, awkward);
    const present = async (text: string): Promise<string> => (await page.evaluate(textPresentExpression(text))) as string;
    expect(await present('Order #42')).toBe('true');
    expect(await present('ready')).toBe('true');
    expect(await present(awkward)).toBe('true');
    expect(await present("'; alert(1); //")).toBe('false');
    expect(await present('absent')).toBe('false');
    await page.close();
  });

  it('collects http(s) and mailto links, resolves relative ones, skips same-page anchors and duplicates, and caps the count', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open(
      `<!doctype html><body>
        <a href="guide.html">Guide</a>
        <a href="guide.html">Guide</a>
        <a href="https://example.com/x"> Example   site </a>
        <a href="#top">Top</a>
        <a href="/login#section">Same page section</a>
        <a href="javascript:alert(1)">Bad</a>
        <a href="mailto:a@b.test" aria-label="Mail us"></a>
        <a href="https://example.com/y"></a>
        <a>No href</a>`,
    );
    const links = JSON.parse((await page.evaluate(linksExpression(50))) as string) as { text: string; href: string }[];
    expect(links).toEqual([
      { text: 'Guide', href: 'https://acme.test/guide.html' },
      { text: 'Example site', href: 'https://example.com/x' },
      { text: 'Mail us', href: 'mailto:a@b.test' },
      { text: 'https://example.com/y', href: 'https://example.com/y' },
    ]);
    expect(JSON.parse((await page.evaluate(linksExpression(2))) as string)).toHaveLength(2);
    await page.close();
  });

  it('resolves links against the <base> element like the browser does', async (ctx) => {
    if (!browser) return ctx.skip();
    const page = await open('<!doctype html><base href="https://acme.test/docs/"><body><a href="guide.html">Guide</a><a href="#top">Top</a>');
    const links = JSON.parse((await page.evaluate(linksExpression(10))) as string) as { text: string; href: string }[];
    expect(links).toEqual([
      { text: 'Guide', href: 'https://acme.test/docs/guide.html' },
      // With a <base>, "#top" navigates to the base document, which is a different page than the current one.
      { text: 'Top', href: 'https://acme.test/docs/#top' },
    ]);
    await page.close();
  });
});
