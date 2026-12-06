/**
 * `RemoteComputer` (computer-core/remote) against the real computer-server on an ephemeral port. The server embeds a
 * headless `LocalChromiumComputer` that browses the demo site; the desktop screen uses the `FakeDesktopDriver`.
 */
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { DEMO_CREDENTIALS, DEMO_LAYOUT, demoHostResolverRule, generateTotp, startDemoSite } from '@botdesk/demo-site';
import type { DemoSite } from '@botdesk/demo-site';
import { LocalChromiumComputer } from '@botdesk/computer-core';
import { RemoteComputer, createFetchTransport } from '@botdesk/computer-core/remote';
import type { RemoteComputerOptions, Transport, TransportRequestInit } from '@botdesk/computer-core/remote';
import { fakeImageLabel } from '@botdesk/computer-core/testing';
import { BotdeskError, Secret } from '@botdesk/shared';
import type { ComputerEvent, Frame, SecretFillRequest, SecretFillResult } from '@botdesk/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from './config';
import { FakeDesktopDriver } from './desktop/fake-driver';
import { createHost } from './host';
import type { LinuxDesktopComputer } from './linux-desktop-computer';
import { createComputerServer } from './server';
import { dirEnv, makeTempDir, removeDir, waitFor } from './test-support';

const TOKEN = 'integration-token-not-a-real-secret';
const CANARY = 'CANARY-remote-5d2e-do-not-leak';

const pt = (box: { x: number; y: number }): { x: number; y: number } => ({ x: box.x, y: box.y });
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The `[ref=...]` of the first snapshot line matching `pattern`. */
function refOf(snapshotText: string, pattern: RegExp): string {
  for (const line of snapshotText.split('\n')) {
    const match = pattern.test(line) ? /\[ref=([A-Za-z0-9]+)\]/.exec(line) : null;
    if (match?.[1]) return match[1];
  }
  throw new Error(`No snapshot line matches ${String(pattern)}:\n${snapshotText}`);
}

const secret = (value: string, extra: Partial<SecretFillRequest> = {}): SecretFillRequest => ({
  value: new Secret(value),
  kind: 'password',
  allowedDomains: ['acme.test'],
  ...extra,
});

/** Wraps a transport so tests can see which requests were made. */
function recording(inner: Transport, calls: string[]): Transport {
  return {
    baseUrl: inner.baseUrl,
    fetch: (path: string, init?: TransportRequestInit) => {
      calls.push(`${(init?.method ?? 'GET').toUpperCase()} ${path.split('?')[0]}`);
      return inner.fetch(path, init);
    },
  };
}

/** A path that behaves like a proxy that buffers or strips Server-Sent Events. */
function withoutSse(inner: Transport): Transport {
  return {
    baseUrl: inner.baseUrl,
    fetch: (path: string, init?: TransportRequestInit) =>
      init?.headers?.accept === 'text/event-stream'
        ? Promise.resolve(new Response('streaming is not available here', { status: 200, headers: { 'content-type': 'text/plain' } }))
        : inner.fetch(path, init),
  };
}

interface Stack {
  site: DemoSite;
  computer: LinuxDesktopComputer;
  browser: LocalChromiumComputer;
  driver: FakeDesktopDriver;
  app: FastifyInstance;
  logs: string[];
  calls: string[];
  baseUrl: string;
  remote: RemoteComputer;
  origin(host?: string): string;
  close(): Promise<void>;
}

interface StackOptions {
  site?: DemoSite;
  remote?: Partial<RemoteComputerOptions>;
  wrapTransport?: (transport: Transport) => Transport;
}

async function startStack(options: StackOptions = {}): Promise<Stack> {
  const site = options.site ?? (await startDemoSite());
  const dir = await makeTempDir('it-');
  const config = loadConfig({ ...dirEnv(dir), COMPUTER_PORT: '0', COMPUTER_HOST: '127.0.0.1', COMPUTER_TOKEN: TOKEN, BROWSER_HEADLESS: '1', DESKTOP_ENABLED: '1' });
  const browser = new LocalChromiumComputer({
    id: 'it-browser',
    dataDir: dir,
    headless: true,
    allowPrivateHosts: ['127.0.0.1', '*.test'],
    launchArgs: [demoHostResolverRule()],
  });
  const driver = new FakeDesktopDriver();
  const computer = createHost(config, { browser, desktopDriver: driver, desktopSettleMs: 0 });
  const logs: string[] = [];
  const app = await createComputerServer({ computer, token: TOKEN, logger: { level: 'trace', stream: { write: (line: string): void => void logs.push(line) } } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const calls: string[] = [];
  const base = createFetchTransport({ baseUrl, headers: { authorization: `Bearer ${TOKEN}` }, retries: 1, retryDelayMs: 5 });
  const transport = recording(options.wrapTransport ? options.wrapTransport(base) : base, calls);
  const remote = new RemoteComputer({ id: 'remote-it', backend: 'local-linux-desktop', transport, ...options.remote });
  await remote.start();
  return {
    site,
    computer,
    browser,
    driver,
    app,
    logs,
    calls,
    baseUrl,
    remote,
    origin: (host = 'acme.test') => site.url(host),
    close: async () => {
      await remote.stop().catch(() => undefined);
      await app.close().catch(() => undefined);
      await computer.dispose().catch(() => undefined);
      if (!options.site) await site.close().catch(() => undefined);
      await removeDir(dir);
    },
  };
}

/** Username and password by secure fill (the page is on acme.test), Sign in, then the TOTP code. */
async function signIn(s: Stack, screenId: string): Promise<SecretFillResult[]> {
  const results: SecretFillResult[] = [];
  let text = (await s.remote.snapshot(screenId)).text;
  results.push(await s.remote.fillSecret(screenId, secret(DEMO_CREDENTIALS.username, { kind: 'username', ref: refOf(text, /textbox "Username"/) })));
  results.push(await s.remote.fillSecret(screenId, secret(DEMO_CREDENTIALS.password, { ref: refOf(text, /textbox "Password"/) })));
  text = (await s.remote.snapshot(screenId)).text;
  await s.remote.semantic(screenId, { type: 'click', ref: refOf(text, /button "Sign in"/) });
  text = (await s.remote.snapshot(screenId)).text;
  results.push(await s.remote.fillSecret(screenId, secret(generateTotp(), { kind: 'totp', ref: refOf(text, /textbox "Authentication code"/), submit: true })));
  return results;
}

describe('RemoteComputer against a running computer-server', () => {
  let s: Stack;
  const events: ComputerEvent[] = [];

  beforeAll(async () => {
    s = await startStack();
    s.remote.on((event) => events.push(event));
  });
  afterAll(async () => {
    await s.close();
  });

  const text = async (id: string, selector: string): Promise<string> => (await s.remote.extract(id, { selector })).markdown;
  const open = async (path: string, host?: string): Promise<string> => (await s.remote.openScreen({ url: `${s.origin(host)}${path}` })).id;

  it('discovers the server: capabilities, version, status and the open health endpoint', async () => {
    expect(s.remote.serverStatus).toMatchObject({ protocol: 1, state: 'running', desktop: { available: true, driver: 'fake' }, browser: { headless: true } });
    expect(s.remote.capabilities).toMatchObject({ pixel: true, semantic: true, shell: true, files: true, desktopApps: true, multiScreen: true, frameStreaming: 'push', takeover: 'forward-input', state: 'persistent', serverSideSecrets: false });
    expect(await s.remote.status()).toMatchObject({ state: 'running', backend: 'local-linux-desktop' });
    const health = await fetch(`${s.baseUrl}/health`);
    expect(await health.json()).toEqual({ status: 'ok', protocol: 1 });
    expect((await fetch(`${s.baseUrl}/v1/status`)).status).toBe(401);
  });

  it('pixel mode: screenshots in both formats, clicks and typing, and what is under a coordinate', async () => {
    const id = await open('/login');
    const png = await s.remote.screenshot(id, { format: 'png' });
    expect(png).toMatchObject({ screenId: id, mime: 'image/png', width: 1280, height: 800 });
    expect(Array.from(png.data.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const jpeg = await s.remote.screenshot(id, { format: 'jpeg', quality: 40 });
    expect(jpeg).toMatchObject({ mime: 'image/jpeg', width: 1280, height: 800 });
    expect(Array.from(jpeg.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    expect(jpeg.seq).toBeGreaterThan(png.seq);

    const l = DEMO_LAYOUT.login;
    expect(await s.remote.act(id, [{ type: 'click', ...pt(l.username) }, { type: 'type', text: DEMO_CREDENTIALS.username }])).toMatchObject({ ok: true });
    expect((await s.remote.snapshot(id)).text).toContain(DEMO_CREDENTIALS.username);
    expect(await s.remote.describeAt(id, l.password.x, l.password.y)).toMatchObject({ tag: 'input', type: 'password', isPassword: true, origin: s.origin() });
    expect(await s.remote.describeAt(id, 5000, 5000)).toBeNull();
    expect(await s.remote.act(id, [{ type: 'click', x: 10, y: 10 }, { type: 'click', x: Number.NaN, y: 1 }])).toMatchObject({ ok: false, failedIndex: 1 });
    await s.remote.closeScreen(id);
  });

  it('semantic mode: snapshot, navigate, click by ref and extract', async () => {
    const id = await open('/research');
    const snapshot = await s.remote.snapshot(id, { maxChars: 4000 });
    expect(snapshot).toMatchObject({ url: `${s.origin()}/research`, title: 'Research - Acme Research' });
    expect(snapshot.text).toMatch(/link /);
    expect(await s.remote.semantic(id, { type: 'navigate', url: `${s.origin()}/research/plans` })).toMatchObject({ ok: true, url: `${s.origin()}/research/plans` });
    expect(await s.remote.pageInfo(id)).toMatchObject({ url: `${s.origin()}/research/plans` });
    const extracted = await s.remote.extract(id);
    expect(extracted.markdown.length).toBeGreaterThan(20);
    expect(await s.remote.semantic(id, { type: 'click', ref: 'e9999' })).toMatchObject({ ok: false });
    await s.remote.closeScreen(id);
  });

  it('secure fill: signs in over the protocol and the password appears nowhere the model, the logs or a bundle could see it', async () => {
    const id = await open('/login');
    const returned: unknown[] = [];
    returned.push(...(await signIn(s, id)));
    expect(returned).toEqual([{ ok: true, origin: s.origin() }, { ok: true, origin: s.origin() }, { ok: true, origin: s.origin() }]);
    expect(await s.remote.pageInfo(id)).toMatchObject({ url: `${s.origin()}/dashboard`, title: 'Acme dashboard' });
    expect((await s.remote.extract(id)).markdown).toContain('Welcome, Demo User');
    expect(s.site.state.loginAttempts).toEqual([expect.objectContaining({ ok: true, passwordProvided: true })]);

    // everything the agent side can look at, plus the server's own logs and a state bundle
    returned.push(await s.remote.snapshot(id), await s.remote.extract(id), await s.remote.pageInfo(id), await s.remote.listScreens(), s.remote.serverStatus, events);
    const bundle = gunzipSync(await s.remote.exportState()).toString('latin1');
    const everything = [JSON.stringify(returned), s.logs.join('\n'), bundle].join('\n');
    expect(everything).not.toContain(DEMO_CREDENTIALS.password);
    expect(s.logs.length).toBeGreaterThan(5);
    expect(s.logs.join('\n')).not.toContain(TOKEN);
    await s.remote.closeScreen(id);
  });

  it('secure fill: refuses another domain, non-password targets and a missing target, without typing anything', async () => {
    const evil = await open('/login', 'evil.test');
    const evilText = (await s.remote.snapshot(evil)).text;
    expect(await s.remote.fillSecret(evil, secret(CANARY, { ref: refOf(evilText, /textbox "Password"/) }))).toMatchObject({ ok: false, reason: 'domain_mismatch', origin: s.origin('evil.test') });
    expect((await s.remote.snapshot(evil)).text).not.toContain('[redacted]');
    await s.remote.closeScreen(evil);

    const acme = await open('/login');
    const acmeText = (await s.remote.snapshot(acme)).text;
    expect(await s.remote.fillSecret(acme, secret(CANARY, { ref: refOf(acmeText, /textbox "Username"/) }))).toMatchObject({ ok: false, reason: 'not_password_field', origin: s.origin() });
    expect(await s.remote.fillSecret(acme, secret(CANARY, { ref: 'e9999' }))).toMatchObject({ ok: false, reason: 'target_not_found' });
    expect(await s.remote.fillSecret(acme, secret(CANARY, { allowedDomains: ['elsewhere.test'], ref: refOf(acmeText, /textbox "Password"/) }))).toMatchObject({ ok: false, reason: 'domain_mismatch' });
    expect((await s.remote.snapshot(acme)).text).not.toContain('[redacted]');
    expect(s.site.state.loginAttempts).toHaveLength(1); // only the successful sign-in of the earlier test
    await s.remote.closeScreen(acme);
    expect(s.logs.join('\n')).not.toContain(CANARY);
  });

  it('streams frames over SSE, follows changes and stops the screencast when the viewer leaves', async () => {
    const id = await open('/extras/form');
    const frames: Frame[] = [];
    const stop = s.remote.subscribeFrames(id, (frame) => frames.push(frame), { fps: 15, quality: 50 });
    const first = await waitFor(() => frames[0], 10_000, 'the first frame');
    expect(first).toMatchObject({ screenId: id, mime: 'image/jpeg', width: 1280, height: 800 });
    expect(Array.from(first.data.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
    expect(s.browser.isStreaming(id)).toBe(true);
    expect(s.remote.capabilities.frameStreaming).toBe('push');

    const before = frames.length;
    const snapshot = (await s.remote.snapshot(id)).text;
    await s.remote.semantic(id, { type: 'type', ref: refOf(snapshot, /textbox "Search"/), text: 'streaming works' });
    await waitFor(() => frames.length > before, 8000, 'a frame after the change');
    for (let i = 1; i < frames.length; i++) expect(frames[i]!.seq).toBeGreaterThan(frames[i - 1]!.seq);

    stop();
    await waitFor(() => !s.browser.isStreaming(id), 5000, 'the server to stop the screencast');
    await s.remote.closeScreen(id);
  });

  it('ends a frame stream when the screen closes', async () => {
    const id = await open('/extras/form');
    const frames: Frame[] = [];
    const stop = s.remote.subscribeFrames(id, (frame) => frames.push(frame), { fps: 10 });
    await waitFor(() => frames.length > 0, 10_000, 'a frame');
    await s.remote.closeScreen(id);
    await waitFor(() => !s.browser.isStreaming(id), 5000, 'the screencast to stop');
    const settled = frames.length;
    await sleep(500);
    expect(frames.length).toBe(settled);
    stop();
  });

  it('honors take-over: the agent is refused without a round trip, human input arrives in order, the agent can resume', async () => {
    const id = await open('/extras/keys');
    await s.remote.act(id, [{ type: 'click', ...pt(DEMO_LAYOUT.keys.textarea) }]);
    await s.remote.handleInput(id, { type: 'text', text: 'ignored: nobody holds the screen yet' });
    expect(await text(id, '#value')).toBe('');

    s.remote.setController(id, 'human');
    const mark = s.calls.length;
    expect(await s.remote.act(id, [{ type: 'wait' }])).toEqual({ ok: false, failedIndex: 0, error: 'screen_controlled_by_human' });
    expect(await s.remote.semantic(id, { type: 'press_key', key: 'a' })).toEqual({ ok: false, error: 'screen_controlled_by_human' });
    expect(await s.remote.fillSecret(id, secret(CANARY))).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(s.calls.slice(mark).filter((call) => /\/(act|semantic|fill-secret)$/.test(call))).toEqual([]);

    const pending: Promise<void>[] = [];
    for (const key of 'abcdefghij') pending.push(s.remote.handleInput(id, { type: 'key', action: 'press', key }));
    pending.push(s.remote.handleInput(id, { type: 'text', text: ' héllo ✓' }));
    pending.push(s.remote.handleInput(id, { type: 'key', action: 'press', key: 'Enter' }));
    await Promise.all(pending);
    expect(await text(id, '#value')).toBe('abcdefghij héllo ✓\u23ce');
    expect((await s.browser.listScreens()).find((screen) => screen.id === id)?.controller).toBe('human');

    s.remote.setController(id, 'agent');
    expect(await s.remote.act(id, [{ type: 'wait', ms: 1 }])).toMatchObject({ ok: true });
    expect((await s.remote.listScreens()).find((screen) => screen.id === id)?.controller).toBe('agent');
    expect(() => s.remote.setController(id, 'root' as never)).toThrow(BotdeskError);
    await s.remote.closeScreen(id);
  });

  it('maps errors: per-action failures are answers, everything else is a BotdeskError with the server code', async () => {
    const id = await open('/research');
    await s.remote.closeScreen(id);
    await s.remote.closeScreen(id); // closing twice is fine
    expect(await s.remote.act(id, [{ type: 'wait' }])).toEqual({ ok: false, error: 'screen_not_found' });
    expect(await s.remote.semantic(id, { type: 'back' })).toEqual({ ok: false, error: 'screen_not_found' });
    expect(await s.remote.fillSecret(id, secret(CANARY))).toMatchObject({ ok: false, reason: 'target_not_found' });
    await expect(s.remote.snapshot(id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(s.remote.screenshot(id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(s.remote.pageInfo(id)).rejects.toBeInstanceOf(BotdeskError);
    expect((await s.remote.openScreen({ url: 'file:///C:/Windows/win.ini' })).url).toBe('about:blank'); // the engine refuses the scheme: the tab opens empty
    await expect(s.remote.exec('echo x', { cwd: '../..' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(s.remote.setNetworkPolicy({ mode: 'bogus', hosts: [], blockPrivateRanges: true } as never)).rejects.toMatchObject({ code: 'bad_request' });
    for (const screen of await s.remote.listScreens()) await s.remote.closeScreen(screen.id);
  });

  it('shell and files confined to the workspace', async () => {
    const ok = await s.remote.exec('echo hello-from-exec');
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false });
    expect(ok.stdout).toContain('hello-from-exec');
    expect(await s.remote.exec('exit 3')).toMatchObject({ exitCode: 3, timedOut: false });

    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    await s.remote.writeFile('data/blob.bin', bytes);
    await s.remote.writeFile('data/hello.txt', encode('héllo wörld'));
    expect(Array.from(await s.remote.readFile('data/blob.bin'))).toEqual(Array.from(bytes));
    expect(decode(await s.remote.readFile('data/hello.txt'))).toBe('héllo wörld');
    expect((await s.remote.listFiles('data')).map((entry) => [entry.name, entry.size, entry.isDir])).toEqual([
      ['blob.bin', 6, false],
      ['hello.txt', 13, false],
    ]);
    expect((await s.remote.listFiles('')).map((entry) => entry.name)).toContain('data');
    const written = await s.remote.exec('echo from-the-shell> shell.txt');
    expect(written.exitCode).toBe(0);
    expect(decode(await s.remote.readFile('shell.txt'))).toContain('from-the-shell');
    for (const bad of ['../outside.txt', '../../etc/passwd', 'a/../../b']) {
      await expect(s.remote.readFile(bad), bad).rejects.toMatchObject({ code: 'forbidden' });
      await expect(s.remote.writeFile(bad, encode('x')), bad).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(s.remote.readFile('missing.txt')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('delivers computer events over SSE (screen-opened, navigated, screen-closed)', async () => {
    events.length = 0;
    await waitFor(() => s.logs.some((line) => line.includes('"url":"/v1/events"')), 5000, 'the event stream to connect');
    await sleep(150);
    const id = await open('/research');
    await s.remote.semantic(id, { type: 'navigate', url: `${s.origin()}/research/plans` });
    await s.remote.closeScreen(id);
    await waitFor(() => events.some((event) => event.type === 'screen-closed' && event.screenId === id), 8000, 'screen-closed');
    const screenOf = (event: ComputerEvent): string | undefined => (event.type === 'screen-opened' ? event.screen.id : 'screenId' in event ? event.screenId : undefined);
    const types = events.filter((event) => screenOf(event) === id).map((event) => event.type);
    expect(types).toEqual(expect.arrayContaining(['screen-opened', 'navigated', 'screen-closed']));
    expect(types.indexOf('screen-opened')).toBeLessThan(types.indexOf('screen-closed'));
  });

  it('applies network policy changes to the embedded browser', async () => {
    const id = await open('/research');
    try {
      await s.remote.setNetworkPolicy({ mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true });
      expect(s.browser.getNetworkPolicy()).toMatchObject({ mode: 'allowlist-only', hosts: ['acme.test'] });
      expect(await s.remote.semantic(id, { type: 'navigate', url: `${s.origin('evil.test')}/research` })).toMatchObject({ ok: false, error: expect.stringMatching(/evil\.test is not in the allowlist/) });
      expect(await s.remote.semantic(id, { type: 'navigate', url: `${s.origin()}/research/plans` })).toMatchObject({ ok: true });
    } finally {
      await s.remote.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: true });
    }
    expect(await s.remote.semantic(id, { type: 'navigate', url: `${s.origin('evil.test')}/research` })).toMatchObject({ ok: true });
    await s.remote.closeScreen(id);
  });

  it('desktop screen: one exclusive seat, pixel mode only, through the same client', async () => {
    const desktop = await s.remote.openScreen({ kind: 'desktop', botId: 'bot_a', label: 'My desktop' });
    expect(desktop).toMatchObject({ kind: 'desktop', width: 1280, height: 800, botId: 'bot_a', label: 'My desktop' });
    expect((await s.remote.openScreen({ kind: 'desktop', botId: 'bot_a' })).id).toBe(desktop.id);
    await expect(s.remote.openScreen({ kind: 'desktop', botId: 'bot_b' })).rejects.toMatchObject({ code: 'conflict' });

    expect(await s.remote.act(desktop.id, [{ type: 'click', x: 30, y: 40 }, { type: 'type', text: 'hello desktop' }, { type: 'keypress', keys: ['ENTER'] }])).toMatchObject({ ok: true });
    expect(s.driver.typed).toBe('hello desktop\n');
    const shot = await s.remote.screenshot(desktop.id, { format: 'png' });
    expect(fakeImageLabel(shot.data)).toContain('typed="hello desktop\\n"');
    expect(await s.remote.semantic(desktop.id, { type: 'navigate', url: 'https://example.com' })).toMatchObject({ ok: false });
    await expect(s.remote.snapshot(desktop.id)).rejects.toMatchObject({ code: 'bad_request' });
    expect(await s.remote.fillSecret(desktop.id, secret(CANARY))).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(await s.remote.describeAt(desktop.id, 5, 5)).toBeNull();
    expect((await s.remote.listScreens()).map((screen) => screen.kind)).toContain('desktop');

    await s.remote.closeScreen(desktop.id);
    expect((await s.remote.openScreen({ kind: 'desktop', botId: 'bot_b' })).kind).toBe('desktop');
    await s.remote.closeScreen((await s.remote.listScreens()).find((screen) => screen.kind === 'desktop')!.id);
  });
});

describe('RemoteComputer without Server-Sent Events', () => {
  let s: Stack;
  beforeAll(async () => {
    s = await startStack({ wrapTransport: withoutSse, remote: { pollIntervalMs: 40, sseFirstEventTimeoutMs: 1000 } });
  });
  afterAll(async () => {
    await s.close();
  });

  it('falls back to polling screenshots for frames and says so in its capabilities', async () => {
    const id = (await s.remote.openScreen({ url: `${s.origin()}/extras/form` })).id;
    const frames: Frame[] = [];
    const stop = s.remote.subscribeFrames(id, (frame) => frames.push(frame), { fps: 10, quality: 50 });
    await waitFor(() => frames.length >= 3, 15_000, 'three polled frames');
    expect(frames[0]).toMatchObject({ screenId: id, mime: 'image/jpeg', width: 1280, height: 800 });
    expect(s.remote.capabilities.frameStreaming).toBe('poll');
    expect(s.calls.filter((call) => call.endsWith('/screenshot')).length).toBeGreaterThanOrEqual(3);
    stop();
    await s.remote.closeScreen(id);
  });

  it('falls back to long-polling for events', async () => {
    const events: ComputerEvent[] = [];
    const off = s.remote.on((event) => events.push(event));
    await waitFor(() => s.logs.some((line) => line.includes('/v1/events?') && line.includes('waitMs')), 8000, 'the first events poll');
    await sleep(150);
    const id = (await s.remote.openScreen({ url: `${s.origin()}/research` })).id;
    await s.remote.closeScreen(id);
    await waitFor(() => events.some((event) => event.type === 'screen-closed' && event.screenId === id), 8000, 'screen-closed through polling');
    expect(events.some((event) => event.type === 'screen-opened')).toBe(true);
    off();
  });
});

describe('RemoteComputer state export and import', () => {
  it('moves the workspace and the signed-in browser to a fresh computer, without the password', async () => {
    const a = await startStack();
    const b = await startStack({ site: a.site });
    try {
      const id = (await a.remote.openScreen({ url: `${a.origin()}/login` })).id;
      await signIn(a, id);
      expect((await a.remote.pageInfo(id)).url).toBe(`${a.origin()}/dashboard`);
      await a.remote.writeFile('reports/q3.txt', encode('quarterly numbers'));

      const bundle = await a.remote.exportState();
      expect([bundle[0], bundle[1]]).toEqual([0x1f, 0x8b]);
      const raw = gunzipSync(bundle).toString('latin1');
      expect(raw).toContain('manifest.json');
      expect(raw).toContain('workspace/reports/q3.txt');
      expect(raw).toContain('browser/storage-state.json');
      expect(raw).not.toContain(DEMO_CREDENTIALS.password);

      const control = await b.remote.openScreen({ url: `${b.origin()}/dashboard` });
      expect(control.title).toBe('Acme Portal sign in'); // the second computer is signed out
      await expect(b.remote.importState(encode('this is not a state bundle'))).rejects.toMatchObject({ code: 'bad_request' });
      await b.remote.importState(bundle);
      expect(await b.remote.semantic(control.id, { type: 'navigate', url: `${b.origin()}/dashboard` })).toMatchObject({ ok: true, title: 'Acme dashboard' });
      expect(decode(await b.remote.readFile('reports/q3.txt'))).toBe('quarterly numbers');
      expect(a.logs.join('\n') + b.logs.join('\n')).not.toContain(DEMO_CREDENTIALS.password);
    } finally {
      await b.close();
      await a.close();
    }
  });
});

describe('RemoteComputer when the server cannot be used', () => {
  it('refuses a wrong token with the server code and keeps per-action calls from throwing', async () => {
    const s = await startStack();
    try {
      const transport = createFetchTransport({ baseUrl: s.baseUrl, headers: { authorization: 'Bearer wrong' }, retries: 0 });
      const intruder = new RemoteComputer({ id: 'intruder', backend: 'local-linux-desktop', transport });
      await expect(intruder.start()).rejects.toMatchObject({ code: 'unauthorized' });
      await expect(intruder.openScreen()).rejects.toMatchObject({ code: 'unauthorized' });
      await expect(intruder.exec('echo x')).rejects.toMatchObject({ code: 'unauthorized' });
      expect(await intruder.act('scr_1', [{ type: 'wait' }])).toMatchObject({ ok: false, failedIndex: 0, error: 'A valid computer token is required.' });
      expect(await intruder.fillSecret('scr_1', secret(CANARY))).toEqual({ ok: false, reason: 'unsupported', message: 'The secret could not be entered.' });
      expect(s.logs.join('\n')).not.toContain(CANARY);
    } finally {
      await s.close();
    }
  });

  it('answers a computer that is down with errors instead of throwing from act, fillSecret and status', async () => {
    const closedPort = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const transport = createFetchTransport({ baseUrl: `http://127.0.0.1:${closedPort}`, retries: 1, retryDelayMs: 5, timeoutMs: 2000 });
    const remote = new RemoteComputer({ id: 'down', backend: 'local-linux-desktop', transport });
    expect(await remote.act('scr_1', [{ type: 'click', x: 1, y: 1 }])).toMatchObject({ ok: false, failedIndex: 0, error: expect.any(String) });
    expect(await remote.semantic('scr_1', { type: 'back' })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(await remote.fillSecret('scr_1', secret(CANARY))).toEqual({ ok: false, reason: 'unsupported', message: 'The secret could not be entered.' });
    expect(await remote.status()).toMatchObject({ state: 'error', backend: 'local-linux-desktop' });
    await expect(remote.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
    await expect(remote.snapshot('scr_1')).rejects.toBeInstanceOf(BotdeskError);
  });
});
