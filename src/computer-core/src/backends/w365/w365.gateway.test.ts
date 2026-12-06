import { BotdeskError } from '@botdesk/shared';
import type { ComputerEvent } from '@botdesk/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { W365Error } from './errors';
import { FakeW365Service } from './fake-server';
import { GatewayMcpClient, discoverGatewayScope, gatewayUrlFor, parseSessionId } from './gateway';
import type { GatewayMcpConfig } from './gateway';
import { TOKEN, createW365Harness, waitFor } from './harness';
import type { W365Harness } from './harness';
import type { ToolResult } from './types';
import { W365Computer } from './w365-computer';

const START = 'mcp_W365ComputerUse_StartSession';
const END = 'mcp_W365ComputerUse_EndSession';

let harness: W365Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function setup(options: Omit<NonNullable<Parameters<typeof createW365Harness>[0]>, 'route'> = {}): Promise<W365Harness> {
  harness = await createW365Harness({ ...options, route: 'gateway' });
  return harness;
}

const gatewayRequests = (fake: FakeW365Service) => fake.requests.filter((request) => request.path === fake.gateway.path);

const result = (parts: Record<string, unknown>[], extra: Partial<ToolResult> = {}): ToolResult => ({ isError: false, content: parts.map((part) => ({ type: 'text', ...part })), ...extra });

describe('W365Computer on the gateway route: options and capabilities', () => {
  it('advertises the session API route capability set, except that there is no take-over', async () => {
    const { computer } = await setup();
    expect(computer.capabilities).toEqual({
      pixel: true,
      semantic: true,
      shell: true,
      files: true,
      desktopApps: true,
      multiScreen: false,
      frameStreaming: 'poll',
      takeover: 'none',
      state: 'ephemeral',
      serverSideSecrets: false,
    });
  });

  it('needs neither a pool id nor a session API base, and still validates everything else', () => {
    const base = { id: 'c', gateway: { url: 'https://agent365.svc.cloud.microsoft/agents/tenants/t/servers/mcp_W365ComputerUse' }, getToken: async () => 't' };
    expect(() => new W365Computer(base)).not.toThrow();
    expect(() => new W365Computer({ ...base, id: '' })).toThrow(/computer id/);
    expect(() => new W365Computer({ ...base, getToken: undefined as unknown as () => Promise<string> })).toThrow(/getToken/);
    expect(() => new W365Computer({ ...base, gateway: { url: 'http://agent365.example/agents' } })).toThrow(/https/);
    expect(() => new W365Computer({ ...base, gateway: { url: 'not a url' } })).toThrow(BotdeskError);
    // Without the gateway the session API options stay mandatory.
    expect(() => new W365Computer({ id: 'c', getToken: async () => 't' })).toThrow(/pool id/);
    expect(() => new W365Computer({ id: 'c', poolId: 'p', getToken: async () => 't' })).toThrow(/session API base/);
  });
});

describe('W365Computer on the gateway route: start, tools and stop', () => {
  it('connects, starts a session and reads the catalog, with a bearer token on every request and the MCP session id on every POST after initialize', async () => {
    const { computer, fake, tokenCalls } = await setup();
    await computer.start();
    expect(fake.methods().slice(0, 5)).toEqual(['initialize', 'notifications/initialized', 'tools/call', 'tools/list', 'tools/call']);
    expect(fake.calls().slice(0, 2).map((call) => call.tool)).toEqual([START, 'get_screen_size']);
    const requests = gatewayRequests(fake);
    expect(requests.length).toBeGreaterThanOrEqual(5);
    for (const request of requests) expect(request.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    const posts = requests.filter((request) => request.method === 'POST');
    expect(posts[0]?.headers['mcp-session-id']).toBeUndefined();
    for (const post of posts.slice(1)) expect(post.headers['mcp-session-id']).toBe(fake.gateway.latest().id);
    expect(tokenCalls.count).toBeGreaterThanOrEqual(requests.length);
    // The session API is never used.
    expect(fake.checkouts).toHaveLength(0);
    expect(fake.requests.some((request) => request.path.startsWith('/api/'))).toBe(false);
  });

  it('reports only the session id: there is no Cloud PC endpoint and no screen-share URL', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    expect(computer.getSessionInfo()).toEqual({ sessionId: fake.gateway.started[0]?.id });
    const status = await computer.status();
    expect(status).toMatchObject({ state: 'running', backend: 'w365-agents', screens: 0 });
    expect(status.embed).toBeUndefined();
  });

  it('takes screenshots and clicks on the desktop exactly as the session API route does', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    expect(await computer.act(screen.id, [{ type: 'click', x: 100, y: 100 }])).toEqual({ ok: true });
    expect(fake.pc.events).toHaveLength(1);
    expect(fake.calls('click')).toHaveLength(1);
  });

  it('drives Edge by snapshot and ref', async () => {
    const { computer } = await setup();
    const screen = await computer.openScreen({ url: 'https://acme.test/login' });
    const snapshot = await computer.snapshot(screen.id);
    expect(snapshot.url).toBe('https://acme.test/login');
    expect(await computer.semantic(screen.id, { type: 'type', ref: 'e2', text: 'alice' })).toMatchObject({ ok: true });
    expect(await computer.semantic(screen.id, { type: 'navigate', url: 'https://acme.test/home' })).toEqual({ ok: true, url: 'https://acme.test/home', title: 'Acme home' });
  });

  it('warns when the catalog lacks the documented desktop tools', async () => {
    const { computer, logs } = await setup({ fake: { disabledTools: ['take_screenshot'] } });
    await computer.start();
    expect(logs.some((entry) => entry.level === 'warn' && /take_screenshot/.test(entry.message))).toBe(true);
  });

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

  it('ends the session with EndSession and then closes the MCP session, and checks nothing in', async () => {
    const { computer, fake, events } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    const sessionId = fake.gateway.started[0]?.id;
    await computer.stop();
    expect(fake.gateway.endCalls).toEqual([sessionId]);
    expect(fake.gateway.started[0]?.released).toBe(true);
    expect(fake.gateway.deletes).toEqual([fake.gateway.latest().id]);
    expect(fake.checkins).toHaveLength(0);
    const methods = gatewayRequests(fake).map((request) => request.method);
    expect(methods.lastIndexOf('POST')).toBeLessThan(methods.indexOf('DELETE'));
    expect((await computer.status()).state).toBe('stopped');
    expect(events).toContainEqual({ type: 'screen-closed', screenId: screen.id });
    expect(events.filter((event) => event.type === 'state').map((event) => (event as { state: string }).state)).toEqual(['starting', 'running', 'stopped']);
  });

  it('does nothing when stopped without having started', async () => {
    const { computer, fake } = await setup();
    await computer.stop();
    expect(fake.requests).toHaveLength(0);
  });

  it('swallows a failed EndSession, still closes the connection and logs the failure kind without secrets', async () => {
    const { computer, fake, logs } = await setup();
    await computer.start();
    fake.gateway.failRequests(500, { times: 10, when: (message) => message.tool === END });
    await expect(computer.stop()).resolves.toBeUndefined();
    const warning = logs.find((entry) => entry.level === 'warn' && /EndSession failed/.test(entry.message));
    expect(warning?.meta).toEqual({ reason: 'unavailable' });
    expect(fake.gateway.deletes).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('can be started again after stop() and starts a new session on a new connection', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    await computer.stop();
    await computer.start();
    expect(fake.gateway.started).toHaveLength(2);
    expect(fake.gateway.mcpSessions).toHaveLength(2);
    expect((await computer.status()).state).toBe('running');
  });

  it.each(['structured', 'json', 'text'] as const)('finds the session id when StartSession reports it as %s', async (startSessionFormat) => {
    const { computer, fake } = await setup({ fake: { gateway: { startSessionFormat } } });
    await computer.start();
    expect(computer.getSessionInfo()?.sessionId).toBe(fake.gateway.started[0]?.id);
    await computer.stop();
    expect(fake.gateway.endCalls).toEqual([fake.gateway.started[0]?.id]);
  });

  it('works when the gateway answers with server-sent events', async () => {
    const { computer, fake } = await setup({ fake: { gateway: { format: 'sse' } } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    await computer.stop();
    expect(fake.gateway.endCalls).toHaveLength(1);
  });

  it('works when the gateway is stateless: no MCP session id is sent and none is closed', async () => {
    const { computer, fake } = await setup({ fake: { gateway: { stateless: true } } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    await computer.stop();
    for (const request of gatewayRequests(fake)) expect(request.headers['mcp-session-id']).toBeUndefined();
    expect(fake.gateway.endCalls).toHaveLength(1);
    expect(fake.gateway.deletes).toHaveLength(0);
  });
});

describe('W365Computer on the gateway route: failures while starting', () => {
  it('fails with the service reason when StartSession is refused, does not repeat it, and closes the connection', async () => {
    const { computer, fake } = await setup();
    fake.gateway.failStart('No Cloud PC is assigned to this agent user.');
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/No Cloud PC is assigned to this agent user/) });
    expect(fake.calls(START)).toHaveLength(1);
    expect(fake.gateway.endCalls).toEqual([]);
    expect(fake.gateway.deletes).toEqual([fake.gateway.latest().id]);
    expect((await computer.status()).state).toBe('error');
  });

  it.each([429, 503])('repeats StartSession after an HTTP %i, because the call did not run', async (status) => {
    const { computer, fake } = await setup();
    fake.gateway.failRequests(status, { times: 2, when: (message) => message.tool === START });
    await computer.start();
    expect(fake.calls(START)).toHaveLength(3);
    expect(fake.gateway.started).toHaveLength(1);
  });

  it('does NOT repeat StartSession after an ambiguous failure: a Cloud PC may have been allocated', async () => {
    const { computer, fake } = await setup();
    fake.gateway.failRequests(500, { when: (message) => message.tool === START });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(fake.calls(START)).toHaveLength(1);
    expect(fake.gateway.deletes).toHaveLength(1);
  });

  it('fails when StartSession returns no session id, because that session cannot be ended', async () => {
    const { computer, fake } = await setup({ fake: { gateway: { startSessionFormat: 'none' } } });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/no session id/) });
    expect(fake.calls(START)).toHaveLength(1);
    expect(fake.gateway.endCalls).toEqual([]);
    expect(fake.gateway.deletes).toHaveLength(1);
  });

  it('reports a rejected token as computer_unavailable, never as a 401 of the signed-in user; it creates no MCP session and has nothing to end', async () => {
    const { computer, fake } = await setup({ computer: { getToken: async () => 'wrong-token' } });
    await expect(computer.start()).rejects.toMatchObject({
      code: 'computer_unavailable',
      status: 503,
      message: expect.stringMatching(/rejected the credentials \(401\)/),
    });
    expect(fake.gateway.mcpSessions).toHaveLength(0);
    // Without a hook to drop the token there is nothing to gain from repeating the request.
    expect(fake.methods().filter((method) => method === 'initialize')).toHaveLength(1);
    expect((await computer.status()).state).toBe('error');
    await computer.stop();
    expect(fake.gateway.deletes).toHaveLength(0);
  });

  it('drops a refused token and repeats the request once with a fresh one, then goes on normally', async () => {
    const tokens = { current: 'stale-token' };
    const invalidated: string[] = [];
    const { computer, fake } = await setup({
      computer: { getToken: async () => tokens.current },
      gateway: {
        invalidateToken: (rejected) => {
          invalidated.push(rejected);
          tokens.current = TOKEN;
        },
      },
    });
    await computer.start();
    expect(invalidated).toEqual(['stale-token']);
    const requests = gatewayRequests(fake);
    expect(requests.filter((request) => request.headers['authorization'] === 'Bearer stale-token')).toHaveLength(1);
    expect(requests.filter((request) => request.headers['authorization'] === `Bearer ${TOKEN}`).length).toBeGreaterThan(3);
    expect(fake.gateway.mcpSessions).toHaveLength(1);
  });

  it('also repeats a request once after an HTTP 403: a grant may have been fixed since the token was issued', async () => {
    const invalidated: string[] = [];
    const { computer, fake } = await setup({ gateway: { invalidateToken: (rejected) => void invalidated.push(rejected) } });
    fake.gateway.failRequests(403, { when: (message) => message.method === 'initialize' });
    await computer.start();
    expect(invalidated).toEqual([TOKEN]);
    expect(fake.methods().filter((method) => method === 'initialize')).toHaveLength(2);
  });

  it('repeats a refused request only once', async () => {
    const invalidated: string[] = [];
    const { computer, fake } = await setup({
      computer: { getToken: async () => 'wrong-token' },
      gateway: { invalidateToken: (rejected) => void invalidated.push(rejected) },
    });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(invalidated).toEqual(['wrong-token']);
    expect(fake.methods().filter((method) => method === 'initialize')).toHaveLength(2);
  });

  it('reports an HTTP 403 as computer_unavailable too', async () => {
    const { computer, fake } = await setup();
    fake.gateway.failRequests(403, { when: (message) => message.method === 'initialize' });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/denied access \(403\)/) });
  });

  it('does not leak identity-library error text when the token cannot be acquired, and sends nothing', async () => {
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
    expect((failure as BotdeskError).code).toBe('computer_unavailable');
    expect(fake.requests).toHaveLength(0);
  });

  it('says so when the gateway does not know the server (a wrong tenant id, or the server is not available in the tenant)', async () => {
    const { fake } = await setup();
    const computer = new W365Computer({
      id: 'w365-wrong-tenant',
      gateway: { url: `${fake.origin}/agents/tenants/another-tenant/servers/mcp_W365ComputerUse` },
      getToken: async () => TOKEN,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    });
    await expect(computer.start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/does not know this server/) });
  });
});

describe('W365Computer on the gateway route: a lost session', () => {
  it('re-acquires: ends the lost session from the new connection before starting a new one, retries an observation and reports the reset through events', async () => {
    const { computer, fake, events } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    const lostSessionId = fake.gateway.started[0]?.id;
    fake.gateway.evictMcpSession();
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    expect(fake.gateway.started).toHaveLength(2);
    expect(fake.gateway.mcpSessions).toHaveLength(2);
    expect(computer.getSessionInfo()?.sessionId).toBe(fake.gateway.started[1]?.id);
    expect(fake.calls().map((call) => call.tool)).toEqual([START, 'get_screen_size', 'take_screenshot', END, START, 'get_screen_size', 'take_screenshot']);
    // The lost connection is dead, so the lost Cloud PC session is ended from the NEW connection, and it really ends.
    expect(fake.gateway.endCalls).toEqual([lostSessionId]);
    expect(fake.gateway.started[0]?.released).toBe(true);
    expect(fake.gateway.started[1]?.released).toBe(false);
    expect(fake.messages.find((message) => message.tool === END)?.headers['mcp-session-id']).toBe(fake.gateway.mcpSessions[1]?.id);
    expect(fake.gateway.deletes).toContain(fake.gateway.mcpSessions[0]?.id);
    const states = events.filter((event): event is Extract<ComputerEvent, { type: 'state' }> => event.type === 'state');
    expect(states.map((event) => event.state)).toEqual(['starting', 'running', 'starting', 'running']);
    expect(states[2]?.detail).toMatch(/lost \(404\)/);
    expect(states[3]?.detail).toMatch(/new Cloud PC was acquired/);
    expect((await computer.status()).state).toBe('running');
  });

  it('re-acquires when the Cloud PC session itself was evicted', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.evict();
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    expect(fake.gateway.started).toHaveLength(2);
  });

  it('still starts a new session when the lost one cannot be ended', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.gateway.evictMcpSession();
    fake.gateway.failRequests(500, { times: 10, when: (message) => message.tool === END });
    expect((await computer.screenshot(screen.id)).width).toBe(1280);
    expect(fake.gateway.started).toHaveLength(2);
    expect(fake.gateway.started[0]?.released).toBe(false);
    // One attempt: the user is waiting for the new session.
    expect(fake.calls(END)).toHaveLength(1);
    expect((await computer.status()).state).toBe('running');
  });

  it('ends the session from a new connection when stop() finds its own connection gone', async () => {
    const { computer, fake } = await setup();
    await computer.start();
    const sessionId = fake.gateway.started[0]?.id;
    // The MCP session expired unnoticed (nothing has called the computer since).
    fake.gateway.evictMcpSession();
    await computer.stop();
    expect(fake.gateway.endCalls).toEqual([sessionId]);
    expect(fake.gateway.started[0]?.released).toBe(true);
    expect(fake.gateway.mcpSessions).toHaveLength(2);
    expect(fake.gateway.deletes).toContain(fake.gateway.mcpSessions[1]?.id);
    expect((await computer.status()).state).toBe('stopped');
  });

  it('does NOT replay an action on the new desktop: it fails with a reset message and nothing is clicked', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.evict();
    const outcome = await computer.act(screen.id, [{ type: 'click', x: 100, y: 100 }]);
    expect(outcome).toMatchObject({ ok: false, failedIndex: 0, error: expect.stringMatching(/desktop was reset/) });
    expect(fake.sessions).toHaveLength(2);
    expect(fake.sessions[0]?.pc.events).toEqual([]);
    expect(fake.sessions[1]?.pc.events).toEqual([]);
    expect(await computer.act(screen.id, [{ type: 'click', x: 100, y: 100 }])).toEqual({ ok: true });
    expect(fake.sessions[1]?.pc.events).toHaveLength(1);
  });

  it('gives up after repeated losses instead of starting sessions forever', async () => {
    const { computer, fake } = await setup({ computer: { maxReacquires: 1 } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.gateway.failRequests(404, { times: 1000, when: (message) => message.tool === 'take_screenshot' });
    await expect(computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(fake.gateway.started).toHaveLength(2);
    expect(fake.gateway.started[0]?.released).toBe(true);
    await expect(computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/giving up/) });
    expect(fake.gateway.started).toHaveLength(2);
  });

  it('ends in the error state when no new session can be started after a loss, and then gives up', async () => {
    const { computer, fake } = await setup({ computer: { maxReacquires: 1 } });
    const screen = await computer.openScreen({ kind: 'desktop' });
    fake.gateway.failRequests(404, { times: 1000 });
    await expect(computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect((await computer.status()).state).toBe('error');
    // The closed connection is never reused: the next call goes straight to the (refused) re-acquire.
    await expect(computer.screenshot(screen.id)).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringMatching(/giving up/) });
    expect(fake.gateway.started).toHaveLength(1);
    expect(fake.gateway.mcpSessions).toHaveLength(1);
  });

  it('does not re-acquire once stopped', async () => {
    const { computer, fake } = await setup();
    const screen = await computer.openScreen({ kind: 'desktop' });
    await computer.stop();
    const started = fake.gateway.started.length;
    await expect(computer.screenshot(screen.id)).rejects.toBeInstanceOf(BotdeskError);
    expect(fake.gateway.started).toHaveLength(started);
  });
});

describe('GatewayMcpClient', () => {
  const quiet = () => undefined;
  let service: FakeW365Service | undefined;
  afterEach(async () => {
    await service?.close();
    service = undefined;
  });

  async function connect(options: Partial<GatewayMcpConfig> = {}): Promise<{ client: GatewayMcpClient; fake: FakeW365Service }> {
    service = await FakeW365Service.start({ token: TOKEN });
    const client = new GatewayMcpClient({ url: service.gatewayUrl, getToken: async () => TOKEN, timeoutMs: 5000, logger: quiet, ...options });
    return { client, fake: service };
  }

  it('lists the session tools and the Cloud PC tools with their parameter names', async () => {
    const { client } = await connect();
    await client.initialize();
    const tools = await client.listTools();
    expect(tools.find((tool) => tool.name === END)).toEqual({ name: END, properties: ['sessionId'], required: ['sessionId'] });
    expect(tools.find((tool) => tool.name === START)).toEqual({ name: START, properties: [] });
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['mcp_W365ComputerUse_GetSessionDetails', 'take_screenshot', 'click']));
    await client.close();
  });

  it('is terminal once closed: it never reconnects, because a new MCP session would not hold the Cloud PC session', async () => {
    const { client, fake } = await connect();
    await client.initialize();
    await client.close();
    await expect(client.callTool('click', {})).rejects.toMatchObject({ kind: 'session_lost' });
    await expect(client.initialize()).rejects.toMatchObject({ kind: 'session_lost' });
    expect(fake.gateway.mcpSessions).toHaveLength(1);
    expect(fake.gateway.deletes).toEqual([fake.gateway.latest().id]);
  });

  it('aborts a handshake that has not sent its request yet when it is closed, and stays terminal', async () => {
    const slowFetch: typeof fetch = async (input, init) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return fetch(input, init);
    };
    const { client, fake } = await connect({ fetch: slowFetch });
    const pending = client.initialize();
    await client.close();
    await expect(pending).rejects.toMatchObject({ kind: 'session_lost' });
    await expect(client.initialize()).rejects.toMatchObject({ kind: 'session_lost' });
    await expect(client.callTool(START, {})).rejects.toMatchObject({ kind: 'session_lost' });
    expect(fake.gateway.mcpSessions).toHaveLength(0);
  });

  it('aborts a handshake whose request is already at the gateway when it is closed, and stays terminal', async () => {
    const lateFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return response;
    };
    const { client, fake } = await connect({ fetch: lateFetch });
    const pending = client.initialize();
    await waitFor(() => fake.methods().includes('initialize'), 3000, 'the initialize request to reach the gateway');
    await client.close();
    await expect(pending).rejects.toMatchObject({ kind: 'session_lost' });
    await expect(client.callTool(START, {})).rejects.toMatchObject({ kind: 'session_lost' });
    expect(fake.calls(START)).toHaveLength(0);
  });

  it('logs only the name and status of transport errors, never response bodies', async () => {
    const logs: { level: string; message: string; meta?: Record<string, unknown> }[] = [];
    const { client, fake } = await connect({
      logger: (level, message, meta) => {
        logs.push({ level, message, ...(meta ? { meta } : {}) });
      },
    });
    fake.gateway.failRequests(400, { when: (message) => message.method === 'notifications/initialized' });
    await expect(client.initialize()).rejects.toBeInstanceOf(W365Error);
    expect(logs.some((entry) => entry.message === 'MCP client error' && entry.meta?.['status'] === 400)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('fake 400');
  });

  it('maps a deadline to timeout with executed=maybe', async () => {
    const { client, fake } = await connect({ timeoutMs: 80 });
    await client.initialize();
    await client.callTool(START, {});
    fake.gateway.delay('get_screen_size', 600);
    await expect(client.callTool('get_screen_size', {})).rejects.toMatchObject({ kind: 'timeout', detail: { executed: 'maybe' } });
    await client.close();
  });

  it('maps an unreachable gateway to unavailable with executed=no', async () => {
    const { client, fake } = await connect();
    await fake.close();
    service = undefined;
    await expect(client.initialize()).rejects.toMatchObject({ kind: 'unavailable', detail: { executed: 'no' } });
  });

  it('maps an unknown tool to rejected and a JSON-RPC refusal never carries request arguments', async () => {
    const { client } = await connect();
    await client.initialize();
    await client.callTool(START, {});
    const failure = await client.callTool('no_such_tool', { secret: 'hunter2-fake' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(W365Error);
    expect((failure as W365Error).kind).toBe('rejected');
    expect((failure as W365Error).message).not.toContain('hunter2-fake');
    await client.close();
  });
});

describe('gateway helpers', () => {
  it('builds the documented server URL for a tenant', () => {
    expect(gatewayUrlFor('11111111-2222-3333-4444-555555555555')).toBe(
      'https://agent365.svc.cloud.microsoft/agents/tenants/11111111-2222-3333-4444-555555555555/servers/mcp_W365ComputerUse',
    );
    expect(() => gatewayUrlFor('  ')).toThrow(BotdeskError);
  });

  describe('parseSessionId', () => {
    const id = '0f3c6f0e-9d5e-4f6e-8a49-5f9a3c1c2b7d';
    it('reads structured content, with either spelling of the key', () => {
      expect(parseSessionId(result([{ text: 'ok' }], { structuredContent: { sessionId: id } }))).toBe(id);
      expect(parseSessionId(result([{ text: 'ok' }], { structuredContent: { session_id: id } }))).toBe(id);
    });
    it('reads a JSON text part', () => {
      expect(parseSessionId(result([{ text: JSON.stringify({ sessionId: id, status: 'Active' }) }]))).toBe(id);
    });
    it('falls back to the first UUID in plain text', () => {
      expect(parseSessionId(result([{ text: `Started. Your session id is ${id}.` }]))).toBe(id);
    });
    it('returns undefined when there is nothing that looks like an id', () => {
      expect(parseSessionId(result([{ text: 'Started.' }]))).toBeUndefined();
      expect(parseSessionId(result([{ text: '{"status":"Active"}' }]))).toBeUndefined();
      expect(parseSessionId({ isError: false, content: [{ type: 'image', data: 'AAAA' }] })).toBeUndefined();
    });
  });

  describe('discoverGatewayScope', () => {
    let service: FakeW365Service | undefined;
    afterEach(async () => {
      await service?.close();
      service = undefined;
    });

    it('reads the scope from the protected resource metadata, anonymously', async () => {
      const fake = await FakeW365Service.start({ token: TOKEN, gateway: { scopes: ['openid', 'api://agent365-test-audience/.default'] } });
      service = fake;
      expect(await discoverGatewayScope(fake.gatewayUrl)).toBe('api://agent365-test-audience/.default');
      expect(fake.gateway.discoveryRequests).toBe(1);
      expect(fake.requests.find((request) => request.path === fake.gateway.metadataPath)?.headers['authorization']).toBeUndefined();
    });

    it('does not guess a scope when the metadata names none', async () => {
      service = await FakeW365Service.start({ token: TOKEN, gateway: { scopes: [] } });
      await expect(discoverGatewayScope(service.gatewayUrl)).rejects.toMatchObject({ message: expect.stringMatching(/Set W365_TOKEN_SCOPE/) });
    });

    it('tells the operator what to do when the metadata cannot be read', async () => {
      service = await FakeW365Service.start({ token: TOKEN });
      const failure = await discoverGatewayScope(`${service.origin}/agents/tenants/another-tenant/servers/mcp_W365ComputerUse`).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(W365Error);
      expect((failure as W365Error).message).toMatch(/Set W365_TOKEN_SCOPE/);
    });

    it('refuses a non-https gateway', async () => {
      await expect(discoverGatewayScope('http://agent365.example/agents/tenants/t/servers/mcp_W365ComputerUse')).rejects.toBeInstanceOf(BotdeskError);
    });
  });
});
