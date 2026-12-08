import { gunzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Secret } from '@botdesk/shared';
import { FakeComputer, fakeImageLabel } from '@botdesk/computer-core/testing';
import { loadConfig } from './config';
import { FakeDesktopDriver } from './desktop/fake-driver';
import { createHost } from './host';
import type { LinuxDesktopComputer } from './linux-desktop-computer';
import { createComputerServer } from './server';
import { dirEnv, makeTempDir, removeDir } from './test-support';

const SECRET = 'S3cr3t-Value-Do-Not-Log-12345';
const TOKEN = 'test-token-not-a-real-secret';

interface Harness {
  app: FastifyInstance;
  computer: LinuxDesktopComputer;
  browser: FakeComputer;
  driver: FakeDesktopDriver;
  logs: string[];
  dir: string;
  close(): Promise<void>;
}

async function makeServer(options: { token?: string | null } = {}): Promise<Harness> {
  const dir = await makeTempDir('srv-');
  const token = options.token === null ? undefined : (options.token ?? TOKEN);
  const config = loadConfig({ ...dirEnv(dir), COMPUTER_PORT: '0', COMPUTER_HOST: '127.0.0.1', DESKTOP_ENABLED: '1', ...(token ? { COMPUTER_TOKEN: token } : {}) });
  const browser = new FakeComputer({ id: 'fake-browser', startUrl: 'https://example.com/login', backend: 'local-chromium' });
  const driver = new FakeDesktopDriver({ title: 'Fake desktop' });
  const computer = createHost(config, { browser, desktopDriver: driver, desktopSettleMs: 0 });
  const logs: string[] = [];
  const app = await createComputerServer({ computer, token, logger: { level: 'trace', stream: { write: (line: string) => void logs.push(line) } } as never });
  await app.ready();
  return {
    app,
    computer,
    browser,
    driver,
    logs,
    dir,
    close: async () => {
      await app.close();
      await computer.dispose();
      await removeDir(dir);
    },
  };
}

const auth = { authorization: `Bearer ${TOKEN}` };
const json = { ...auth, 'content-type': 'application/json' };

describe('computer-server routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeServer();
  });
  afterEach(async () => {
    await h.close();
  });

  // Responses have many shapes; tests read them structurally.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Answer = { status: number; body: any; headers: Record<string, unknown> };
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = auth): Promise<Answer> => {
    const withType = body === undefined ? headers : { 'content-type': 'application/json', ...headers };
    const response = await h.app.inject({ method, url, headers: withType, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
    let parsed: unknown;
    try {
      parsed = response.json();
    } catch {
      parsed = response.body;
    }
    return { status: response.statusCode, body: parsed, headers: response.headers };
  };

  describe('authentication', () => {
    it('keeps /health open and protects everything else', async () => {
      expect((await call('GET', '/health', undefined, {})).body).toEqual({ status: 'ok', protocol: 1 });
      const denied = await call('GET', '/v1/status', undefined, {});
      expect(denied.status).toBe(401);
      expect(denied.body).toEqual({ error: { code: 'unauthorized', message: 'A valid computer token is required.' } });
      expect(denied.headers['www-authenticate']).toBe('Bearer');
      expect((await call('GET', '/v1/status', undefined, { authorization: 'Bearer wrong' })).status).toBe(401);
      expect((await call('GET', '/v1/status', undefined, { authorization: 'Basic abc' })).status).toBe(401);
      expect((await call('GET', '/v1/status', undefined, auth)).status).toBe(200);
      expect((await call('GET', '/v1/status', undefined, { 'x-computer-token': TOKEN })).status).toBe(200);
      expect((await call('GET', '/v1/status', undefined, { authorization: 'Bearer entra-token', 'x-computer-token': TOKEN })).status).toBe(200);
      expect((await call('POST', '/v1/exec', { command: 'echo hi' }, {})).status).toBe(401);
    });

    it('answers unknown routes in the error format, after authentication', async () => {
      expect((await call('GET', '/nope', undefined, {})).status).toBe(401);
      expect(await call('GET', '/nope', undefined, auth)).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
    });

    it('is open when no token is configured (the platform authenticates)', async () => {
      const open = await makeServer({ token: null });
      try {
        const response = await open.app.inject({ method: 'GET', url: '/v1/status' });
        expect(response.statusCode).toBe(200);
      } finally {
        await open.close();
      }
    });
  });

  describe('status and errors', () => {
    it('reports capabilities, the desktop and the protocol version', async () => {
      const before = (await call('GET', '/v1/status')).body;
      expect(before.browser).toEqual({ running: false, headless: false }); // the browser starts with the first screen or /v1/start
      const { body } = await call('POST', '/v1/start');
      expect(body).toMatchObject({
        protocol: 1,
        state: 'running',
        screens: 0,
        capabilities: { pixel: true, semantic: true, shell: true, files: true, desktopApps: true, multiScreen: true, frameStreaming: 'push', takeover: 'forward-input', state: 'persistent', serverSideSecrets: false },
        desktop: { available: true, driver: 'fake', width: 1280, height: 800, open: false },
        browser: { running: true, headless: false },
      });
      expect(typeof body.uptimeMs).toBe('number');
      expect((await call('POST', '/v1/stop')).body).toMatchObject({ state: 'stopped', browser: { running: false } });
    });

    it('maps bad requests to the error shape without echoing any part of the body', async () => {
      const badJson = await h.app.inject({ method: 'POST', url: '/v1/screens', headers: json, payload: '{"label": "x' });
      expect(badJson.statusCode).toBe(400);
      expect(badJson.json()).toEqual({ error: { code: 'bad_request', message: 'The request body is not valid JSON.' } });
      const leaky = await h.app.inject({ method: 'POST', url: '/v1/screens/s/fill-secret', headers: json, payload: `{"value": "${SECRET}", oops` });
      expect(leaky.statusCode).toBe(400);
      expect(leaky.body).not.toContain(SECRET.slice(0, 6));
      const invalid = await call('POST', '/v1/screens', { kind: 'tablet' });
      expect(invalid).toMatchObject({ status: 400, body: { error: { code: 'bad_request', message: expect.stringContaining('kind') } } });
      const wrongType = await h.app.inject({ method: 'PUT', url: '/v1/files?path=a.txt', headers: { ...auth, 'content-type': 'text/plain' }, payload: 'x' });
      expect(wrongType.statusCode).toBe(400);
      expect(wrongType.json()).toMatchObject({ error: { code: 'bad_request', message: expect.stringContaining('application/octet-stream') } });
      const unknownType = await h.app.inject({ method: 'PUT', url: '/v1/files?path=a.txt', headers: { ...auth, 'content-type': 'image/png' }, payload: 'x' });
      expect(unknownType.statusCode).toBe(415);
    });

    it('accepts an empty body under a JSON content type and drops __proto__ keys', async () => {
      expect((await h.app.inject({ method: 'POST', url: '/v1/screens', headers: json })).statusCode).toBe(201);
      expect((await h.app.inject({ method: 'POST', url: '/v1/stop', headers: json, payload: '   ' })).statusCode).toBe(200);
      expect((await h.app.inject({ method: 'DELETE', url: '/v1/screens/scr_none', headers: json })).json()).toEqual({ ok: true });
      const polluted = await h.app.inject({ method: 'POST', url: '/v1/screens', headers: json, payload: '{"label":"ok","__proto__":{"admin":true}}' });
      expect(polluted.statusCode).toBe(201);
      expect(({} as { admin?: boolean }).admin).toBeUndefined();
    });

    it('turns unexpected failures into a generic 500 that leaks nothing', async () => {
      h.browser.failNext('listScreens', new Error(`internal detail ${SECRET}`));
      const failed = await call('GET', '/v1/screens');
      expect(failed.status).toBe(500);
      expect(failed.body).toEqual({ error: { code: 'internal', message: 'The computer could not process the request.' } });
      expect(JSON.stringify(failed.body)).not.toContain(SECRET);
    });
  });

  describe('screens', () => {
    it('opens, lists, reads and closes browser screens (closing twice is fine)', async () => {
      const opened = await call('POST', '/v1/screens', { botId: 'bot_a', label: 'Research' });
      expect(opened.status).toBe(201);
      expect(opened.body).toMatchObject({ kind: 'browser', label: 'Research', botId: 'bot_a', controller: 'idle', width: 1280 });
      const id = opened.body.id as string;
      expect((await call('GET', '/v1/screens')).body.screens.map((s: { id: string }) => s.id)).toEqual([id]);
      expect((await call('GET', `/v1/screens/${id}`)).body.id).toBe(id);
      expect((await call('GET', `/v1/screens/${id}/page`)).body).toEqual({ url: 'https://example.com/login', title: '' });
      expect((await call('DELETE', `/v1/screens/${id}`)).body).toEqual({ ok: true });
      expect((await call('DELETE', `/v1/screens/${id}`)).body).toEqual({ ok: true });
      expect((await call('GET', `/v1/screens/${id}`)).status).toBe(404);
      expect((await call('GET', '/v1/screens/scr_missing/screenshot')).body).toMatchObject({ error: { code: 'not_found' } });
    });

    it('serves screenshots with their pixel size in headers', async () => {
      const id = (await call('POST', '/v1/screens', {})).body.id as string;
      const jpeg = await h.app.inject({ method: 'GET', url: `/v1/screens/${id}/screenshot?format=jpeg&quality=60`, headers: auth });
      expect(jpeg.headers['content-type']).toBe('image/jpeg');
      expect([jpeg.headers['x-width'], jpeg.headers['x-height']]).toEqual(['1280', '800']);
      expect(Number(jpeg.headers['x-seq'])).toBeGreaterThan(0);
      expect(Number(jpeg.headers['x-timestamp'])).toBeGreaterThan(0);
      expect(fakeImageLabel(new Uint8Array(jpeg.rawPayload))).toContain('fake:');
      const png = await h.app.inject({ method: 'GET', url: `/v1/screens/${id}/screenshot`, headers: auth });
      expect(png.headers['content-type']).toBe('image/png');
      expect((await call('GET', `/v1/screens/${id}/screenshot?quality=0`)).status).toBe(400);
      expect((await call('GET', `/v1/screens/${id}/screenshot?format=gif`)).status).toBe(400);
    });

    it('forwards pixel and semantic actions and keeps per-action failures as 200 answers', async () => {
      const id = (await call('POST', '/v1/screens', {})).body.id as string;
      expect(await call('POST', `/v1/screens/${id}/act`, { actions: [{ type: 'click', x: 1, y: 2 }] })).toMatchObject({ status: 200, body: { ok: true } });
      expect(h.browser.actions[0]?.actions).toEqual([{ type: 'click', x: 1, y: 2 }]);
      h.browser.queueActResult({ ok: false, failedIndex: 0, error: 'The click failed.' });
      expect((await call('POST', `/v1/screens/${id}/act`, { actions: [{ type: 'click', x: 1, y: 2 }] })).body).toMatchObject({ ok: false, failedIndex: 0, error: 'The click failed.' });
      expect((await call('POST', `/v1/screens/${id}/act`, { actions: [] })).body).toMatchObject({ ok: true });
      expect((await call('POST', `/v1/screens/scr_missing/act`, { actions: [{ type: 'wait' }] })).body).toEqual({ ok: false, error: 'screen_not_found' });
      expect((await call('POST', `/v1/screens/${id}/act`, { actions: 'click' })).status).toBe(400);

      expect((await call('POST', `/v1/screens/${id}/semantic`, { action: { type: 'navigate', url: 'https://example.com/next' } })).body).toMatchObject({ ok: true, url: 'https://example.com/next' });
      expect((await call('GET', `/v1/screens/${id}/snapshot?maxChars=500`)).body).toMatchObject({ url: 'https://example.com/next' });
      expect((await call('POST', `/v1/screens/${id}/extract`, {})).body).toMatchObject({ markdown: '', links: [] });
      expect((await call('GET', `/v1/screens/${id}/describe?x=3&y=4`)).body).toMatchObject({ target: { tag: 'body' } });
      expect((await call('GET', `/v1/screens/${id}/describe?x=abc&y=4`)).status).toBe(400);
    });

    it('lets a human take over a screen: input is honored only then and the agent is refused', async () => {
      const id = (await call('POST', '/v1/screens', {})).body.id as string;
      await call('POST', `/v1/screens/${id}/input`, { type: 'text', text: 'ignored' });
      expect(h.browser.inputs[0]?.accepted).toBe(false);
      expect((await call('POST', `/v1/screens/${id}/controller`, { controller: 'human' })).body).toMatchObject({ id, controller: 'human' });
      expect((await call('POST', `/v1/screens/${id}/act`, { actions: [{ type: 'wait' }] })).body).toMatchObject({ ok: false, error: 'screen_controlled_by_human' });
      expect((await call('POST', `/v1/screens/${id}/input`, { type: 'mouse', action: 'click', x: 1, y: 2 })).body).toEqual({ ok: true });
      expect(h.browser.inputs.at(-1)?.accepted).toBe(true);
      expect((await call('POST', `/v1/screens/${id}/controller`, { controller: 'root' })).status).toBe(400);
      expect((await call('POST', `/v1/screens/scr_missing/controller`, { controller: 'agent' })).status).toBe(404);
    });
  });

  describe('desktop screen', () => {
    it('is a single exclusive seat for non-browser apps, pixel mode only', async () => {
      const opened = await call('POST', '/v1/screens', { kind: 'desktop', botId: 'bot_a', label: 'My desktop' });
      expect(opened.status).toBe(201);
      expect(opened.body).toMatchObject({ kind: 'desktop', width: 1280, height: 800, botId: 'bot_a', label: 'My desktop', title: 'Fake desktop' });
      const id = opened.body.id as string;

      // The same bot gets its seat back; another bot is refused.
      expect((await call('POST', '/v1/screens', { kind: 'desktop', botId: 'bot_a' })).body.id).toBe(id);
      expect(await call('POST', '/v1/screens', { kind: 'desktop', botId: 'bot_b' })).toMatchObject({ status: 409, body: { error: { code: 'conflict' } } });
      expect((await call('GET', '/v1/screens')).body.screens.map((s: { kind: string }) => s.kind)).toEqual(['desktop']);

      expect(await call('POST', `/v1/screens/${id}/act`, { actions: [{ type: 'click', x: 10, y: 20 }, { type: 'type', text: 'hello' }] })).toMatchObject({ body: { ok: true, title: 'Fake desktop' } });
      expect(h.driver.typed).toBe('hello');
      const shot = await h.app.inject({ method: 'GET', url: `/v1/screens/${id}/screenshot?format=png`, headers: auth });
      expect(fakeImageLabel(new Uint8Array(shot.rawPayload))).toContain('typed="hello"');
      expect((await call('GET', `/v1/screens/${id}/page`)).body).toEqual({ url: '', title: 'Fake desktop' });
      expect((await call('GET', `/v1/screens/${id}/describe?x=1&y=1`)).body).toEqual({ target: null });
      expect((await call('POST', `/v1/screens/${id}/act`, { actions: [{ type: 'click', x: 9999, y: 1 }] })).body).toMatchObject({ ok: false, failedIndex: 0 });

      expect((await call('GET', `/v1/screens/${id}/snapshot`)).status).toBe(400);
      expect((await call('POST', `/v1/screens/${id}/extract`, {})).status).toBe(400);
      expect((await call('POST', `/v1/screens/${id}/semantic`, { action: { type: 'navigate', url: 'https://example.com' } })).body).toMatchObject({ ok: false });
      expect((await call('POST', `/v1/screens/${id}/fill-secret`, { value: SECRET, kind: 'password', allowedDomains: ['example.com'] })).body).toMatchObject({ ok: false, reason: 'unsupported' });

      expect((await call('DELETE', `/v1/screens/${id}`)).body).toEqual({ ok: true });
      expect((await call('POST', `/v1/screens/${id}/act`, { actions: [{ type: 'wait' }] })).body).toEqual({ ok: false, error: 'screen_not_found' });
      // The seat is free again.
      expect((await call('POST', '/v1/screens', { kind: 'desktop', botId: 'bot_b' })).status).toBe(201);
    });

    it('is unavailable on a host without an X display', async () => {
      const dir = await makeTempDir('nodesk-');
      try {
        const config = loadConfig({ ...dirEnv(dir), COMPUTER_PORT: '0', DESKTOP_ENABLED: '0' });
        const computer = createHost(config, { browser: new FakeComputer(), desktopDriver: null });
        const app = await createComputerServer({ computer });
        const status = (await app.inject({ method: 'GET', url: '/v1/status' })).json();
        expect(status.desktop).toEqual({ available: false, driver: 'none', open: false });
        expect(status.capabilities.desktopApps).toBe(false);
        const refused = await app.inject({ method: 'POST', url: '/v1/screens', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ kind: 'desktop' }) });
        expect(refused.statusCode).toBe(400);
        await app.close();
        await computer.dispose();
      } finally {
        await removeDir(dir);
      }
    });
  });

  describe('shell and files', () => {
    it('runs commands in the workspace and refuses working directories outside it', async () => {
      const ok = await call('POST', '/v1/exec', { command: 'echo hello-from-exec' });
      expect(ok.body).toMatchObject({ exitCode: 0, timedOut: false });
      expect(ok.body.stdout).toContain('hello-from-exec');
      expect((await call('POST', '/v1/exec', { command: 'echo x', cwd: '..' })).body).toMatchObject({ error: { code: 'forbidden' } });
      expect((await call('POST', '/v1/exec', { command: '' })).status).toBe(400);
      expect((await call('POST', '/v1/exec', { command: 'echo x', env: { LD_PRELOAD: 'x' } })).status).toBe(403);
    });

    it('reads, writes and lists workspace files and refuses paths outside', async () => {
      const put = await h.app.inject({ method: 'PUT', url: '/v1/files?path=notes%2Ftodo.txt', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from([104, 105, 0, 255]) });
      expect(put.json()).toEqual({ ok: true, size: 4 });
      const get = await h.app.inject({ method: 'GET', url: '/v1/files?path=notes%2Ftodo.txt', headers: auth });
      expect(Array.from(get.rawPayload)).toEqual([104, 105, 0, 255]);
      expect(get.headers['content-type']).toBe('application/octet-stream');
      expect((await call('GET', '/v1/files/list?path=notes')).body.entries).toMatchObject([{ name: 'todo.txt', path: 'notes/todo.txt', size: 4, isDir: false }]);
      expect((await call('GET', '/v1/files/list')).body.entries.map((e: { name: string }) => e.name)).toContain('notes');
      expect((await call('GET', '/v1/files?path=missing.txt')).status).toBe(404);
      expect((await call('GET', '/v1/files?path=..%2F..%2Fetc%2Fpasswd')).body).toMatchObject({ error: { code: 'forbidden' } });
      expect((await h.app.inject({ method: 'PUT', url: '/v1/files?path=..%2Fescape.txt', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: 'x' })).statusCode).toBe(403);
      expect((await call('GET', '/v1/files')).status).toBe(400);
    });
  });

  describe('policy, events and state', () => {
    it('stores the network policy and rejects invalid ones', async () => {
      const policy = { mode: 'allowlist-only', hosts: ['example.com'], blockPrivateRanges: true };
      expect((await call('PUT', '/v1/network-policy', policy)).body).toEqual({ networkPolicy: policy });
      expect(h.browser.networkPolicy).toEqual(policy);
      expect((await call('PUT', '/v1/network-policy', { mode: 'nothing' })).status).toBe(400);
    });

    it('serves recent events to pollers and long-pollers', async () => {
      await call('POST', '/v1/start'); // starting the browser is itself an event; begin from a quiet point
      const start = (await call('GET', '/v1/events')).body as { events: unknown[]; next: number };
      await call('POST', '/v1/screens', { label: 'one' });
      const polled = (await call('GET', `/v1/events?since=${start.next}`)).body as { events: { seq: number; event: { type: string } }[]; next: number };
      expect(polled.events.map((e) => e.event.type)).toEqual(['screen-opened']);
      expect(polled.next).toBe(polled.events[0]!.seq);
      const waiting = call('GET', `/v1/events?since=${polled.next}&waitMs=3000`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await call('POST', '/v1/screens', { label: 'two' });
      expect(((await waiting).body as { events: { event: { type: string } }[] }).events.map((e) => e.event.type)).toEqual(['screen-opened']);
      expect(((await call('GET', `/v1/events?since=${polled.next + 100}&waitMs=100`)).body as { events: unknown[] }).events).toEqual([]);
    });

    it('exports and imports a state bundle (gzip) and rejects bad ones', async () => {
      await h.app.inject({ method: 'PUT', url: '/v1/files?path=keep.txt', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: 'precious' });
      const exported = await h.app.inject({ method: 'POST', url: '/v1/state/export', headers: auth });
      expect(exported.statusCode).toBe(200);
      expect(exported.headers['content-type']).toBe('application/gzip');
      const bundle = exported.rawPayload;
      expect([bundle[0], bundle[1]]).toEqual([0x1f, 0x8b]);
      expect(gunzipSync(bundle).toString('latin1')).toContain('workspace/keep.txt');

      await h.app.inject({ method: 'PUT', url: '/v1/files?path=keep.txt', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: 'changed' });
      await h.app.inject({ method: 'PUT', url: '/v1/files?path=extra.txt', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: 'x' });
      const imported = await h.app.inject({ method: 'POST', url: '/v1/state/import', headers: { ...auth, 'content-type': 'application/gzip' }, payload: bundle });
      expect(imported.json()).toMatchObject({ ok: true, files: 1, browserState: true });
      const restored = await h.app.inject({ method: 'GET', url: '/v1/files?path=keep.txt', headers: auth });
      expect(restored.body).toBe('precious');
      expect((await call('GET', '/v1/files?path=extra.txt')).status).toBe(404);

      const garbage = await h.app.inject({ method: 'POST', url: '/v1/state/import', headers: { ...auth, 'content-type': 'application/gzip' }, payload: Buffer.from('not a bundle') });
      expect(garbage.statusCode).toBe(400);
      expect((await h.app.inject({ method: 'POST', url: '/v1/state/import', headers: json, payload: '{}' })).statusCode).toBe(400);
      expect((await call('GET', '/v1/files?path=keep.txt')).status).toBe(200);
    });
  });

  describe('secrets', () => {
    it('wraps the value in a Secret and never logs, returns or stores it', async () => {
      const id = (await call('POST', '/v1/screens', {})).body.id as string;
      const filled = await h.app.inject({
        method: 'POST',
        url: `/v1/screens/${id}/fill-secret`,
        headers: json,
        payload: JSON.stringify({ value: SECRET, kind: 'password', allowedDomains: ['example.com'], clearFirst: true, submit: false }),
      });
      expect(filled.json()).toEqual({ ok: true, origin: 'https://example.com' });
      expect(h.browser.secretFills[0]).toMatchObject({ kind: 'password', valueIsSecret: true, valueLength: SECRET.length, allowedDomains: ['example.com'] });

      // domain binding is the engine's job: a mismatch is refused and still leaks nothing
      const refused = await h.app.inject({ method: 'POST', url: `/v1/screens/${id}/fill-secret`, headers: json, payload: JSON.stringify({ value: SECRET, kind: 'password', allowedDomains: ['evil.test'] }) });
      expect(refused.json()).toMatchObject({ ok: false, reason: 'domain_mismatch' });

      // invalid bodies are reported without echoing what was sent
      const invalid = await h.app.inject({ method: 'POST', url: `/v1/screens/${id}/fill-secret`, headers: json, payload: JSON.stringify({ value: SECRET, kind: 'bogus', allowedDomains: 'example.com' }) });
      expect(invalid.statusCode).toBe(400);

      const exported = (await h.app.inject({ method: 'POST', url: '/v1/state/export', headers: auth })).rawPayload;
      const everything = [h.logs.join('\n'), filled.body, refused.body, invalid.body, gunzipSync(exported).toString('latin1'), JSON.stringify(h.browser.calls), JSON.stringify((await call('GET', '/v1/events')).body)].join('\n');
      expect(everything).not.toContain(SECRET);
      expect(h.logs.length).toBeGreaterThan(0);
      expect(h.logs.join('\n')).not.toContain(TOKEN);
      expect(String(new Secret(SECRET))).toBe('[REDACTED]');
    });
  });
});
