import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHub, type TestHub } from './test-harness';

describe('serving the web app', () => {
  let dist: string;
  let th: TestHub;

  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), 'botdesk-web-'));
    await mkdir(join(dist, 'assets'));
    await writeFile(join(dist, 'index.html'), '<!doctype html><title>BotDesk</title><div id="app"></div>');
    await writeFile(join(dist, 'sw.js'), 'self.addEventListener("fetch", () => {});');
    await writeFile(join(dist, 'manifest.webmanifest'), '{"name":"BotDesk"}');
    await writeFile(join(dist, 'assets', 'index-abc123.js'), 'console.log("app");');
    th = await createTestHub({ env: { WEB_DIST: dist } });
  });
  afterAll(async () => {
    await th.close();
    await rm(dist, { recursive: true, force: true });
  });

  const get = (url: string, method: 'GET' | 'POST' = 'GET') => th.app.inject({ method, url });

  it('serves the entry points with no-cache so a new deployment is picked up at once', async () => {
    for (const url of ['/', '/index.html', '/sw.js', '/manifest.webmanifest']) {
      const res = await get(url);
      expect([url, res.statusCode, res.headers['cache-control']]).toEqual([url, 200, 'no-cache']);
    }
    expect((await get('/')).headers['content-type']).toMatch(/^text\/html/);
    expect((await get('/')).body).toContain('<title>BotDesk</title>');
  });

  it('never lets the app or the API be framed or sniffed, but leaves a route\'s own policy alone', async () => {
    for (const url of ['/', '/assets/index-abc123.js', '/api/health', '/api/me', '/api/nope']) {
      const { headers } = await get(url);
      expect([url, headers['x-frame-options'], headers['x-content-type-options'], headers['content-security-policy'], headers['referrer-policy']]).toEqual([
        url,
        'DENY',
        'nosniff',
        "frame-ancestors 'none'",
        'same-origin',
      ]);
    }
    const bot = await th.createBot('Ada');
    const sent = await th.api('POST', `/api/bots/${bot.id}/messages`, {
      text: 'a file',
      attachments: [{ name: 'a.txt', mime: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') }],
    });
    const file = await get(sent.json.message.parts.find((p: { type: string }) => p.type === 'attachment').url);
    expect(file.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(file.headers['x-frame-options']).toBe('DENY');
    await th.idle();
  });

  it('caches hashed build output for a year', async () => {
    const res = await get('/assets/index-abc123.js');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('falls back to the app for other page loads but answers JSON 404 for backend paths', async () => {
    const page = await get('/some/deep/route');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<div id="app">');
    for (const url of ['/api/nope', '/files/nope', '/hooks/nope', '/ws/nope']) {
      const res = await get(url);
      expect([url, res.statusCode]).toEqual([url, 404]);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.json()).toMatchObject({ error: { code: 'not_found' } });
    }
    expect((await get('/', 'POST')).statusCode).toBe(404);
  });

  it('does not let the app shell shadow the API, and refuses path traversal', async () => {
    expect((await get('/api/health')).json()).toMatchObject({ status: 'ok' });
    for (const url of ['/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/assets/..%5c..%5cindex.html']) {
      const res = await get(url);
      expect(res.body, url).not.toContain('"name": "@botdesk');
      expect(res.statusCode === 400 || res.statusCode === 404 || res.body.includes('<div id="app">'), url).toBe(true);
    }
  });
});

describe('without a built web app', () => {
  it('answers JSON 404 everywhere else', async () => {
    const th = await createTestHub({ env: { WEB_DIST: join(tmpdir(), 'botdesk-no-such-dist') } });
    try {
      const res = await th.app.inject({ method: 'GET', url: '/' });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    } finally {
      await th.close();
    }
  });
});
