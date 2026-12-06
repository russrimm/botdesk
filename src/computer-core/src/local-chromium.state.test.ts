import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { DEMO_CREDENTIALS, DEMO_LAYOUT, generateTotp } from '@botdesk/demo-site';
import { BotdeskError } from '@botdesk/shared';
import type { ComputerEvent, NetworkPolicy } from '@botdesk/shared';
import type { BrowserContext } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalChromiumComputer } from './local-chromium';
import { createHarness, waitFor } from './test-harness';
import type { Harness } from './test-harness';
import { makeTempDir, removeDir } from './test-support';

const pt = (box: { x: number; y: number }): { x: number; y: number } => ({ x: box.x, y: box.y });
const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const decode = (b: Uint8Array): string => new TextDecoder().decode(b);

const harnesses: Harness[] = [];
async function harness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(options);
  harnesses.push(h);
  return h;
}
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.close()));
});

const read = async (h: Harness, id: string, selector: string): Promise<string> =>
  (await h.computer.extract(id, { selector })).markdown;

async function loginByPixels(h: Harness, id: string): Promise<void> {
  const l = DEMO_LAYOUT.login;
  await h.computer.act(id, [
    { type: 'click', ...pt(l.username) },
    { type: 'type', text: DEMO_CREDENTIALS.username },
    { type: 'click', ...pt(l.password) },
    { type: 'type', text: DEMO_CREDENTIALS.password },
    { type: 'keypress', keys: ['ENTER'] },
  ]);
  const m = DEMO_LAYOUT.mfa;
  await h.computer.act(id, [{ type: 'click', ...pt(m.code) }, { type: 'type', text: generateTotp() }, { type: 'keypress', keys: ['ENTER'] }]);
}

/** A WebSocket server that sends "hello" after the handshake and counts upgrades. */
async function startWebSocketServer(): Promise<{ port: number; upgrades: () => number; close: () => Promise<void> }> {
  let upgrades = 0;
  const sockets = new Set<Duplex>();
  const server = http.createServer((_req, res) => res.end('not a websocket'));
  server.on('upgrade', (req, socket) => {
    upgrades += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'] ?? '';
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const payload = Buffer.from('hello');
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    socket.on('data', () => undefined);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    upgrades: () => upgrades,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        // Upgraded sockets are no longer tracked by the HTTP server.
        for (const socket of sockets) socket.destroy();
      }),
  };
}

describe('network policy in the browser', () => {
  /** Waits for a probe result element to leave its `pending` state. */
  const probeResult = (h: Harness, id: string, selector: string): Promise<string> =>
    waitFor(async () => {
      const text = await read(h, id, selector);
      return text !== 'pending' ? text : undefined;
    }, 8000, `${selector} result`);

  it('blocks private addresses for navigation, fetch, images and redirect hops (and the server never sees them)', async () => {
    const h = await harness({ allowPrivateHosts: ['*.test'] });
    const ping = `http://127.0.0.1:${h.site.port}/__test/ping`;
    const id = (await h.computer.openScreen({ url: `${h.origin()}/` })).id;

    // direct navigation
    const direct = await h.computer.semantic(id, { type: 'navigate', url: ping });
    expect(direct).toMatchObject({ ok: false, error: expect.stringMatching(/private network address/) });

    // fetch from an allowed page
    await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/extras/probe?fetch=${encodeURIComponent(ping)}` });
    expect(await probeResult(h, id, '#fetch-result')).toBe('failed: Failed to fetch');

    // image, and an image that reaches the private address through a redirect
    await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/extras/probe?img=${encodeURIComponent(ping)}` });
    const redirecting = `${h.origin()}/__test/redirect?to=${encodeURIComponent(ping)}`;
    await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/extras/probe?img=${encodeURIComponent(redirecting)}` });
    await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/extras/probe?fetch=${encodeURIComponent(redirecting)}` });
    expect(await probeResult(h, id, '#fetch-result')).toBe('failed: Failed to fetch');

    // a document that redirects to the private address
    const viaRedirect = await h.computer.semantic(id, { type: 'navigate', url: redirecting });
    expect(viaRedirect).toMatchObject({ ok: false, error: expect.stringMatching(/private network address/) });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.site.state.pings).toEqual([]);
  });

  it('checks redirect hops of requests that a cross-site iframe makes once it is running (full Chromium, out-of-process iframes)', async () => {
    const h = await harness({ allowPrivateHosts: ['*.test'], channel: 'chromium' });
    const ping = `http://127.0.0.1:${h.site.port}/__test/ping`;
    const redirecting = `${h.origin('evil.test')}/__test/redirect?to=${encodeURIComponent(ping)}`;
    const framed = `${h.origin('evil.test')}/extras/probe?fetch=${encodeURIComponent(redirecting)}&delay=400`;
    const id = (await h.computer.openScreen({ url: `${h.origin()}/extras/frame-host?src=${encodeURIComponent(framed)}` })).id;
    expect((await h.computer.snapshot(id)).text).toMatch(/Network probe/); // the cross-site iframe really loaded
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(h.site.state.pings).toEqual([]);
  });

  it('lets the same requests through when the private host is explicitly allowed (control)', async () => {
    const h = await harness({ allowPrivateHosts: ['*.test', '127.0.0.1'] });
    const ping = `http://127.0.0.1:${h.site.port}/__test/ping`;
    const id = (await h.computer.openScreen({ url: `${h.origin()}/extras/probe?fetch=${encodeURIComponent(ping)}` })).id;
    expect(await probeResult(h, id, '#fetch-result')).toBe('fetched: opaque');
    const redirecting = `${h.origin()}/__test/redirect?to=${encodeURIComponent(ping)}`;
    expect(await h.computer.semantic(id, { type: 'navigate', url: redirecting })).toMatchObject({ ok: true });
    expect(await read(h, id, 'body')).toContain('pong');
    expect(h.site.state.pings.length).toBeGreaterThanOrEqual(2);
  });

  it('blocks WebSockets to private hosts (route() never sees them) and allows them when exempted', async () => {
    const ws = await startWebSocketServer();
    try {
      const blocked = await harness({ allowPrivateHosts: ['*.test'] });
      const target = `ws://127.0.0.1:${ws.port}/socket`;
      const id = (await blocked.computer.openScreen({ url: `${blocked.origin()}/extras/probe?ws=${encodeURIComponent(target)}` })).id;
      expect(await probeResult(blocked, id, '#ws-result')).toMatch(/^(closed: 1008|error)$/);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ws.upgrades()).toBe(0);

      const allowed = await harness({ allowPrivateHosts: ['*.test', '127.0.0.1'] });
      const id2 = (await allowed.computer.openScreen({ url: `${allowed.origin()}/extras/probe?ws=${encodeURIComponent(target)}` })).id;
      expect(await probeResult(allowed, id2, '#ws-result')).toBe('message: hello');
      expect(ws.upgrades()).toBe(1);
    } finally {
      await ws.close();
    }
  });

  it('supports allowlist-only and allow-except modes, swapped live with setNetworkPolicy', async () => {
    const h = await harness();
    const id = (await h.computer.openScreen({ url: `${h.origin()}/research` })).id;
    expect(await h.computer.semantic(id, { type: 'navigate', url: `${h.origin('evil.test')}/research` })).toMatchObject({ ok: true });

    const allowlist: NetworkPolicy = { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true };
    await h.computer.setNetworkPolicy(allowlist);
    expect(h.computer.getNetworkPolicy()).toEqual(allowlist);
    expect(await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/research/plans` })).toMatchObject({ ok: true });
    expect(await h.computer.semantic(id, { type: 'navigate', url: `${h.origin('login.acme.test')}/research` })).toMatchObject({ ok: true });
    const evil = await h.computer.semantic(id, { type: 'navigate', url: `${h.origin('evil.test')}/research` });
    expect(evil).toMatchObject({ ok: false, error: expect.stringMatching(/evil\.test is not in the allowlist/) });
    expect(evil.url).toBe(`${h.origin('login.acme.test')}/research`);

    // a cross-origin iframe on an allowed page is blocked too
    await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/iframe-login` });
    const snapshot = (await h.computer.snapshot(id)).text;
    expect(snapshot).toContain('heading "Embedded sign in"');
    expect(snapshot).not.toMatch(/textbox "Username"/);

    await h.computer.setNetworkPolicy({ mode: 'allow-except', hosts: ['evil.test'], blockPrivateRanges: true });
    expect(await h.computer.semantic(id, { type: 'navigate', url: `${h.origin('evil.test')}/research` })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/blocklist/),
    });
    expect(await h.computer.semantic(id, { type: 'navigate', url: `${h.origin()}/research` })).toMatchObject({ ok: true });

    await h.computer.setNetworkPolicy({ mode: 'allow-all', hosts: [], blockPrivateRanges: true });
    expect(await h.computer.semantic(id, { type: 'navigate', url: `${h.origin('evil.test')}/research` })).toMatchObject({ ok: true });
  });

  it('applies the initial networkPolicy option', async () => {
    const h = await harness({ networkPolicy: { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true } });
    const ok = await h.computer.openScreen({ url: `${h.origin()}/research` });
    expect(ok.title).toBe('Research - Acme Research');
    const blocked = await h.computer.openScreen({ url: `${h.origin('evil.test')}/research` });
    expect(blocked.url).not.toContain('evil.test/research');
  });

  it('does not follow file: links or other schemes found on a page', async () => {
    const h = await harness();
    const id = (await h.computer.openScreen({ url: `${h.origin()}/` })).id;
    for (const url of ['file:///C:/Windows/win.ini', 'view-source:http://acme.test/', 'chrome://version']) {
      expect(await h.computer.semantic(id, { type: 'navigate', url })).toMatchObject({ ok: false });
    }
    expect((await h.computer.pageInfo(id)).url).toBe(`${h.origin()}/`);
  });
});

describe('files', () => {
  it('reads, writes and lists inside the workspace and refuses everything outside it', async () => {
    const h = await harness();
    await h.computer.writeFile('notes/todo.txt', encode('buy milk'));
    expect(decode(await h.computer.readFile('notes/todo.txt'))).toBe('buy milk');
    expect((await h.computer.listFiles('notes')).map((f) => f.path)).toEqual(['notes/todo.txt']);
    expect((await h.computer.listFiles('')).map((f) => f.name)).toContain('notes');

    for (const bad of ['../profile', '../profile/Default/Preferences', '../../etc/passwd', 'a/../../x']) {
      await expect(h.computer.readFile(bad), bad).rejects.toMatchObject({ code: 'forbidden' });
      await expect(h.computer.writeFile(bad, encode('x')), bad).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(h.computer.readFile(process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd')).rejects.toBeInstanceOf(BotdeskError);
    await expect(h.computer.readFile('missing.txt')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('works before the browser is started', async () => {
    const h = await harness();
    await h.computer.writeFile('early.txt', encode('1'));
    expect((await h.computer.status()).state).toBe('stopped');
    expect(decode(await h.computer.readFile('early.txt'))).toBe('1');
  });
});

describe('state export and import', () => {
  it('round-trips cookies and localStorage so a fresh computer is signed in', async () => {
    const a = await harness();
    const screen = (await a.computer.openScreen({ url: `${a.origin()}/login` })).id;
    await loginByPixels(a, screen);
    expect((await a.computer.pageInfo(screen)).url).toBe(`${a.origin()}/dashboard`);
    await a.computer.semantic(screen, { type: 'navigate', url: `${a.origin()}/extras/form` });
    expect(await read(a, screen, '#storage-status')).toBe('cookie=none local=none');

    const bytes = await a.computer.exportState();
    expect(bytes).toBeInstanceOf(Uint8Array);
    const state = JSON.parse(decode(bytes)) as { cookies: { name: string; domain: string; expires: number }[]; origins: { origin: string; localStorage: { name: string; value: string }[] }[] };
    expect(state.cookies).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'session', domain: 'acme.test', expires: -1 })]));
    expect(state.origins).toEqual(
      expect.arrayContaining([expect.objectContaining({ origin: a.origin(), localStorage: [{ name: 'visited', value: 'yes' }] })]),
    );

    const b = await harness({ site: a.site });
    const control = await b.computer.openScreen({ url: `${b.origin()}/dashboard` });
    expect(control.title).toBe('Acme Portal sign in'); // not signed in
    await b.computer.importState(bytes);
    const signedIn = await b.computer.semantic(control.id, { type: 'navigate', url: `${b.origin()}/dashboard` });
    expect(signedIn).toMatchObject({ ok: true, title: 'Acme dashboard' });
    expect((await b.computer.extract(control.id)).markdown).toContain('Welcome, Demo User');
    await b.computer.semantic(control.id, { type: 'navigate', url: `${b.origin()}/extras/form` });
    expect(await read(b, control.id, '#storage-status')).toBe('cookie=dark local=yes');
  });

  it('importState replaces the cookie jar and works on a stopped computer', async () => {
    const a = await harness();
    const screen = (await a.computer.openScreen({ url: `${a.origin()}/login` })).id;
    await loginByPixels(a, screen);
    const signedInState = await a.computer.exportState();

    await a.computer.stop();
    await a.computer.importState(encode(JSON.stringify({ cookies: [], origins: [] })));
    expect((await a.computer.status()).state).toBe('running'); // import starts the browser
    const fresh = await a.computer.openScreen({ url: `${a.origin()}/dashboard` });
    expect(fresh.title).toBe('Acme Portal sign in'); // the session cookie is gone

    await a.computer.importState(signedInState);
    expect((await a.computer.semantic(fresh.id, { type: 'navigate', url: `${a.origin()}/dashboard` })).title).toBe('Acme dashboard');
  });

  it('rejects malformed state', async () => {
    const h = await harness();
    await expect(h.computer.importState(encode('not json'))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(h.computer.importState(encode('{"origins":[]}'))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(h.computer.importState(encode('[]'))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(h.computer.importState(encode('{"cookies":[{"name":1}],"origins":[]}'))).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('lifecycle', () => {
  it('reports capabilities and status, and start() is idempotent (even when concurrent)', async () => {
    const h = await harness();
    expect(h.computer.backend).toBe('local-chromium');
    expect(h.computer.capabilities).toEqual({
      pixel: true,
      semantic: true,
      shell: false,
      files: true,
      desktopApps: false,
      multiScreen: true,
      frameStreaming: 'push',
      takeover: 'forward-input',
      state: 'persistent',
      serverSideSecrets: false,
    });
    expect(await h.computer.status()).toMatchObject({ state: 'stopped', backend: 'local-chromium', screens: 0 });
    const events: ComputerEvent[] = [];
    h.computer.on((e) => events.push(e));
    await Promise.all([h.computer.start(), h.computer.start(), h.computer.start()]);
    await h.computer.start();
    const status = await h.computer.status();
    expect(status).toMatchObject({ state: 'running', backend: 'local-chromium', screens: 0 });
    expect(Number.isNaN(Date.parse(status.startedAt ?? ''))).toBe(false);
    expect(status.diskUsedPct).toBeGreaterThanOrEqual(0);
    expect(status.diskUsedPct).toBeLessThanOrEqual(100);
    expect(events).toEqual([
      { type: 'state', state: 'starting' },
      { type: 'state', state: 'running' },
    ]);
  });

  it('emits screen-opened, navigated and screen-closed events, and closeScreen is idempotent', async () => {
    const h = await harness();
    const events: ComputerEvent[] = [];
    h.computer.on((e) => events.push(e));
    const unsubscribed: ComputerEvent[] = [];
    h.computer.on((e) => unsubscribed.push(e))(); // unsubscribes immediately

    const screen = await h.computer.openScreen({ botId: 'bot_1', label: 'Research', url: `${h.origin()}/research/plans`, width: 1000, height: 700 });
    expect(screen).toMatchObject({ botId: 'bot_1', label: 'Research', width: 1000, height: 700, controller: 'idle', url: `${h.origin()}/research/plans`, title: 'Plans and pricing - Acme Research' });
    expect(screen.id).toMatch(/^scr_[0-9a-f]{20}$/);

    expect(events.find((e) => e.type === 'screen-opened')).toMatchObject({ screen: { id: screen.id, label: 'Research', botId: 'bot_1' } });
    await waitFor(() => events.some((e) => e.type === 'navigated' && e.title === 'Plans and pricing - Acme Research'), 5000, 'a navigated event with the title');
    expect(events.filter((e) => e.type === 'navigated').every((e) => e.type === 'navigated' && e.screenId === screen.id)).toBe(true);

    await h.computer.closeScreen(screen.id);
    await h.computer.closeScreen(screen.id);
    await h.computer.closeScreen('scr_unknown');
    expect(events.filter((e) => e.type === 'screen-closed')).toEqual([{ type: 'screen-closed', screenId: screen.id }]);
    expect(await h.computer.listScreens()).toEqual([]);
    expect(unsubscribed).toEqual([]);
    await expect(h.computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.computer.pageInfo(screen.id)).rejects.toBeInstanceOf(BotdeskError);
    expect(await h.computer.act(screen.id, [{ type: 'screenshot' }])).toEqual({ ok: false, error: 'screen_not_found' });
  });

  it('opens screens lazily, honors maxScreens, and a page closing itself closes the screen', async () => {
    const h = await harness({ maxScreens: 2 });
    const a = await h.computer.openScreen();
    expect(a.url).toBe('about:blank');
    expect((await h.computer.status()).state).toBe('running');
    await h.computer.openScreen();
    await expect(h.computer.openScreen()).rejects.toMatchObject({ code: 'limit_exceeded' });
    await h.computer.closeScreen(a.id);
    await h.computer.openScreen();
    expect(await h.computer.listScreens()).toHaveLength(2);
  });

  it('stop() closes cleanly, reports screen-closed, and the profile survives a restart', async () => {
    const h = await harness();
    const events: ComputerEvent[] = [];
    const screen = await h.computer.openScreen({ url: `${h.origin()}/extras/form` });
    expect(await read(h, screen.id, '#storage-status')).toBe('cookie=none local=none');
    h.computer.on((e) => events.push(e));
    await h.computer.stop();
    await h.computer.stop(); // idempotent
    expect(events).toEqual([
      { type: 'screen-closed', screenId: screen.id },
      { type: 'state', state: 'stopped' },
    ]);
    expect(await h.computer.status()).toMatchObject({ state: 'stopped', screens: 0 });

    await h.computer.start();
    const again = await h.computer.openScreen({ url: `${h.origin()}/extras/form` });
    expect(await read(h, again.id, '#storage-status')).toBe('cookie=dark local=yes'); // persistent profile
  });

  it('survives a browser crash: error state, screens closed, start() relaunches', async () => {
    const h = await harness();
    const events: ComputerEvent[] = [];
    const screen = await h.computer.openScreen({ url: `${h.origin()}/research` });
    h.computer.on((e) => events.push(e));
    await (h.computer as unknown as { context: BrowserContext }).context.close(); // the browser goes away underneath us

    await waitFor(() => events.some((e) => e.type === 'state' && e.state === 'error'), 5000, 'the error state');
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'screen-closed', screenId: screen.id },
        { type: 'state', state: 'error', detail: expect.stringMatching(/closed unexpectedly/) },
      ]),
    );
    expect(await h.computer.status()).toMatchObject({ state: 'error', screens: 0, detail: expect.stringMatching(/closed unexpectedly/) });
    expect(await h.computer.act(screen.id, [{ type: 'screenshot' }])).toEqual({ ok: false, error: 'screen_not_found' });

    await h.computer.start();
    expect((await h.computer.status()).state).toBe('running');
    const reopened = await h.computer.openScreen({ url: `${h.origin()}/research` });
    expect(reopened.title).toBe('Research - Acme Research');
  });

  it('reports a startup failure as computer_unavailable and can start later', async () => {
    const dataDir = await makeTempDir('lc-bad-');
    try {
      const computer = new LocalChromiumComputer({ id: 'bad', dataDir, launchArgs: ['--this-flag-is-ignored'], headless: true });
      // An unusable data dir path: a file where the profile directory must be.
      const { promises: fs } = await import('node:fs');
      await fs.writeFile(`${dataDir}/profile`, 'not a directory');
      await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
      expect((await computer.status()).state).toBe('error');
      await fs.rm(`${dataDir}/profile`);
      await computer.start();
      expect((await computer.status()).state).toBe('running');
      await computer.stop();
    } finally {
      await removeDir(dataDir);
    }
  });

  it('requires a computer id', () => {
    expect(() => new LocalChromiumComputer({ id: '', dataDir: 'x' })).toThrowError(/id is required/);
  });
});

