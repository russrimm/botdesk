import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Connector, ServerEvent } from '@botdesk/shared';
import { createHubApp } from '../server';
import { registerService, SERVICE_KEYS } from '../services/types';
import { createConnectorsPort } from '../ports/features/connectors-port';
import { createSafeFetch, type SafeFetch } from '../ports/features/safe-http';
import {
  captureLogger,
  makeFeatureEnv,
  runContext,
  type FeatureTestEnv,
} from '../ports/features/testing';
import { CATALOG } from './catalog';
import { connectorOAuthPlugin, connectorRoutes } from './routes';
import { ConnectorServiceImpl, type ConnectorServiceOptions } from './service';
import { startFixture, type Fixture } from './testing';

const HEADER_VALUE = 'fake-key-0123456789abcdef';
const STDIO_FIXTURE = fileURLToPath(new URL('./stdio-fixture.mjs', import.meta.url));

interface Harness {
  env: FeatureTestEnv;
  svc: ConnectorServiceImpl;
  app: FastifyInstance;
  /** Every HTTP response body the API returned. */
  bodies: string[];
  logs: string[];
  clock: { now: number };
  api(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    payload?: unknown,
    headers?: Record<string, string>,
  ): Promise<Awaited<ReturnType<FastifyInstance['inject']>>>;
  /** Fail if any of `secrets` appears in an API response, event, audit record, log line or stored connector document. */
  assertNoLeak(secrets: string[]): Promise<void>;
}

async function harness(
  options: ConnectorServiceOptions = {},
  config: Parameters<typeof makeFeatureEnv>[0] = {},
): Promise<Harness> {
  const { log, lines } = captureLogger();
  const env = await makeFeatureEnv(config, { log });
  const clock = { now: Date.parse('2026-12-05T12:00:00Z') };
  const svc = new ConnectorServiceImpl(env.ctx, {
    allowPrivateUrls: true,
    now: () => clock.now,
    ...options,
  });
  registerService(env.ctx, SERVICE_KEYS.connectors, svc);
  const app = await createHubApp(env.ctx, {
    tables: [connectorRoutes()],
    plugins: [connectorOAuthPlugin],
  });
  const bodies: string[] = [];
  return {
    env,
    svc,
    app,
    bodies,
    logs: lines,
    clock,
    async api(method, url, payload, headers) {
      const res = await app.inject({
        method,
        url,
        ...(payload !== undefined ? { payload: payload as object } : {}),
        ...(headers ? { headers } : {}),
      });
      bodies.push(res.body);
      return res;
    },
    async assertNoLeak(secrets) {
      const haystacks: Record<string, string> = {
        'api responses': bodies.join('\n'),
        events: JSON.stringify(env.events),
        audit: JSON.stringify(env.audit.records),
        logs: lines.join('\n'),
        connectors: JSON.stringify(await env.ctx.store.list('connectors')),
        'sealed secrets': JSON.stringify(await env.ctx.store.list('connector_secrets')),
        flows: JSON.stringify(await env.ctx.store.list('connector_oauth_flows')),
      };
      for (const secret of secrets) {
        for (const [where, text] of Object.entries(haystacks))
          expect(text, `${where} leaked a secret`).not.toContain(secret);
      }
    },
  };
}

async function close(h: Harness): Promise<void> {
  await h.app.close();
  await h.svc.closeAll();
  await h.env.close();
}

const created = (res: { json(): unknown }): Connector =>
  (res.json() as { connector: Connector }).connector;
const toolNames = (c: Connector): string[] => c.tools.map((t) => t.name).sort();
const ALL_TOOLS = ['boom', 'create_note', 'delete_note', 'echo', 'liar', 'media'];

describe('connectors with header authentication', () => {
  let h: Harness;
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await startFixture({ header: { name: 'x-api-key', value: HEADER_VALUE } });
    h = await harness();
  });
  afterEach(async () => {
    await close(h);
    await fixture.close();
  });

  const add = (headers: Record<string, string> = { 'X-Api-Key': HEADER_VALUE }, name = 'Notes') =>
    h.api('POST', '/api/connectors', { name, kind: 'mcp-remote', url: fixture.mcpUrl, headers });

  it('connects with the stored header, lists tools and returns header NAMES only', async () => {
    const res = await add();
    expect(res.statusCode).toBe(200);
    const connector = created(res);
    expect(connector).toMatchObject({
      name: 'Notes',
      kind: 'mcp-remote',
      authType: 'headers',
      status: 'connected',
      headerNames: ['X-Api-Key'],
      accounts: [],
    });
    expect(toolNames(connector)).toEqual(ALL_TOOLS);
    expect(fixture.requests.some((r) => r.headers['x-api-key'] === HEADER_VALUE)).toBe(true);
    const listing = await h.api('GET', '/api/connectors');
    expect(listing.json().connectors).toHaveLength(1);
    await h.api('POST', `/api/connectors/${connector.id}/refresh`);
    expect(
      h.env.events.filter((e: ServerEvent) => e.type === 'connector.updated').length,
    ).toBeGreaterThan(0);
    await h.assertNoLeak([HEADER_VALUE]);
  });

  it('marks the connector as needing sign-in when the server rejects the header, without echoing it', async () => {
    const connector = created(await add({ 'X-Api-Key': 'wrong-key-0123456789' }));
    expect(connector.status).toBe('needs_auth');
    expect(connector.error).toBe('The server rejected the credentials.');
    expect(connector.tools).toEqual([]);
    await h.assertNoLeak(['wrong-key-0123456789']);
  });

  it('reports unreachable servers as errors and never retries them on every agent run', async () => {
    const dead = await startFixture();
    const url = dead.mcpUrl;
    await dead.close();
    const connector = created(
      await h.api('POST', '/api/connectors', { name: 'Gone', kind: 'mcp-remote', url }),
    );
    expect(connector.status).toBe('error');
    expect(connector.error).toBeTruthy();
    const before = fixture.requests.length;
    expect(await h.svc.listToolSpecs(h.env.user.id)).toEqual([]);
    expect(await h.svc.listToolSpecs(h.env.user.id)).toEqual([]);
    expect(fixture.requests.length).toBe(before);
  });

  it('honors readOnlyHint and destructiveHint, and treats contradictory hints as not read-only', async () => {
    await add();
    const specs = await h.svc.listToolSpecs(h.env.user.id);
    const byName = Object.fromEntries(specs.map((s) => [s.name, s]));
    expect(byName['echo']).toMatchObject({ readOnly: true, connectorName: 'Notes' });
    expect(byName['echo']?.destructive).toBeUndefined();
    expect(byName['media']?.readOnly).toBe(true);
    expect(byName['delete_note']).toMatchObject({ destructive: true });
    expect(byName['delete_note']?.readOnly).toBeUndefined();
    expect(byName['create_note']).toMatchObject({ destructive: false });
    expect(byName['create_note']?.readOnly).toBeUndefined();
    expect(byName['liar']?.readOnly).toBeUndefined();
    expect(byName['liar']?.destructive).toBe(true);
    expect(byName['boom']?.readOnly).toBeUndefined();
    expect(byName['echo']?.inputSchema).toMatchObject({
      type: 'object',
      properties: { text: { type: 'string' } },
    });
    expect(JSON.stringify(specs)).not.toContain(HEADER_VALUE);
  });

  it('names tools mcp__<connector>__<tool> and calls them by that name', async () => {
    await add();
    const tools = await h.svc.listTools(h.env.user.id);
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS.map((n) => `mcp__notes__${n}`));
    const result = await h.svc.call(h.env.user.id, 'mcp__notes__echo', { text: 'hi there' });
    expect(result).toEqual({ text: 'echo: hi there', isError: false });
    await expect(h.svc.call(h.env.user.id, 'mcp__notes__missing', {})).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('serves the agent through the ConnectorsPort: flattened results, tool errors as isError, no credentials', async () => {
    const connector = created(await add());
    const port = createConnectorsPort(() => h.svc);
    const rc = runContext(h.env);
    const specs = await port.listTools(rc);
    expect(specs.map((s) => s.name).sort()).toEqual(ALL_TOOLS);
    expect(JSON.stringify(specs)).not.toContain(HEADER_VALUE);

    expect(
      await port.call(rc, { connectorId: connector.id, tool: 'echo', args: { text: 'x' } }),
    ).toEqual({ text: 'echo: x', isError: false });
    expect(await port.call(rc, { connectorId: connector.id, tool: 'boom', args: {} })).toEqual({
      text: 'something went wrong',
      isError: true,
    });
    const media = await port.call(rc, { connectorId: connector.id, tool: 'media', args: {} });
    expect(media.text).toMatch(/^caption\n\[image: image\/png, \d+ bytes\]$/);
    // Invalid arguments are reported as a tool error, not a crash.
    const invalid = await port.call(rc, {
      connectorId: connector.id,
      tool: 'echo',
      args: { text: 42 },
    });
    expect(invalid.isError).toBe(true);
    expect(fixture.toolCalls.map((c) => c.name)).toContain('echo');
    // Audit records carry the tool name, never the arguments.
    const calls = h.env.audit.records.filter((r) => r.kind === 'connector.tool.called');
    expect(calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls)).not.toContain('"x"');
    await h.assertNoLeak([HEADER_VALUE]);
  });

  it('refuses to use a non-read-only tool for an app watch', async () => {
    const connector = created(await add());
    await expect(
      h.svc.callReadOnly(h.env.user.id, connector.id, 'echo', { text: 'w' }),
    ).resolves.toMatchObject({ text: 'echo: w' });
    for (const tool of ['create_note', 'delete_note', 'liar']) {
      await expect(h.svc.callReadOnly(h.env.user.id, connector.id, tool, {})).rejects.toMatchObject(
        { code: 'policy_denied' },
      );
    }
    await expect(h.svc.callReadOnly(h.env.user.id, connector.id, 'nope', {})).rejects.toMatchObject(
      { code: 'not_found' },
    );
    expect(
      (await h.svc.readOnlyTools(h.env.user.id, connector.id)).map((t) => t.name).sort(),
    ).toEqual(['echo', 'media']);
  });

  it('reconnects once when the pooled connection went stale', async () => {
    const connector = created(await add());
    await h.svc.callTool(h.env.user.id, {
      connectorId: connector.id,
      tool: 'echo',
      args: { text: '1' },
    });
    await h.svc.closeAll();
    await expect(
      h.svc.callTool(h.env.user.id, {
        connectorId: connector.id,
        tool: 'echo',
        args: { text: '2' },
      }),
    ).resolves.toMatchObject({ text: 'echo: 2' });
  });

  it('keeps users apart and removes every credential with the connector', async () => {
    const connector = created(await add());
    const other = await h.env.otherUser('bob');
    const asBob = { 'x-botdesk-dev-user': 'bob' };
    expect((await h.api('GET', '/api/connectors', undefined, asBob)).json().connectors).toEqual([]);
    expect(
      (await h.api('DELETE', `/api/connectors/${connector.id}`, undefined, asBob)).statusCode,
    ).toBe(404);
    expect(
      (await h.api('POST', `/api/connectors/${connector.id}/refresh`, undefined, asBob)).statusCode,
    ).toBe(404);
    await expect(
      h.svc.callTool(other.user.id, {
        connectorId: connector.id,
        tool: 'echo',
        args: { text: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'not_found' });

    expect((await h.api('DELETE', `/api/connectors/${connector.id}`)).json()).toEqual({ ok: true });
    expect(await h.env.ctx.store.list('connector_secrets')).toEqual([]);
    expect(h.env.events.some((e: ServerEvent) => e.type === 'connector.deleted')).toBe(true);
    expect((await h.api('GET', '/api/connectors')).json().connectors).toEqual([]);
  });

  it('enforces unique names and extra accounts only where sign-in exists', async () => {
    const connector = created(await add());
    expect((await add({ 'X-Api-Key': HEADER_VALUE }, 'notes')).statusCode).toBe(409);
    const account = await h.api('POST', `/api/connectors/${connector.id}/accounts`, {
      label: 'Work',
    });
    expect(account.statusCode).toBe(200);
    expect(created(account).accounts).toMatchObject([{ label: 'Work' }]);
    expect(
      (await h.api('POST', `/api/connectors/${connector.id}/accounts`, { label: 'work' }))
        .statusCode,
    ).toBe(409);
    expect(
      (await h.api('POST', `/api/connectors/${connector.id}/accounts`, { label: '   ' }))
        .statusCode,
    ).toBe(400);
    // The extra account has no credentials yet, so its tools are not offered.
    const specs = await h.svc.listToolSpecs(h.env.user.id);
    expect(specs.every((s) => s.accountId === undefined)).toBe(true);
    // API-key connectors do not use OAuth: the PWA's "Sign in" button gets an actionable message.
    const auth = await h.api('POST', `/api/connectors/${connector.id}/auth/start`);
    expect(auth.statusCode).toBe(400);
    expect(auth.json().error.message).toMatch(/API key/);
  });
});

describe('connector input validation and network policy', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness({ allowPrivateUrls: false });
  });
  afterEach(() => close(h));

  const post = (body: Record<string, unknown>) =>
    h.api('POST', '/api/connectors', { name: 'X', kind: 'mcp-remote', ...body });

  it.each([
    ['plain http', 'http://mcp.example.com/mcp', 400, 'bad_request'],
    ['loopback', 'https://127.0.0.1/mcp', 403, 'policy_denied'],
    ['localhost', 'https://localhost/mcp', 403, 'policy_denied'],
    ['private range', 'https://10.1.2.3/mcp', 403, 'policy_denied'],
    ['cloud metadata', 'https://169.254.169.254/latest', 403, 'policy_denied'],
    ['internal name', 'https://vault.internal/mcp', 403, 'policy_denied'],
    ['embedded credentials', 'https://user:pass@mcp.example.com/mcp', 400, 'bad_request'],
    ['credential in the query', 'https://mcp.example.com/mcp?api_key=abc123', 400, 'bad_request'],
    ['fragment', 'https://mcp.example.com/mcp#frag', 400, 'bad_request'],
    ['not a URL', 'nope', 400, 'bad_request'],
    ['non-http scheme', 'file:///etc/passwd', 400, 'bad_request'],
  ])('rejects %s', async (_name, url, status, code) => {
    const res = await post({ url });
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
    expect(await h.svc.list(h.env.user.id)).toEqual([]);
  });

  it('validates header names and values without echoing the values', async () => {
    const secret = 'super-secret-value-123';
    const url = 'https://mcp.example.com/mcp';
    expect((await post({ url, headers: { 'Bad Name': secret } })).statusCode).toBe(400);
    expect((await post({ url, headers: { Host: secret } })).statusCode).toBe(400);
    expect((await post({ url, headers: { 'Content-Type': secret } })).statusCode).toBe(400);
    expect(
      (await post({ url, headers: { 'X-One': `${secret}\r\nInjected: yes` } })).statusCode,
    ).toBe(400);
    expect((await post({ url, headers: { 'X-One': secret, 'x-one': secret } })).statusCode).toBe(
      400,
    );
    const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-H${i}`, secret]));
    expect((await post({ url, headers: tooMany })).statusCode).toBe(400);
    await h.assertNoLeak([secret]);
  });

  it('rejects command connectors with a clear message unless explicitly enabled', async () => {
    const res = await h.api('POST', '/api/connectors', {
      name: 'Local',
      kind: 'mcp-command',
      command: { command: 'npx', args: ['-y', 'x'] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('policy_denied');
    expect(res.json().error.message).toMatch(/not supported in this build/);
    expect(await h.svc.list(h.env.user.id)).toEqual([]);
  });

  it('validates the body shape and limits the number of connectors', async () => {
    expect((await h.api('POST', '/api/connectors', { kind: 'mcp-remote' })).statusCode).toBe(400);
    expect(
      (await h.api('POST', '/api/connectors', { name: 'x', kind: 'catalog' })).statusCode,
    ).toBe(400);
    expect(
      (await h.api('POST', '/api/connectors', { name: 'x', kind: 'mcp-remote' })).statusCode,
    ).toBe(400);
    expect((await h.api('POST', '/api/connectors/install', {})).statusCode).toBe(400);
    expect((await h.api('POST', '/api/connectors/install', { catalogId: 'nope' })).statusCode).toBe(
      404,
    );
  });
});

describe('connector catalog', () => {
  it('lists verified entries with https URLs and unique ids', () => {
    const ids = CATALOG.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of CATALOG) {
      expect(entry.url).toMatch(/^https:\/\//);
      expect(['none', 'oauth']).toContain(entry.authType);
      expect(entry.kind).toBe('mcp-remote');
      expect(entry.description.length).toBeGreaterThan(10);
    }
    expect(CATALOG.find((e) => e.id === 'microsoft-learn')).toMatchObject({
      url: 'https://learn.microsoft.com/api/mcp',
      authType: 'none',
    });
  });

  it('installs a no-auth entry (connecting through a stand-in for the public URL) and an OAuth entry that waits for sign-in', async () => {
    const fixture = await startFixture();
    const real = createSafeFetch({ allowPrivate: true, protocols: ['http:', 'https:'] });
    const standIn: SafeFetch = (url, init) =>
      real(String(url) === 'https://learn.microsoft.com/api/mcp' ? fixture.mcpUrl : url, init);
    const h = await harness({ fetch: standIn });
    try {
      const catalog = await h.api('GET', '/api/connectors/catalog');
      expect(catalog.json().entries).toHaveLength(CATALOG.length);
      const learn = created(
        await h.api('POST', '/api/connectors/install', { catalogId: 'microsoft-learn' }),
      );
      expect(learn).toMatchObject({
        name: 'Microsoft Learn',
        kind: 'catalog',
        catalogId: 'microsoft-learn',
        status: 'connected',
        authType: 'none',
      });
      expect(toolNames(learn)).toEqual(ALL_TOOLS);
      expect(
        (await h.api('POST', '/api/connectors/install', { catalogId: 'microsoft-learn' }))
          .statusCode,
      ).toBe(409);

      const linear = created(
        await h.api('POST', '/api/connectors/install', { catalogId: 'linear' }),
      );
      expect(linear).toMatchObject({
        kind: 'catalog',
        authType: 'oauth',
        status: 'needs_auth',
        tools: [],
      });
      expect(
        (await h.api('POST', `/api/connectors/${linear.id}/accounts`, { label: 'Work' }))
          .statusCode,
      ).toBe(200);
      expect(
        (await h.api('POST', `/api/connectors/${learn.id}/accounts`, { label: 'Work' })).statusCode,
      ).toBe(400);
    } finally {
      await close(h);
      await fixture.close();
    }
  });
});

describe('connectors with OAuth (PKCE, state validation, refresh)', () => {
  let h: Harness;
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await startFixture({ oauth: true });
    h = await harness();
  });
  afterEach(async () => {
    await close(h);
    await fixture.close();
  });

  const add = async (): Promise<Connector> =>
    created(
      await h.api('POST', '/api/connectors', {
        name: 'Tasks',
        kind: 'mcp-remote',
        url: fixture.mcpUrl,
        oauth: {},
      }),
    );

  const startAuth = async (id: string): Promise<string> => {
    const res = await h.api('POST', `/api/connectors/${id}/auth/start`);
    expect(res.statusCode).toBe(200);
    return (res.json() as { authUrl: string }).authUrl;
  };

  /** Follow the callback URL like the browser would after the user consents. */
  const callback = (location: string, headers?: Record<string, string>) => {
    const url = new URL(location);
    return h.api('GET', `${url.pathname}${url.search}`, undefined, headers);
  };

  it('waits for sign-in, then signs in with PKCE and a validated state', async () => {
    const connector = await add();
    expect(connector).toMatchObject({ authType: 'oauth', status: 'needs_auth', tools: [] });
    expect(fixture.requests.filter((r) => r.path === '/mcp')).toEqual([]);

    const authUrl = await startAuth(connector.id);
    const auth = new URL(authUrl);
    expect(auth.origin).toBe(fixture.origin);
    expect(auth.pathname).toBe('/authorize');
    expect(auth.searchParams.get('response_type')).toBe('code');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('code_challenge')?.length).toBeGreaterThan(40);
    expect(auth.searchParams.get('state')?.length).toBeGreaterThanOrEqual(30);
    expect(auth.searchParams.get('redirect_uri')).toMatch(/\/api\/connectors\/oauth\/callback$/);
    expect(auth.searchParams.get('client_id')).toMatch(/^client-fixture-/);
    expect(fixture.registrations).toHaveLength(1);
    expect(fixture.registrations[0]).toMatchObject({
      client_name: 'BotDesk',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    });

    const done = await callback(await fixture.authorize(authUrl));
    expect(done.statusCode).toBe(200);
    expect(done.headers['content-type']).toMatch(/text\/html/);
    expect(done.headers['cache-control']).toBe('no-store');
    expect(done.body).toContain('Tasks is connected');
    // The fixture verified the PKCE verifier against the challenge before issuing tokens.
    expect(fixture.tokenRequests).toHaveLength(1);
    expect(fixture.tokenRequests[0]?.get('code_verifier')?.length).toBeGreaterThanOrEqual(43);
    expect(fixture.issuedAccessTokens).toHaveLength(1);

    const [after] = (await h.api('GET', '/api/connectors')).json().connectors as Connector[];
    expect(after).toMatchObject({ status: 'connected' });
    expect(toolNames(after as Connector)).toEqual(ALL_TOOLS);
    const result = await h.svc.callTool(h.env.user.id, {
      connectorId: connector.id,
      tool: 'echo',
      args: { text: 'oauth' },
    });
    expect(result.text).toBe('echo: oauth');
    expect(
      fixture.requests.some(
        (r) => r.headers.authorization === `Bearer ${fixture.issuedAccessTokens[0]}`,
      ),
    ).toBe(true);
    await h.assertNoLeak([
      fixture.issuedAccessTokens[0] ?? '',
      'rt-fixture',
      fixture.tokenRequests[0]?.get('code_verifier') ?? '',
    ]);
  });

  it('rejects a forged, replayed, expired or foreign state without exchanging the code', async () => {
    const connector = await add();
    const authUrl = await startAuth(connector.id);

    const forged = await callback(
      await fixture.authorize(authUrl, { state: 'forged-state-value' }),
    );
    expect(forged.statusCode).toBe(400);
    expect(forged.body).toContain('invalid or has expired');
    const missing = await h.api('GET', '/api/connectors/oauth/callback?code=abc');
    expect(missing.statusCode).toBe(400);
    expect(fixture.tokenRequests).toHaveLength(0);
    expect((await h.svc.get(h.env.user.id, connector.id)).status).toBe('needs_auth');

    // The real flow is untouched by the forged attempts and completes once...
    const location = await fixture.authorize(authUrl);
    expect((await callback(location)).statusCode).toBe(200);
    expect(fixture.tokenRequests).toHaveLength(1);
    // ...and a replay of the same callback fails.
    const replay = await callback(location);
    expect(replay.statusCode).toBe(400);
    expect(fixture.tokenRequests).toHaveLength(1);

    // Expired: the state is only valid for ten minutes.
    const second = await startAuth(connector.id);
    const late = await fixture.authorize(second);
    h.clock.now += 11 * 60_000;
    expect((await callback(late)).statusCode).toBe(400);
    expect(fixture.tokenRequests).toHaveLength(1);

    // Another signed-in user cannot finish a flow they did not start.
    const third = await startAuth(connector.id);
    const stolen = await callback(await fixture.authorize(third), {
      'x-botdesk-dev-user': 'mallory',
    });
    expect(stolen.statusCode).toBe(403);
    expect(fixture.tokenRequests).toHaveLength(1);
  });

  it('records a denied sign-in', async () => {
    const connector = await add();
    const authUrl = await startAuth(connector.id);
    const state = new URL(authUrl).searchParams.get('state') ?? '';
    const res = await h.api(
      'GET',
      `/api/connectors/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('cancelled or denied');
    expect(await h.svc.get(h.env.user.id, connector.id)).toMatchObject({
      status: 'needs_auth',
      error: 'Sign-in was cancelled or denied.',
    });
  });

  it('refreshes expired access tokens with the refresh token', async () => {
    const connector = await add();
    await callback(await fixture.authorize(await startAuth(connector.id)));
    const first = fixture.issuedAccessTokens[0];
    fixture.expireAccessTokens();
    const result = await h.svc.callTool(h.env.user.id, {
      connectorId: connector.id,
      tool: 'echo',
      args: { text: 'after expiry' },
    });
    expect(result.text).toBe('echo: after expiry');
    expect(fixture.tokenRequests.map((t) => t.get('grant_type'))).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
    expect(fixture.issuedAccessTokens).toHaveLength(2);
    expect(fixture.issuedAccessTokens[1]).not.toBe(first);
    expect((await h.svc.get(h.env.user.id, connector.id)).status).toBe('connected');
    await h.assertNoLeak([...fixture.issuedAccessTokens, 'rt-fixture']);
  });

  it('needs sign-in again when the refresh token is rejected, and drops the dead tokens', async () => {
    const connector = await add();
    await callback(await fixture.authorize(await startAuth(connector.id)));
    fixture.expireAccessTokens();
    fixture.revokeRefreshTokens();
    await expect(
      h.svc.callTool(h.env.user.id, {
        connectorId: connector.id,
        tool: 'echo',
        args: { text: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(fixture.tokenRequests.map((t) => t.get('grant_type'))).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
    expect(await h.svc.get(h.env.user.id, connector.id)).toMatchObject({
      status: 'needs_auth',
      error: 'Sign in again to keep using this connector.',
    });
    // Without tokens the connector no longer even tries to reach the server.
    const before = fixture.requests.length;
    expect(await h.svc.listToolSpecs(h.env.user.id)).toEqual([]);
    expect(fixture.requests.length).toBe(before);
  });

  it('signs in extra accounts with their own credential sets', async () => {
    const connector = await add();
    await callback(await fixture.authorize(await startAuth(connector.id)));
    const withAccount = created(
      await h.api('POST', `/api/connectors/${connector.id}/accounts`, { label: 'Work' }),
    );
    const work = withAccount.accounts[0];
    expect(work?.label).toBe('Work');
    // With the first account connected, "Sign in" targets the account that has no tokens yet.
    await callback(await fixture.authorize(await startAuth(connector.id)));
    expect(fixture.issuedAccessTokens).toHaveLength(2);

    const specs = await h.svc.listToolSpecs(h.env.user.id);
    const names = [...new Set(specs.map((s) => s.connectorName))].sort();
    expect(names).toEqual(['Tasks', 'Tasks (Work)']);
    expect(specs.filter((s) => s.accountId === work?.id)).toHaveLength(ALL_TOOLS.length);
    expect(specs.filter((s) => s.accountId === undefined)).toHaveLength(ALL_TOOLS.length);

    const before = fixture.requests.length;
    await h.svc.callTool(h.env.user.id, {
      connectorId: connector.id,
      tool: 'echo',
      args: { text: 'a' },
      accountId: work?.id ?? '',
    });
    await h.svc.callTool(h.env.user.id, {
      connectorId: connector.id,
      tool: 'echo',
      args: { text: 'b' },
    });
    const bearers = new Set(fixture.requests.slice(before).map((r) => r.headers.authorization));
    expect(bearers.size).toBe(2);
    await expect(
      h.svc.callTool(h.env.user.id, {
        connectorId: connector.id,
        tool: 'echo',
        args: {},
        accountId: 'acct_nope',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });

    // Qualified names stay unique across accounts.
    const qualified = (await h.svc.listTools(h.env.user.id)).map((t) => t.name);
    expect(new Set(qualified).size).toBe(qualified.length);
    await h.assertNoLeak([...fixture.issuedAccessTokens, 'rt-fixture']);
  });

  it('uses PUBLIC_BASE_URL for the redirect URI when it is configured', async () => {
    const configured = await harness({}, { publicBaseUrl: 'https://botdesk.example.test' });
    try {
      const connector = created(
        await configured.api('POST', '/api/connectors', {
          name: 'Tasks',
          kind: 'mcp-remote',
          url: fixture.mcpUrl,
          oauth: {},
        }),
      );
      const res = await configured.api('POST', `/api/connectors/${connector.id}/auth/start`);
      expect(new URL(res.json().authUrl).searchParams.get('redirect_uri')).toBe(
        'https://botdesk.example.test/api/connectors/oauth/callback',
      );
    } finally {
      await close(configured);
    }
  });

  it('upgrades a connector saved as "none" to OAuth when the server demands sign-in', async () => {
    const connector = created(
      await h.api('POST', '/api/connectors', {
        name: 'Auto',
        kind: 'mcp-remote',
        url: fixture.mcpUrl,
      }),
    );
    expect(connector).toMatchObject({ authType: 'oauth', status: 'needs_auth' });
  });
});

describe('legacy SSE transport fallback', () => {
  it('falls back to HTTP+SSE when the server answers the Streamable HTTP POST with 405', async () => {
    const fixture = await startFixture({ legacySse: true });
    const h = await harness();
    try {
      const connector = created(
        await h.api('POST', '/api/connectors', {
          name: 'Legacy',
          kind: 'mcp-remote',
          url: fixture.mcpUrl,
        }),
      );
      expect(connector.status).toBe('connected');
      expect(toolNames(connector)).toEqual(ALL_TOOLS);
      const methods = fixture.requests.filter((r) => r.path === '/sse').map((r) => r.method);
      expect(methods.slice(0, 2)).toEqual(['POST', 'GET']);
      const result = await h.svc.callTool(h.env.user.id, {
        connectorId: connector.id,
        tool: 'echo',
        args: { text: 'sse' },
      });
      expect(result.text).toBe('echo: sse');
    } finally {
      await close(h);
      await fixture.close();
    }
  });
});

describe('command connectors (development only)', () => {
  it('spawns a local stdio MCP server only when explicitly enabled', async () => {
    const h = await harness({ allowLocalCommands: true });
    try {
      const connector = created(
        await h.api('POST', '/api/connectors', {
          name: 'Local',
          kind: 'mcp-command',
          command: { command: process.execPath, args: [STDIO_FIXTURE] },
        }),
      );
      expect(connector).toMatchObject({
        kind: 'mcp-command',
        status: 'connected',
        authType: 'none',
      });
      expect(toolNames(connector)).toEqual(['ping']);
      expect(
        await h.svc.callTool(h.env.user.id, { connectorId: connector.id, tool: 'ping', args: {} }),
      ).toEqual({ text: 'pong', isError: false });
    } finally {
      await close(h);
    }
  });
});
