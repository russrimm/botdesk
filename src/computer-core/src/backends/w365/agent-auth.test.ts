import { BotdeskError } from '@botdesk/shared';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { agentUserTokens } from './agent-auth';
import type { AgentUserTokenConfig, AgentUserTokenProvider } from './agent-auth';
import { W365Error } from './errors';

const TENANT = '9a35777a-28ce-467a-92be-0cf503f7e030';
const BLUEPRINT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const USER_OID = '33333333-3333-4333-8333-333333333333';
const SCOPE = 'api://agent365-test-audience/.default';
const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const EXCHANGE = 'api://AzureADTokenExchange/.default';
const ASSERTION = 'fake-managed-identity-assertion-0001';

type Step = 'blueprint' | 'identity' | 'user';

interface RecordedToken {
  method: string;
  path: string;
  headers: Record<string, string>;
  form: Record<string, string>;
  step: Step;
}

interface Rule {
  step: Step;
  status: number;
  body: unknown;
  times: number;
}

/** A fake Microsoft Entra token endpoint: it issues opaque tokens and records every form it is sent. */
class FakeEntra {
  readonly requests: RecordedToken[] = [];
  delayMs = 0;
  expiresIn: number | string | undefined = 3600;
  private readonly rules: Rule[] = [];
  private readonly issued: Record<Step, number> = { blueprint: 0, identity: 0, user: 0 };
  private gate: Promise<void> | undefined;

  private constructor(
    private readonly server: Server,
    readonly origin: string,
  ) {}

  static async start(): Promise<FakeEntra> {
    const holder: { instance?: FakeEntra } = {};
    const server = createServer((req, res) => {
      void holder.instance?.handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const instance = new FakeEntra(server, `http://127.0.0.1:${port}`);
    holder.instance = instance;
    return instance;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The next `times` requests of `step` answer with this status and body. */
  fail(step: Step, status: number, body: unknown = {}, times = 1): this {
    this.rules.push({ step, status, body, times });
    return this;
  }

  tokens(step: Step): number {
    return this.issued[step];
  }

  /** Holds every answer until the returned function is called (a stuck exchange). */
  hold(): () => void {
    let release: () => void = () => undefined;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      release();
      this.gate = undefined;
    };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    const step: Step = form['fmi_path'] ? 'blueprint' : form['grant_type'] === 'user_fic' ? 'user' : 'identity';
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[name] = value;
    this.requests.push({ method: req.method ?? '', path: req.url ?? '', headers, form, step });
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.gate) await this.gate;
    const rule = this.rules.find((candidate) => candidate.step === step && candidate.times > 0);
    if (rule) {
      rule.times -= 1;
      res.writeHead(rule.status, { 'content-type': typeof rule.body === 'string' ? 'text/html' : 'application/json' }).end(typeof rule.body === 'string' ? rule.body : JSON.stringify(rule.body));
      return;
    }
    this.issued[step] += 1;
    const accessToken = `fake-${step}-token-${this.issued[step]}`;
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ token_type: 'Bearer', access_token: accessToken, ...(this.expiresIn === undefined ? {} : { expires_in: this.expiresIn }) }));
  }
}

let entra: FakeEntra | undefined;
afterEach(async () => {
  await entra?.close();
  entra = undefined;
});

/** Polls until `check` holds. */
async function until(check: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Polls the provider until it yields `expected` (a refresh that runs in the background has finished). */
async function eventually(getToken: () => Promise<string>, expected: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while ((await getToken()) !== expected) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${expected}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Setup {
  getToken: AgentUserTokenProvider;
  entra: FakeEntra;
  clock: { now: number };
  assertionCalls: { count: number };
  logs: { level: string; message: string; meta?: Record<string, unknown> }[];
}

async function setup(overrides: Partial<AgentUserTokenConfig> = {}): Promise<Setup> {
  entra = await FakeEntra.start();
  const clock = { now: 1_000_000 };
  const assertionCalls = { count: 0 };
  const logs: Setup['logs'] = [];
  const getToken = agentUserTokens({
    tenantId: TENANT,
    blueprintId: BLUEPRINT,
    agentIdentityId: AGENT,
    agentUser: USER_OID,
    scope: SCOPE,
    getAssertion: async () => {
      assertionCalls.count += 1;
      return ASSERTION;
    },
    authority: entra.origin,
    now: () => clock.now,
    logger: (level, message, meta) => {
      logs.push({ level, message, ...(meta ? { meta } : {}) });
    },
    ...overrides,
  });
  return { getToken, entra, clock, assertionCalls, logs };
}

describe('agentUserTokens: the documented three-step exchange', () => {
  it('sends the three requests with exactly the documented parameters and chains the tokens', async () => {
    const { getToken, entra: service } = await setup();
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(3);
    for (const request of service.requests) {
      expect(request.method).toBe('POST');
      expect(request.path).toBe(`/${TENANT}/oauth2/v2.0/token`);
      expect(request.headers['content-type']).toBe('application/x-www-form-urlencoded');
    }
    expect(service.requests.map((request) => request.step)).toEqual(['blueprint', 'identity', 'user']);
    expect(service.requests[0]?.form).toEqual({
      client_id: BLUEPRINT,
      scope: EXCHANGE,
      fmi_path: AGENT,
      grant_type: 'client_credentials',
      client_assertion_type: JWT_BEARER,
      client_assertion: ASSERTION,
    });
    expect(service.requests[1]?.form).toEqual({
      client_id: AGENT,
      scope: EXCHANGE,
      grant_type: 'client_credentials',
      client_assertion_type: JWT_BEARER,
      client_assertion: 'fake-blueprint-token-1',
    });
    expect(service.requests[2]?.form).toEqual({
      client_id: AGENT,
      scope: SCOPE,
      grant_type: 'user_fic',
      client_assertion_type: JWT_BEARER,
      client_assertion: 'fake-blueprint-token-1',
      user_id: USER_OID,
      user_federated_identity_credential: 'fake-identity-token-1',
      requested_token_use: 'on_behalf_of',
    });
  });

  it('passes a user principal name as username instead of user_id', async () => {
    const { getToken, entra: service } = await setup({ agentUser: 'agent-1@contoso.example' });
    await getToken();
    expect(service.requests[2]?.form['username']).toBe('agent-1@contoso.example');
    expect(service.requests[2]?.form['user_id']).toBeUndefined();
  });

  it('uses the configured authority (sovereign clouds) and tolerates a trailing slash', async () => {
    entra = await FakeEntra.start();
    const getToken = agentUserTokens({
      tenantId: TENANT,
      blueprintId: BLUEPRINT,
      agentIdentityId: AGENT,
      agentUser: USER_OID,
      scope: SCOPE,
      getAssertion: async () => ASSERTION,
      authority: `${entra.origin}/`,
    });
    await getToken();
    expect(entra.requests.every((request) => request.path === `/${TENANT}/oauth2/v2.0/token`)).toBe(true);
  });
});

describe('agentUserTokens: caching', () => {
  it('serves the cached token and refreshes five minutes before it expires, without making the caller wait', async () => {
    const { getToken, entra: service, clock, assertionCalls } = await setup();
    expect(await getToken()).toBe('fake-user-token-1');
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(3);
    expect(assertionCalls.count).toBe(1);
    clock.now += 3_299_000;
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(3);
    clock.now += 2000;
    // Past the refresh time the token is still good: the caller gets it at once, and the exchange runs in the background.
    expect(await getToken()).toBe('fake-user-token-1');
    await eventually(getToken, 'fake-user-token-2');
    expect(service.requests).toHaveLength(6);
    expect(assertionCalls.count).toBe(2);
  });

  it('does not make callers wait for a refresh while the current token is still valid', async () => {
    const { getToken, entra: service, clock } = await setup();
    await getToken();
    const release = service.hold();
    clock.now += 3_301_000;
    // Every caller is served at once ...
    expect(await Promise.all([getToken(), getToken(), getToken()])).toEqual(['fake-user-token-1', 'fake-user-token-1', 'fake-user-token-1']);
    // ... while the exchange really is stuck at Microsoft Entra ID (its first request arrived and is held).
    await until(() => service.requests.length === 4, 'the background exchange to reach Microsoft Entra ID');
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(4);
    release();
    await eventually(getToken, 'fake-user-token-2');
    expect(service.requests).toHaveLength(6);
  });

  it('refreshes a short-lived token at half its lifetime', async () => {
    const { getToken, entra: service, clock } = await setup();
    service.expiresIn = 120;
    await getToken();
    clock.now += 59_000;
    await getToken();
    expect(service.requests).toHaveLength(3);
    clock.now += 2000;
    expect(await getToken()).toBe('fake-user-token-1');
    await eventually(getToken, 'fake-user-token-2');
  });

  it('accepts an expires_in sent as a string', async () => {
    const { getToken, entra: service } = await setup();
    service.expiresIn = '3599';
    expect(await getToken()).toBe('fake-user-token-1');
  });

  it('shares one exchange between concurrent callers', async () => {
    const { getToken, entra: service, assertionCalls } = await setup();
    service.delayMs = 20;
    const tokens = await Promise.all(Array.from({ length: 5 }, () => getToken()));
    expect(new Set(tokens)).toEqual(new Set(['fake-user-token-1']));
    expect(service.requests).toHaveLength(3);
    expect(assertionCalls.count).toBe(1);
  });

  it('drops a rejected token so the next call exchanges a fresh one, and ignores a rejection of an old token', async () => {
    const { getToken, entra: service } = await setup();
    expect(await getToken()).toBe('fake-user-token-1');
    getToken.invalidate('some-older-token');
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(3);
    getToken.invalidate('fake-user-token-1');
    expect(await getToken()).toBe('fake-user-token-2');
    expect(service.requests).toHaveLength(6);
    getToken.invalidate();
    expect(await getToken()).toBe('fake-user-token-3');
  });

  it('does not serve an invalidated token as the fallback when the refresh fails', async () => {
    const { getToken, entra: service } = await setup();
    await getToken();
    getToken.invalidate('fake-user-token-1');
    service.fail('blueprint', 503, {});
    await expect(getToken()).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('keeps serving a still-valid token when a refresh fails, retries after 30 seconds, and logs without tokens', async () => {
    const { getToken, entra: service, clock, logs } = await setup();
    await getToken();
    clock.now += 3_301_000;
    service.fail('blueprint', 503, {});
    expect(await getToken()).toBe('fake-user-token-1');
    await until(() => logs.some((entry) => entry.level === 'warn'), 'the failed refresh');
    expect(service.requests).toHaveLength(4);
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(4);
    clock.now += 30_000;
    expect(await getToken()).toBe('fake-user-token-1');
    await eventually(getToken, 'fake-user-token-2');
    expect(logs.find((entry) => entry.level === 'warn')?.message).toMatch(/serving the current one/);
    expect(JSON.stringify(logs)).not.toMatch(/fake-(user|blueprint|identity)-token|fake-managed-identity/);
  });

  it('fails once the token is within 30 seconds of expiry and the refresh still fails', async () => {
    const { getToken, entra: service, clock } = await setup();
    await getToken();
    clock.now += 3_580_000;
    service.fail('blueprint', 503, {}, 10);
    await expect(getToken()).rejects.toMatchObject({ kind: 'unavailable' });
  });
});

describe('agentUserTokens: failures', () => {
  const failure = async (getToken: () => Promise<string>): Promise<W365Error> => {
    const error = await getToken().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(W365Error);
    return error as W365Error;
  };

  it('reports the AADSTS code, the reason and the correlation id, but no trace id, token or credential', async () => {
    const { getToken, entra: service } = await setup();
    service.fail('blueprint', 400, {
      error: 'invalid_client',
      error_description: 'AADSTS700024: Client assertion is not within its valid time range. Trace ID: 0aaa-bbb Correlation ID: 44444444-4444-4444-8444-444444444444 Timestamp: 2026-12-05 14:00:00Z',
      error_codes: [700024],
      correlation_id: '44444444-4444-4444-8444-444444444444',
    });
    const error = await failure(getToken);
    expect(error.kind).toBe('unauthorized');
    expect(error.detail).toMatchObject({ status: 400, executed: 'no' });
    expect(error.message).toMatch(/blueprint token request \(AADSTS700024\)/);
    expect(error.message).toMatch(/Client assertion is not within its valid time range/);
    expect(error.message).toMatch(/Correlation ID 44444444-4444-4444-8444-444444444444/);
    expect(error.message).not.toMatch(/Trace ID|0aaa-bbb|Timestamp/);
    expect(error.message).not.toContain(ASSERTION);
  });

  it('does not cache a failure: the next call runs the whole exchange again', async () => {
    const { getToken, entra: service } = await setup();
    service.fail('identity', 400, { error: 'invalid_grant', error_description: 'AADSTS70021: No matching federated identity record found.' });
    await failure(getToken);
    expect(service.requests).toHaveLength(2);
    expect(await getToken()).toBe('fake-user-token-1');
    expect(service.requests).toHaveLength(5);
  });

  it('names the step that failed', async () => {
    const { getToken, entra: service } = await setup();
    service.fail('user', 400, { error: 'invalid_grant', error_description: 'AADSTS65001: The user or administrator has not consented to use the application.' });
    expect((await failure(getToken)).message).toMatch(/agent user token request \(AADSTS65001\)/);
  });

  it('maps 429 to rate_limited, 5xx to unavailable and an HTML error page to a status-only message', async () => {
    const { getToken, entra: service } = await setup();
    service.fail('blueprint', 429, {});
    expect((await failure(getToken)).kind).toBe('rate_limited');
    service.fail('blueprint', 500, {});
    expect((await failure(getToken)).kind).toBe('unavailable');
    service.fail('blueprint', 502, '<html>Bad gateway</html>');
    const html = await failure(getToken);
    expect(html.kind).toBe('unavailable');
    expect(html.message).toMatch(/\(HTTP 502\)/);
    expect(html.message).not.toMatch(/html/i);
  });

  it('rejects a response without a usable token or expiry', async () => {
    const { getToken, entra: service } = await setup();
    service.fail('blueprint', 200, {});
    expect((await failure(getToken)).message).toMatch(/no usable blueprint token/);
    service.expiresIn = 'soon';
    expect((await failure(getToken)).message).toMatch(/no usable blueprint token/);
  });

  it('treats an error body as a failure even when the status says success', async () => {
    const { getToken, entra: service } = await setup();
    service.fail('identity', 200, { error: 'invalid_grant', error_description: 'AADSTS70021: No matching federated identity record found.' });
    const error = await failure(getToken);
    expect(error.message).toMatch(/agent identity token request \(AADSTS70021\)/);
    expect(error.kind).toBe('unauthorized');
  });

  it('maps an unreachable endpoint to unavailable with executed=no', async () => {
    const { getToken, entra: service } = await setup();
    await service.close();
    entra = undefined;
    const error = await failure(getToken);
    expect(error.kind).toBe('unavailable');
    expect(error.detail.executed).toBe('no');
    expect(error.message).toMatch(/could not be reached/);
  });

  it('maps a deadline to timeout', async () => {
    const { getToken, entra: service } = await setup({ timeoutMs: 40 });
    service.delayMs = 400;
    expect((await failure(getToken)).kind).toBe('timeout');
  });

  it('does not leak the error text of the managed identity credential', async () => {
    const { getToken, entra: service } = await setup({
      getAssertion: async () => {
        throw new Error('CredentialUnavailableError: secret-detail for tenant 99999999');
      },
    });
    const error = await failure(getToken);
    expect(error.kind).toBe('unauthorized');
    expect(error.message).toMatch(/managed identity token for api:\/\/AzureADTokenExchange/);
    expect(error.message).not.toMatch(/secret-detail|99999999/);
    expect(service.requests).toHaveLength(0);
  });

  it('gives up on a managed identity credential that never answers, and does not stay stuck', async () => {
    const { getToken, entra: service } = await setup({ timeoutMs: 40, getAssertion: () => new Promise<string>(() => undefined) });
    const first = await failure(getToken);
    expect(first.kind).toBe('timeout');
    expect(first.message).toMatch(/Timed out getting the managed identity token/);
    // The next caller starts a new exchange instead of waiting on the abandoned one.
    expect((await failure(getToken)).kind).toBe('timeout');
    expect(service.requests).toHaveLength(0);
  });

  it('leaves no rejection behind when the credential throws synchronously', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { getToken } = await setup({
        timeoutMs: 30,
        getAssertion: () => {
          throw new Error('credential exploded');
        },
      });
      expect((await failure(getToken)).kind).toBe('unauthorized');
      // Past the deadline of the abandoned race.
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('agentUserTokens: configuration', () => {
  const base: AgentUserTokenConfig = {
    tenantId: TENANT,
    blueprintId: BLUEPRINT,
    agentIdentityId: AGENT,
    agentUser: USER_OID,
    scope: SCOPE,
    getAssertion: async () => ASSERTION,
  };

  it('validates everything up front', () => {
    expect(() => agentUserTokens(base)).not.toThrow();
    expect(() => agentUserTokens({ ...base, tenantId: 'contoso.onmicrosoft.com' })).not.toThrow();
    expect(() => agentUserTokens({ ...base, agentUser: 'agent-1@contoso.example' })).not.toThrow();
    expect(() => agentUserTokens({ ...base, tenantId: 'bad/tenant' })).toThrow(/tenant id/);
    expect(() => agentUserTokens({ ...base, blueprintId: 'not-a-guid' })).toThrow(/blueprint id must be a GUID/);
    expect(() => agentUserTokens({ ...base, agentIdentityId: 'x' })).toThrow(/agent identity id must be a GUID/);
    expect(() => agentUserTokens({ ...base, agentIdentityId: BLUEPRINT.toUpperCase() })).toThrow(/single-instance blueprint is not supported/);
    expect(() => agentUserTokens({ ...base, agentUser: 'not a user' })).toThrow(/object id \(GUID\) or a user principal name/);
    expect(() => agentUserTokens({ ...base, scope: '' })).toThrow(/single scope/);
    expect(() => agentUserTokens({ ...base, scope: 'a/.default b/.default' })).toThrow(/single scope/);
    expect(() => agentUserTokens({ ...base, authority: 'http://login.microsoftonline.com' })).toThrow(/https/);
    expect(() => agentUserTokens({ ...base, authority: 'nope' })).toThrow(BotdeskError);
  });
});
