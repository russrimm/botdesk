import { BotdeskError, Secret } from '@botdesk/shared';
import type { ComputerEvent } from '@botdesk/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertSessionApiBase, resolveComputer } from './endpoints';
import { W365Error } from './errors';
import { resolveFps } from './frame-feed';
import { TOKEN, createW365Harness, waitFor } from './harness';
import type { W365Harness } from './harness';
import { HttpSessionApi } from './session-api';
import type { CheckoutResult, McpPostClient, McpPostConfig, SessionApiConfig, W365SessionApi } from './types';
import { W365Computer } from './w365-computer';

let harness: W365Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Parameters<typeof createW365Harness>[0] = {}): Promise<W365Harness> {
  harness = await createW365Harness(options);
  return harness;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('W365Computer: identity, options and authentication', () => {
  it('advertises the pixel + semantic + shell, embed-takeover, ephemeral capability set', async () => {
    const { computer } = await setup();
    expect(computer.backend).toBe('w365-agents');
    expect(computer.capabilities).toEqual({
      pixel: true,
      semantic: true,
      shell: true,
      files: true,
      desktopApps: true,
      multiScreen: false,
      frameStreaming: 'poll',
      takeover: 'embed',
      state: 'ephemeral',
      serverSideSecrets: false,
    });
  });

  it('validates the options up front', () => {
    const base = { id: 'c', sessionApiBase: 'https://sessions.w365.example', poolId: 'pool', getToken: async () => 't' };
    expect(() => new W365Computer({ ...base, id: '' })).toThrow(/computer id/);
    expect(() => new W365Computer({ ...base, poolId: '' })).toThrow(/pool id/);
    expect(() => new W365Computer({ ...base, getToken: undefined as unknown as () => Promise<string> })).toThrow(/getToken/);
    expect(() => new W365Computer({ ...base, sessionApiBase: 'http://sessions.w365.example' })).toThrow(/https/);
    expect(() => new W365Computer({ ...base, sessionApiBase: 'not a url' })).toThrow(BotdeskError);
    expect(() => new W365Computer(base)).not.toThrow();
  });

  it('checks out with a bearer token, a UUID v4 idempotency key and the documented path and api-version', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    expect(fake.checkouts).toHaveLength(1);
    const [checkout] = fake.checkouts;
    expect(checkout?.method).toBe('POST');
    expect(checkout?.path).toBe(`/api/pools/${fake.poolId}/sessions`);
    expect(checkout?.query).toBe('?api-version=2.0');
    expect(checkout?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(checkout?.headers['x-ms-sessionid']).toMatch(UUID_V4);
    expect(checkout?.headers['user-object-id']).toBeUndefined();
  });

  it('chooses the session kind with headers: human, agentic and extra static headers', async () => {
    const human = await setup({ computer: { sessionKind: { kind: 'human', userObjectId: 'oid-human-1' }, headers: { 'x-partner': 'botdesk' } } });
    await human.computer.start();
    expect(human.fake.checkouts[0]?.headers).toMatchObject({ 'user-object-id': 'oid-human-1', 'x-partner': 'botdesk' });
    expect(human.fake.checkouts[0]?.headers['x-ms-authorization-auxiliary']).toBeUndefined();
    await human.close();

    const agentic = await setup({
      computer: { sessionKind: { kind: 'agentic', agentUserId: 'oid-agent-1', getAgentIdentityToken: async () => 'agent-identity-token' } },
    });
    await agentic.computer.start();
    expect(agentic.fake.checkouts[0]?.headers).toMatchObject({
      'user-object-id': 'oid-agent-1',
      'x-ms-authorization-auxiliary': 'Bearer agent-identity-token',
    });
  });

  it('runs the MCP handshake in order and sends the bearer token and computer id on every message', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    expect(fake.methods().slice(0, 4)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    expect(fake.calls()[0]?.tool).toBe('get_screen_size');
    const mcpRequests = fake.requests.filter((request) => request.path.endsWith('/mcp'));
    expect(mcpRequests.length).toBeGreaterThanOrEqual(4);
    for (const request of mcpRequests) {
      expect(request.method).toBe('POST');
      expect(request.path).toBe('/computers/cpc-1/mcp');
      expect(request.query).toBe('?api-version=1.0');
      expect(request.headers['authorization']).toBe(`Bearer ${TOKEN}`);
      expect(request.headers['x-ms-computerid']).toBe('cpc-1');
    }
    for (const raw of fake.rawBodies) expect(() => JSON.parse(raw) as unknown).not.toThrow();
  });

  it('fails with unauthorized on a rejected token, sends no MCP traffic and leaves nothing to check in', async () => {
    const { computer, fake } = await setup({ computer: { getToken: async () => 'wrong-token' } });
    await expect(computer.start()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fake.requests.filter((request) => request.path.includes('/mcp'))).toHaveLength(0);
    expect((await computer.status()).state).toBe('error');
    await computer.stop();
    expect(fake.checkins).toHaveLength(0);
  });

  it('does not leak identity-library error text when the token cannot be acquired', async () => {
    const { computer, fake } = await setup({
      computer: {
        getToken: async () => {
          throw new Error('AADSTS70011 for tenant 11111111-2222 secret-detail');
        },
      },
    });
    const failure = await computer.start().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BotdeskError);
    expect((failure as BotdeskError).message).not.toMatch(/AADSTS|secret-detail/);
    expect(fake.checkouts).toHaveLength(0);
  });
});

describe('W365Computer: checkout, device readiness and checkin', () => {
  it('retries a transient checkout failure with the SAME idempotency key', async () => {
    const { computer, fake } = await setup();
    fake.failCheckout({ status: 503, times: 2 });
    await computer.start();
    expect(fake.checkouts).toHaveLength(3);
    const keys = new Set(fake.checkouts.map((checkout) => checkout.headers['x-ms-sessionid']));
    expect(keys.size).toBe(1);
    expect(fake.sessions).toHaveLength(1);
  });

  it('is safe to retry after a lost checkout response: the service returns the same device', async () => {
    const { computer, fake } = await setup();
    fake.failCheckout({ dropAfterAllocate: true });
    await computer.start();
    expect(fake.checkouts).toHaveLength(2);
    expect(fake.checkouts[0]?.headers['x-ms-sessionid']).toBe(fake.checkouts[1]?.headers['x-ms-sessionid']);
    expect(fake.sessions).toHaveLength(1);
    expect((await computer.status()).state).toBe('running');
  });

  it('does not retry a refusal (403) and reports forbidden', async () => {
    const { computer, fake } = await setup();
    fake.failCheckout({ status: 403 });
    await expect(computer.start()).rejects.toMatchObject({ code: 'forbidden' });
    expect(fake.checkouts).toHaveLength(1);
  });

  it('reports an unknown pool and a checkout that did not succeed as computer_unavailable', async () => {
    const missing = await setup({ computer: { poolId: 'no-such-pool' } });
    await expect(missing.computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/pool/) });
    await missing.close();

    const failed = await setup({ fake: { status: 'Failed' } });
    await expect(failed.computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/did not succeed/) });
  });

  it('waits while the device is not ready (503) and then continues', async () => {
    const { computer, fake } = await setup();
    fake.notReady(2);
    await computer.start();
    expect(fake.methods().filter((method) => method === 'initialize')).toHaveLength(3);
    expect((await computer.status()).state).toBe('running');
  });

  it('gives up when the device never becomes ready and releases the session it checked out', async () => {
    const { computer, fake } = await setup({ computer: { deviceReadyTimeoutMs: 40, deviceReadyPollMs: 5 } });
    fake.notReady(10_000);
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(fake.sessions).toHaveLength(1);
    expect(fake.checkins).toHaveLength(1);
    expect(fake.sessions[0]?.released).toBe(true);
  });

  it('start() is idempotent and concurrent starts share one checkout', async () => {
    const { computer, fake } = await setup();
    await Promise.all([computer.start(), computer.start(), computer.start()]);
    await computer.start();
    expect(fake.checkouts).toHaveLength(1);
  });

  it('checks in on stop() with the session id the service returned, and stop() is idempotent', async () => {
    const { computer, fake, events } = await setup();
    const screen = await computer.openScreen();
    const sessionId = fake.latest().id;
    await computer.stop();
    await computer.stop();
    expect(fake.checkins).toHaveLength(1);
    const [checkin] = fake.checkins;
    expect(checkin?.method).toBe('DELETE');
    expect(checkin?.path).toBe(`/api/sessions/${sessionId}`);
    expect(checkin?.query).toBe('?api-version=2.0');
    expect(checkin?.headers['x-ms-sessionid']).toBe(sessionId);
    expect(checkin?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(fake.latest().released).toBe(true);
    expect((await computer.status()).state).toBe('stopped');
    expect(events).toContainEqual({ type: 'screen-closed', screenId: screen.id });
    expect(events.filter((event) => event.type === 'state').map((event) => (event as { state: string }).state)).toEqual(['starting', 'running', 'stopped']);
  });

  it('swallows a failed checkin and logs it without secrets', async () => {
    const { computer, fake, logs } = await setup();
    await computer.start();
    fake.failCheckin(500, 10);
    await expect(computer.stop()).resolves.toBeUndefined();
    expect(fake.checkins.length).toBeGreaterThanOrEqual(1);
    const warning = logs.find((entry) => entry.level === 'warn' && /Checkin failed/.test(entry.message));
    expect(warning?.meta).toEqual({ reason: 'unavailable' });
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('can be started again after stop() and checks out a new device', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    await computer.stop();
    await computer.start();
    expect(fake.sessions).toHaveLength(2);
    expect(fake.checkouts[0]?.headers['x-ms-sessionid']).not.toBe(fake.checkouts[1]?.headers['x-ms-sessionid']);
    expect((await computer.status()).state).toBe('running');
  });
});

describe('W365Computer: keep-alive and re-acquire', () => {
  it('sends a get_screen_size heartbeat while idle and stops after stop()', async () => {
    const { computer, fake } = await setup({ computer: { heartbeatMs: 40 } });
    await computer.start();
    const beats = (): number => fake.calls('get_screen_size').length;
    await waitFor(() => beats() >= 3, 3000, 'two heartbeats');
    await computer.stop();
    const after = beats();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(beats()).toBe(after);
  });

  it('re-acquires on a 404, retries an observation on the new Cloud PC and reports the reset through events', async () => {
    const { computer, fake, events } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    const first = fake.latest();
    fake.evict();
    const frame = await computer.screenshot(screen.id);
    expect(frame.width).toBe(1280);
    expect(fake.sessions).toHaveLength(2);
    expect(fake.checkouts[1]?.headers['x-ms-sessionid']).not.toBe(fake.checkouts[0]?.headers['x-ms-sessionid']);
    expect(computer.getSessionInfo()?.sessionId).toBe(fake.sessions[1]?.id);
    expect(computer.getSessionInfo()?.computerId).toBe('cpc-2');
    // The old device is released best-effort (the service answers 404 for an evicted session, which is fine).
    expect(fake.checkins.map((checkin) => checkin.headers['x-ms-sessionid'])).toContain(first.id);
    const states = events.filter((event): event is Extract<ComputerEvent, { type: 'state' }> => event.type === 'state');
    expect(states.map((event) => event.state)).toEqual(['starting', 'running', 'starting', 'running']);
    expect(states[2]?.detail).toMatch(/lost \(404\)/);
    expect(states[3]?.detail).toMatch(/new Cloud PC was acquired/);
    expect((await computer.status()).state).toBe('running');
  });

  it('does NOT replay an action on the new desktop: it fails with a reset message and nothing is clicked', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.evict();
    const result = await computer.act(screen.id, [{ type: 'click', x: 100, y: 100 }]);
    expect(result).toMatchObject({ ok: false, failedIndex: 0, error: expect.stringMatching(/desktop was reset/) });
    expect(fake.sessions).toHaveLength(2);
    expect(fake.sessions[1]?.pc.events).toEqual([]);
    expect(fake.sessions[0]?.pc.events).toEqual([]);
    // The next action runs on the new desktop.
    expect(await computer.act(screen.id, [{ type: 'click', x: 100, y: 100 }])).toEqual({ ok: true });
    expect(fake.sessions[1]?.pc.events).toHaveLength(1);
  });

  it('forgets snapshots and the Edge address after a re-acquire (the desktop is a new machine)', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    const snapshot = await computer.snapshot(screen.id);
    expect(snapshot.url).toBe('https://acme.test/login');
    fake.evict();
    expect(await computer.semantic(screen.id, { type: 'click', ref: 'e5' })).toMatchObject({ ok: false });
    const screens = await computer.listScreens();
    expect(screens[0]?.url).toBeUndefined();
    expect(await computer.semantic(screen.id, { type: 'click', ref: 'e5' })).toMatchObject({ ok: false, error: expect.stringMatching(/Take a snapshot first/) });
    expect(await computer.pageInfo(screen.id)).toEqual({ url: 'about:blank', title: '' });
  });

  it('gives up after repeated losses instead of checking out devices forever', async () => {
    const { computer, fake } = await setup({ computer: { maxReacquires: 1 } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.failMcp(404, { times: 1000 });
    await expect(computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable' });
    const checkouts = fake.checkouts.length;
    expect(checkouts).toBe(2);
    await expect(computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/giving up/) });
    expect(fake.checkouts).toHaveLength(checkouts);
    expect((await computer.status()).state).toBe('error');
  });

  it('does not re-acquire once stopped', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    await computer.stop();
    fake.evict();
    await expect(computer.screenshot(screen.id)).rejects.toBeInstanceOf(BotdeskError);
    expect(fake.checkouts).toHaveLength(1);
  });

  it('gives back a Cloud PC that was acquired while stop() was running', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let checkouts = 0;
    const sessionApiFactory = (config: SessionApiConfig): W365SessionApi => {
      const real = new HttpSessionApi(config);
      return {
        checkout: async (input) => {
          checkouts += 1;
          if (checkouts === 2) await gate;
          return real.checkout(input);
        },
        checkin: (input) => real.checkin(input),
      };
    };
    const { computer, fake } = await setup({ computer: { sessionApiFactory } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.evict();
    const pending = computer.screenshot(screen.id).catch((error: unknown) => error);
    await waitFor(() => checkouts === 2, 3000, 'the re-acquire to start');
    const stopped = computer.stop();
    open();
    await stopped;
    expect(await pending).toBeInstanceOf(BotdeskError);
    expect(fake.sessions).toHaveLength(2);
    expect(fake.sessions.every((session) => session.released || session.evicted)).toBe(true);
    expect((await computer.status()).state).toBe('stopped');
  });
});

describe('W365Computer: reliability of calls', () => {
  it('retries an observation after a 500 but never an action whose effect is unknown', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.failMcp(500, { when: (message) => message.tool === 'take_screenshot' });
    await computer.screenshot(screen.id);
    expect(fake.calls('take_screenshot')).toHaveLength(2);

    fake.failMcp(500, { when: (message) => message.tool === 'click' });
    const result = await computer.act(screen.id, [{ type: 'click', x: 300, y: 300 }]);
    expect(result).toMatchObject({ ok: false, failedIndex: 0 });
    expect(fake.calls('click')).toHaveLength(1);
  });

  it('does not retry an action that timed out (it may have run)', async () => {
    const { computer, fake } = await setup({ computer: { requestTimeoutMs: 100 } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.delay('click', 400);
    const result = await computer.act(screen.id, [{ type: 'click', x: 300, y: 300 }]);
    expect(result).toMatchObject({ ok: false, failedIndex: 0, error: expect.stringMatching(/did not answer in time/) });
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(fake.calls('click')).toHaveLength(1);
  });

  it('retries an action rejected with 429 because it provably did not run', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.failMcp(429, { when: (message) => message.tool === 'click' });
    expect(await computer.act(screen.id, [{ type: 'click', x: 300, y: 300 }])).toEqual({ ok: true });
    expect(fake.calls('click')).toHaveLength(2);
    expect(fake.pc.events.filter((event) => event.type === 'click')).toHaveLength(1);
  });

  it('serializes every desktop operation: the Cloud PC has one seat', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.delay('take_screenshot', 20);
    const frames = await Promise.all([computer.screenshot(screen.id), computer.screenshot(screen.id), computer.screenshot(screen.id)]);
    expect(frames.map((frame) => frame.seq)).toEqual([1, 2, 3]);
    expect(fake.maxInFlight).toBe(1);
  });

  it('passes a tool error to the model as text and reports tools the Cloud PC does not offer', async () => {
    const { computer, fake } = await setup({ fake: { disabledTools: ['drag_mouse'] } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.failTool('click', 'The target window is not responding.');
    expect(await computer.act(screen.id, [{ type: 'click', x: 300, y: 300 }])).toMatchObject({ ok: false, error: 'The target window is not responding.' });
    const drag = await computer.act(screen.id, [{ type: 'drag', path: [{ x: 10, y: 10 }, { x: 50, y: 50 }] }]);
    expect(drag).toMatchObject({ ok: false, error: expect.stringMatching(/does not offer the drag_mouse tool/) });
    expect(fake.calls('drag_mouse')).toHaveLength(0);
  });

  it('falls back to the documented catalog when tools/list cannot be read, and accepts SSE answers', async () => {
    const { computer, fake } = await setup({ fake: { toolsListFails: true, mcpFormat: 'sse', style: 'github' } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    expect((await computer.screenshot(screen.id)).mime).toBe('image/png');
    // Unknown schema: the spelling that the live gateway honors (it ignores deltaX and deltaY).
    await computer.act(screen.id, [{ type: 'scroll', x: 640, y: 400, scrollX: 0, scrollY: 300 }]);
    expect(fake.calls('scroll')[0]?.args).toEqual({ x: 640, y: 400, scrollY: 3 });
  });
});

describe('W365Computer: status, embed and session info', () => {
  it('reports stopped before start and running with the screen-share embed afterwards', async () => {
    const { computer, fake } = await setup();
    expect(await computer.status()).toEqual({ state: 'stopped', backend: 'w365-agents', screens: 0 });
    await computer.openScreen();
    const status = await computer.status();
    expect(status).toMatchObject({ state: 'running', backend: 'w365-agents', screens: 1, embed: { kind: 'w365-screenshare', url: `${fake.origin}/screenshare/cpc-1` } });
    expect(status.embed?.token).toBeUndefined();
    expect(Date.parse(status.startedAt ?? '')).not.toBeNaN();
    expect(computer.getSessionInfo()).toEqual({
      sessionId: fake.latest().id,
      computerUrl: `${fake.origin}/computers/cpc-1`,
      computerId: 'cpc-1',
      screenshareUrl: `${fake.origin}/screenshare/cpc-1`,
    });
  });

  it('adds a screen-share token only when a token provider is configured and survives its failure', async () => {
    const withToken = await setup({ computer: { getEmbedToken: async () => 'share-token-1' } });
    await withToken.computer.start();
    expect((await withToken.computer.status()).embed?.token).toBe('share-token-1');
    await withToken.close();

    const failing = await setup({
      computer: {
        getEmbedToken: async () => {
          throw new Error('mint failed for tenant x');
        },
      },
    });
    await failing.computer.start();
    const status = await failing.computer.status();
    expect(status.embed?.token).toBeUndefined();
    expect(status.embed?.url).toContain('/screenshare/');
    expect(JSON.stringify(failing.logs)).not.toContain('tenant x');
  });

  it('has no embed when the service returns no screen-share URL', async () => {
    const { computer } = await setup({ fake: { screenshare: false } });
    await computer.start();
    expect((await computer.status()).embed).toBeUndefined();
  });
});

describe('W365Computer: where bearer tokens may be sent', () => {
  const checkoutFor = (computerUrl: string): CheckoutResult => ({ sessionId: 'sess-1', computerUrl, screenshareUrl: undefined, status: 'Succeeded' });
  const options = { sessionApiBase: 'https://sessions.w365.example', mcpApiVersion: '1.0' };

  it('accepts hosts of the session API domain, allow-listed hosts and loopback; refuses everything else', () => {
    expect(resolveComputer(checkoutFor('https://eu.pcs.w365.example/computers/c1'), options)).toMatchObject({
      computerId: 'c1',
      computerUrl: 'https://eu.pcs.w365.example/computers/c1',
      mcpUrl: 'https://eu.pcs.w365.example/computers/c1/mcp?api-version=1.0',
    });
    expect(() => resolveComputer(checkoutFor('https://attacker.example/computers/c1'), options)).toThrow(/unexpected host/);
    expect(resolveComputer(checkoutFor('https://pcs.other.example/computers/c1'), { ...options, allowedHosts: ['*.other.example'] }).computerId).toBe('c1');
    expect(() => resolveComputer(checkoutFor('http://eu.pcs.w365.example/computers/c1'), options)).toThrow(/unexpected host/);
    expect(resolveComputer(checkoutFor('http://127.0.0.1:8080/computers/c1'), options).computerId).toBe('c1');
    expect(() => resolveComputer(checkoutFor('https://eu.pcs.w365.example/other/c1'), options)).toThrow(/computer id/);
    expect(() => resolveComputer(checkoutFor('not a url'), options)).toThrow(/not valid/);
    expect(
      resolveComputer(checkoutFor('https://attacker.example/x'), { ...options, overrides: { computerUrl: 'https://proxy.local/computers/c9', computerId: 'c9' } }),
    ).toMatchObject({ computerId: 'c9', mcpUrl: 'https://proxy.local/computers/c9/mcp?api-version=1.0' });
  });

  it('normalizes and validates the session API base', () => {
    expect(assertSessionApiBase('https://sessions.w365.example/')).toBe('https://sessions.w365.example');
    expect(assertSessionApiBase('http://127.0.0.1:9000')).toBe('http://127.0.0.1:9000');
    expect(() => assertSessionApiBase('http://sessions.w365.example')).toThrow(/https/);
    expect(() => assertSessionApiBase('::')).toThrow(BotdeskError);
  });

  it('never contacts a computer URL on an untrusted host', async () => {
    const mcpFactory = vi.fn((_config: McpPostConfig): McpPostClient => {
      throw new Error('must not be reached');
    });
    const checkin = vi.fn(async () => undefined);
    const api: W365SessionApi = { checkout: async () => checkoutFor('https://attacker.example/computers/c1'), checkin };
    const computer = new W365Computer({
      id: 'trust-test',
      sessionApiBase: 'https://sessions.w365.example',
      poolId: 'pool',
      getToken: async () => TOKEN,
      sessionApiFactory: () => api,
      mcpClientFactory: mcpFactory,
      retry: { attempts: 1 },
    });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/unexpected host/) });
    expect(mcpFactory).not.toHaveBeenCalled();
    // The device that was checked out is given back rather than left to idle for 30 minutes.
    expect(checkin).toHaveBeenCalledWith({ sessionId: 'sess-1' });
  });

  it('releases the Cloud PC when the handshake fails after a successful checkout', async () => {
    const checkin = vi.fn(async () => undefined);
    const api: W365SessionApi = { checkout: async () => checkoutFor('https://eu.pcs.w365.example/computers/c1'), checkin };
    const client: McpPostClient = {
      initialize: async () => {
        throw new W365Error('The Cloud PC rejected initialize.', { kind: 'rejected', executed: 'no' });
      },
      listTools: async () => [],
      callTool: async () => ({ isError: false, content: [] }),
    };
    const computer = new W365Computer({
      id: 'handshake-test',
      sessionApiBase: 'https://sessions.w365.example',
      poolId: 'pool',
      getToken: async () => TOKEN,
      sessionApiFactory: () => api,
      mcpClientFactory: () => client,
      retry: { attempts: 1 },
    });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(checkin).toHaveBeenCalledTimes(1);
    expect(computer.getSessionInfo()).toBeUndefined();
  });

  it('hands the right urls to a custom MCP client', async () => {
    const seen: McpPostConfig[] = [];
    const client: McpPostClient = {
      initialize: async () => undefined,
      listTools: async () => [],
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"width":1600,"height":900}' }] }),
    };
    const api: W365SessionApi = {
      checkout: async () => checkoutFor('https://eu.pcs.w365.example/computers/c42'),
      checkin: async () => undefined,
    };
    const computer = new W365Computer({
      id: 'factory-test',
      sessionApiBase: 'https://sessions.w365.example',
      poolId: 'pool',
      getToken: async () => TOKEN,
      sessionApiFactory: () => api,
      mcpClientFactory: (config) => {
        seen.push(config);
        return client;
      },
    });
    const screen = await computer.openScreen({ kind: 'desktop' });
    expect(seen[0]).toMatchObject({ url: 'https://eu.pcs.w365.example/computers/c42/mcp?api-version=1.0', computerId: 'c42' });
    expect(screen).toMatchObject({ width: 1600, height: 900 });
    await computer.stop();
  });
});

describe('W365Computer: screens and control', () => {
  it('opens browser screens that share the one desktop, with distinct ids and labels', async () => {
    const { computer, events } = await setup();
    const a = await computer.openScreen({ botId: 'bot-1' });
    const b = await computer.openScreen({ label: 'Second' });
    expect(a.id).not.toBe(b.id);
    expect(a).toMatchObject({ kind: 'browser', label: 'Screen 1', width: 1280, height: 800, controller: 'idle', botId: 'bot-1' });
    expect(b).toMatchObject({ kind: 'browser', label: 'Second' });
    expect((await computer.listScreens()).map((screen) => screen.id)).toEqual([a.id, b.id]);
    expect(events.filter((event) => event.type === 'screen-opened')).toHaveLength(2);
    await computer.closeScreen(a.id);
    await computer.closeScreen(a.id);
    expect((await computer.listScreens()).map((screen) => screen.id)).toEqual([b.id]);
    expect(events).toContainEqual({ type: 'screen-closed', screenId: a.id });
  });

  it('allows one desktop screen only and caps the number of screens', async () => {
    const { computer } = await setup({ computer: { maxScreens: 3 } });
    await computer.openScreen({ kind: 'desktop' });
    await expect(computer.openScreen({ kind: 'desktop' })).rejects.toMatchObject({ code: 'conflict' });
    await computer.openScreen();
    await computer.openScreen();
    await expect(computer.openScreen()).rejects.toMatchObject({ code: 'limit_exceeded' });
  });

  it('answers unknown screens without throwing from result-returning methods', async () => {
    const { computer } = await setup();
    await computer.start();
    expect(await computer.act('nope', [{ type: 'screenshot' }])).toEqual({ ok: false, error: 'screen_not_found' });
    expect(await computer.semantic('nope', { type: 'back' })).toEqual({ ok: false, error: 'screen_not_found' });
    expect(await computer.fillSecret('nope', { value: new Secret('x'), kind: 'text', allowedDomains: ['acme.test'] })).toMatchObject({
      ok: false,
      reason: 'target_not_found',
    });
    await expect(computer.screenshot('nope')).rejects.toMatchObject({ code: 'not_found' });
    expect(() => computer.getController('nope')).toThrow(BotdeskError);
  });

  it('gates every mutation while a human controls the screen and sends nothing', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    await computer.snapshot(screen.id);
    computer.setController(screen.id, 'human');
    expect(computer.getController(screen.id)).toBe('human');
    const before = fake.calls().length;
    expect(await computer.semantic(screen.id, { type: 'click', ref: 'e5' })).toMatchObject({ ok: false, error: 'screen_controlled_by_human', url: 'https://acme.test/login' });
    expect(await computer.act(screen.id, [{ type: 'click', x: 100, y: 100 }])).toMatchObject({ ok: false, failedIndex: 0, error: 'screen_controlled_by_human' });
    const { Secret } = await import('@botdesk/shared');
    expect(await computer.fillSecret(screen.id, { value: new Secret('x'), kind: 'text', allowedDomains: ['acme.test'] })).toEqual({
      ok: false,
      reason: 'unsupported',
      message: 'screen_controlled_by_human',
    });
    expect(fake.calls('click')).toHaveLength(0);
    expect(fake.calls('browser_click_ref')).toHaveLength(0);
    expect(fake.calls('browser_type')).toHaveLength(0);
    // Observations stay available to the supervisor UI.
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    expect((await computer.snapshot(screen.id)).url).toBe('https://acme.test/login');
    expect(fake.calls().length).toBeGreaterThan(before);
    computer.setController(screen.id, 'agent');
    expect(await computer.semantic(screen.id, { type: 'hover', ref: 'e5' })).toMatchObject({ ok: true });
    expect(() => computer.setController(screen.id, 'robot' as 'agent')).toThrow(BotdeskError);
  });

  it('takes no input events (the vendor viewer is embedded) and has no hit-testing', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    const before = fake.calls().length;
    await expect(computer.handleInput(screen.id, { type: 'mouse', action: 'click', x: 10, y: 10 })).resolves.toBeUndefined();
    expect(await computer.describeAt(screen.id, 10, 10)).toBeNull();
    expect(fake.calls()).toHaveLength(before);
  });

  it('computes polling rates within bounds', () => {
    expect(resolveFps(undefined, 1, 2)).toBe(1);
    expect(resolveFps(0, 1, 2)).toBe(1);
    expect(resolveFps(-5, 1, 2)).toBe(1);
    expect(resolveFps(1000, 1, 2)).toBe(2);
    expect(resolveFps(0.01, 1, 2)).toBe(0.1);
  });
});
