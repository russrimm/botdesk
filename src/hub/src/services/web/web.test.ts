import dns from 'node:dns';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NETWORK_POLICY } from '@botdesk/shared';
import { NetworkPolicyEnforcer } from '@botdesk/computer-core';
import { AbortedError } from '../../util/async';
import { createTestHub, makeRun, type TestHub } from '../../test-harness';
import { safeFetch } from './fetch';
import { DuckDuckGoProvider, parseDuckDuckGoHtml, unwrapDuckDuckGoLink, type SearchProvider } from './search';
import { WebServiceImpl, fallbackExtract } from './service';

const PAGE = `<!doctype html><html><head><title>Acme Weekly</title></head><body>
<nav><a href="/nav">Navigation</a></nav>
<main><h1>Weekly report</h1>
<p>Revenue grew twelve percent over the previous quarter, driven mostly by the new subscription plan.</p>
<p>See the <a href="/next">next page</a> for the regional breakdown.</p>
<script>window.__secret = 'should-not-appear';</script></main></body></html>`;

let server: http.Server;
let port: number;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname;
    const redirect = (location: string): void => {
      res.statusCode = 302;
      res.setHeader('location', location);
      res.end();
    };
    switch (path) {
      case '/page':
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(PAGE);
        return;
      case '/text':
        res.setHeader('content-type', 'text/plain');
        res.end('just some plain text');
        return;
      case '/json':
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
        return;
      case '/binary':
        res.setHeader('content-type', 'application/octet-stream');
        res.end(Buffer.from([0, 1, 2, 3]));
        return;
      case '/big':
        res.setHeader('content-type', 'text/plain');
        res.end(Buffer.alloc(3 * 1024 * 1024, 97));
        return;
      case '/gzip':
        res.setHeader('content-type', 'text/plain');
        res.setHeader('content-encoding', 'gzip');
        res.end(zlib.gzipSync('compressed hello'));
        return;
      case '/slow':
        return; // never answers
      case '/to-page':
        redirect('/page');
        return;
      case '/to-localhost':
        redirect(`http://localhost:${port}/page`);
        return;
      case '/to-metadata':
        redirect('http://169.254.169.254/latest/meta-data/');
        return;
      case '/to-file':
        redirect('file:///etc/passwd');
        return;
      case '/loop':
        redirect('/loop');
        return;
      default:
        res.statusCode = 404;
        res.setHeader('content-type', 'text/plain');
        res.end('nope');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('web port: fetchReadable', () => {
  let th: TestHub;
  afterEach(async () => {
    await th.close();
  });
  const open = async (env: Record<string, string> = { COMPUTER_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }) => {
    th = await createTestHub({ env });
    const user = await th.user();
    const bot = await th.createBot('Ada');
    return { ctx: makeRun(user.id, bot.id), user };
  };

  it('returns readable Markdown, the title and absolute links; scripts and navigation chrome stay out', async () => {
    const { ctx } = await open();
    const page = await th.s.web.fetchReadable(ctx, `${base}/page`);
    expect(page).toMatchObject({ url: `${base}/page`, finalUrl: `${base}/page`, title: 'Acme Weekly', status: 200, truncated: false });
    expect(page.markdown).toContain('Weekly report');
    expect(page.markdown).toContain('Revenue grew twelve percent');
    expect(page.markdown).not.toContain('should-not-appear');
    expect(page.links).toContainEqual({ text: 'next page', href: `${base}/next` });
  });

  it('reads plain text and JSON, follows same-site redirects, decodes gzip, and cuts at maxChars', async () => {
    const { ctx } = await open();
    expect((await th.s.web.fetchReadable(ctx, `${base}/text`)).markdown).toBe('just some plain text');
    expect((await th.s.web.fetchReadable(ctx, `${base}/json`)).markdown).toBe('{"ok":true}');
    expect((await th.s.web.fetchReadable(ctx, `${base}/gzip`)).markdown).toBe('compressed hello');
    const redirected = await th.s.web.fetchReadable(ctx, `${base}/to-page`);
    expect(redirected).toMatchObject({ url: `${base}/to-page`, finalUrl: `${base}/page` });
    const big = await th.s.web.fetchReadable(ctx, `${base}/big`, { maxChars: 1000 });
    expect(big.markdown).toHaveLength(1000);
    expect(big.truncated).toBe(true);
    const huge = await th.s.web.fetchReadable(ctx, `${base}/big`);
    expect(huge.markdown.length).toBeLessThanOrEqual(12_000);
  });

  it('refuses types it cannot read as text, and reports error pages with their status', async () => {
    const { ctx } = await open();
    await expect(th.s.web.fetchReadable(ctx, `${base}/binary`)).rejects.toMatchObject({ code: 'bad_request', status: 415 });
    expect(await th.s.web.fetchReadable(ctx, `${base}/missing`)).toMatchObject({ status: 404, markdown: 'nope' });
  });

  it('blocks loopback, private, link-local and metadata addresses by default', async () => {
    const { ctx } = await open({});
    const blocked = [
      `${base}/page`,
      `http://localhost:${port}/page`,
      `http://[::1]:${port}/page`,
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
      'http://192.168.1.1/admin',
      'http://172.16.0.9/',
      'http://0.0.0.0/',
      'http://[::ffff:127.0.0.1]/',
      'http://2130706433/', // 127.0.0.1 written as a decimal integer
      'http://metadata.google.internal/computeMetadata/v1/',
    ];
    for (const url of blocked) {
      await expect(th.s.web.fetchReadable(ctx, url), url).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    }
  });

  it('allows only http(s) without embedded credentials, and rejects junk addresses', async () => {
    const { ctx } = await open();
    for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'javascript:alert(1)', 'data:text/html,hi', 'http://user:pw@example.com/']) {
      await expect(th.s.web.fetchReadable(ctx, url), url).rejects.toMatchObject({ code: 'policy_denied' });
    }
    await expect(th.s.web.fetchReadable(ctx, 'not a url')).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('re-validates every redirect hop against the policy', async () => {
    const { ctx } = await open(); // 127.0.0.1 is exempt, localhost and the metadata address are not
    await expect(th.s.web.fetchReadable(ctx, `${base}/to-localhost`)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(th.s.web.fetchReadable(ctx, `${base}/to-metadata`)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(th.s.web.fetchReadable(ctx, `${base}/to-file`)).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(th.s.web.fetchReadable(ctx, `${base}/loop`)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('redirected too many times') });
  });

  it('honors the user\'s own network policy (allowlist and blocklist) on top of the private-range block', async () => {
    const { ctx } = await open();
    const only = await th.api('PATCH', '/api/settings', { networkPolicy: { mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true } });
    expect(only.status).toBe(200);
    await expect(th.s.web.fetchReadable(ctx, `${base}/page`)).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringContaining('allowlist') });
    await th.api('PATCH', '/api/settings', { networkPolicy: { mode: 'allow-except', hosts: ['127.0.0.1'], blockPrivateRanges: true } });
    await expect(th.s.web.fetchReadable(ctx, `${base}/page`)).rejects.toMatchObject({ code: 'policy_denied', message: expect.stringContaining('blocklist') });
    await th.api('PATCH', '/api/settings', { networkPolicy: { mode: 'allow-all', hosts: [], blockPrivateRanges: true } });
    expect((await th.s.web.fetchReadable(ctx, `${base}/page`)).status).toBe(200);
  });

  it('stops when the run is stopped', async () => {
    const { user } = await open();
    const bot = await th.createBot('Bob');
    const ctx = makeRun(user.id, bot.id);
    const pending = th.s.web.fetchReadable(ctx, `${base}/slow`);
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    setTimeout(() => ctx.abort(), 100);
    expect(await outcome).toBeInstanceOf(AbortedError);
  });
});

describe('safeFetch', () => {
  const enforcer = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { allowPrivateHosts: ['127.0.0.1'] });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives up on slow servers', async () => {
    await expect(safeFetch(`${base}/slow`, { enforcer, timeoutMs: 150 })).rejects.toMatchObject({ status: 504 });
  });

  it('cuts the body at maxBytes and says so', async () => {
    const result = await safeFetch(`${base}/big`, { enforcer, maxBytes: 4096 });
    expect(result.truncated).toBe(true);
    expect(result.body.length).toBe(4096);
  });

  it('refuses a name that resolves to a private address at connect time (DNS rebinding)', async () => {
    // The pre-check sees a public address; the connection-time lookup then sees the rebound, private one.
    const publicFirst = new NetworkPolicyEnforcer(DEFAULT_NETWORK_POLICY, { resolve: async () => ['93.184.216.34'] });
    vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _options: unknown, callback: (...args: unknown[]) => void) => {
      callback(null, [{ address: '127.0.0.1', family: 4 }]);
    }) as never);
    await expect(safeFetch(`http://rebind.example:${port}/page`, { enforcer: publicFirst })).rejects.toMatchObject({
      code: 'policy_denied',
      message: expect.stringContaining('private network address'),
    });
  });
});

describe('web search', () => {
  const result = (n: number) => ({ title: `Result ${n}`, url: `https://example.com/${n}`, snippet: `Snippet ${n}` });
  let th: TestHub;
  afterEach(async () => {
    await th.close();
  });

  it('is not offered in test mode or with WEB_SEARCH=none', async () => {
    th = await createTestHub();
    expect(th.s.web.search).toBeUndefined();
    await th.close();
    th = await createTestHub({ env: { WEB_SEARCH: 'none' }, overrides: { testMode: false } });
    expect(th.s.web.search).toBeUndefined();
  });

  it('uses the provider: clamps the limit, rate-limits per user, and maps failures', async () => {
    th = await createTestHub();
    const user = await th.user();
    const bot = await th.createBot('Ada');
    const calls: { query: string; limit: number }[] = [];
    const provider: SearchProvider = {
      name: 'fake',
      async search(query, limit) {
        calls.push({ query, limit });
        if (query === 'boom') throw new Error('upstream exploded');
        return [result(1), result(2)];
      },
    };
    const web = new WebServiceImpl(th.hub, { searchProvider: provider });
    const ctx = makeRun(user.id, bot.id);
    expect(await web.search?.(ctx, 'weather', { limit: 50 })).toHaveLength(2);
    expect(await web.search?.(ctx, 'weather')).toHaveLength(2);
    expect(await web.search?.(ctx, 'weather', { limit: 0 })).toHaveLength(2);
    expect(calls.map((c) => c.limit)).toEqual([10, 6, 1]);
    await expect(web.search?.(ctx, 'boom')).rejects.toMatchObject({ code: 'internal', status: 502 });
    for (let i = 0; i < 16; i++) await web.search?.(ctx, 'again');
    await expect(web.search?.(ctx, 'one more')).rejects.toMatchObject({ code: 'rate_limited' });
    // Another user is not affected.
    const other = await th.user('mallory');
    const otherBot = await th.createBot('Mal', 'mallory');
    await expect(web.search?.(makeRun(other.id, otherBot.id), 'weather')).resolves.toHaveLength(2);
  });
});

describe('DuckDuckGo result parsing', () => {
  const HTML = `<html><body><div class="results">
  <div class="result results_links web-result"><div class="result__body">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1%26y%3D2&amp;rut=abc">Example <b>Alpha</b> &amp; Co</a></h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=abc">The <b>first</b> result &amp; its snippet&hellip;</a>
  </div></div>
  <div class="result result--ad"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/y.js?ad_domain=shop.example&amp;u3=zzz">Buy things now</a></h2>
    <a class="result__snippet" href="//duckduckgo.com/y.js?ad_domain=shop.example">Sponsored</a></div>
  <div class="result"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">Evil</a></h2></div>
  <div class="result"><h2 class="result__title"><a class="result__a" href="https://direct.example.org/page">Direct link</a></h2>
    <a class="result__snippet">Direct snippet</a></div>
  <div class="result"><h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fz">Third</a></h2></div>
  </div></body></html>`;

  it('extracts title, target URL and snippet, skipping ads and non-http targets', () => {
    expect(parseDuckDuckGoHtml(HTML, 10)).toEqual([
      { title: 'Example Alpha & Co', url: 'https://example.com/a?x=1&y=2', snippet: 'The first result & its snippet…' },
      { title: 'Direct link', url: 'https://direct.example.org/page', snippet: 'Direct snippet' },
      { title: 'Third', url: 'https://example.net/z', snippet: '' },
    ]);
    expect(parseDuckDuckGoHtml(HTML, 2)).toHaveLength(2);
    expect(parseDuckDuckGoHtml('<html><body>nothing here</body></html>', 5)).toEqual([]);
  });

  it('unwraps redirect links and drops everything else', () => {
    expect(unwrapDuckDuckGoLink('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F')).toBe('https://example.com/');
    expect(unwrapDuckDuckGoLink('https://duckduckgo.com/y.js?ad_domain=x')).toBeNull();
    expect(unwrapDuckDuckGoLink('//duckduckgo.com/l/?uddg=ftp%3A%2F%2Fexample.com')).toBeNull();
    expect(unwrapDuckDuckGoLink('//duckduckgo.com/about')).toBeNull();
    expect(unwrapDuckDuckGoLink('javascript:alert(1)')).toBeNull();
  });

  it('asks the HTML endpoint with an encoded query and fails clearly on error statuses', async () => {
    const urls: string[] = [];
    const ok = new DuckDuckGoProvider(async (url) => {
      urls.push(url);
      return { status: 200, html: HTML };
    });
    expect(await ok.search('cats & dogs?', 2)).toHaveLength(2);
    expect(urls).toEqual(['https://html.duckduckgo.com/html/?q=cats%20%26%20dogs%3F']);
    const down = new DuckDuckGoProvider(async () => ({ status: 503, html: '' }));
    await expect(down.search('x', 3)).rejects.toThrow('503');
  });
});

describe('fallbackExtract (no jsdom in the deployment)', () => {
  it('produces text, a title and absolute links without scripts or styles', () => {
    const page = fallbackExtract(
      '<html><head><title>T &amp; T</title><style>p{}</style></head><body><h1>Head</h1><p>One<br>Two</p><script>bad()</script><a href="/x">Go</a></body></html>',
      'https://example.com/dir/',
      1000,
    );
    expect(page.title).toBe('T & T');
    expect(page.markdown).toContain('Head');
    expect(page.markdown).toContain('One\nTwo');
    expect(page.markdown).not.toContain('bad()');
    expect(page.markdown).not.toContain('p{}');
    expect(page.links).toEqual([{ text: 'Go', href: 'https://example.com/x' }]);
    expect(fallbackExtract('<p>' + 'x'.repeat(50) + '</p>', 'https://e.test/', 10)).toMatchObject({ truncated: true });
  });
});
