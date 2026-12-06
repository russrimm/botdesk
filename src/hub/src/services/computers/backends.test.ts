import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { persistAroundSession, TOKEN_EXCHANGE_SCOPE, W365Error, gatewayUrlFor } from '@botdesk/computer-core';
import { FakeComputer } from '@botdesk/computer-core/testing';
import { BotdeskError, DEFAULT_NETWORK_POLICY, type BackendKind, type Computer, type NetworkPolicy } from '@botdesk/shared';
import type { HubConfig } from '../../config';
import type { HubContext } from '../../context';
import { SESSION_CHECKPOINT_MS, objectIdFromToken, registerRemoteBackends, withPersistence, type BackendDeps } from './backends';
import type { BackendContext, BackendFactory } from './factory';
import { createTestHub, waitFor, type TestHub } from '../../test-harness';

const OID = '0b8a7d2e-4c1f-4f3a-9d57-1a2b3c4d5e6f';
const jwt = (claims: Record<string, unknown>): string =>
  ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'signature'].join('.');

interface Captured {
  wsl?: Record<string, unknown>;
  sandbox?: Record<string, unknown>;
  session?: Record<string, unknown>;
  foundry?: Record<string, unknown>;
  w365?: Record<string, unknown>;
  cachedToken?: { scope: string }[];
  agentTokens: Record<string, unknown>[];
  invalidated: (string | undefined)[];
  discovered: string[];
  armTokenCalls: string[];
  /** Makes the next `W365Computer.start()` calls fail. */
  startFails?: boolean;
  sessionComputer?: FakeComputer;
}

function fakeDeps(over: { token?: string; discovery?: { fail: boolean } } = {}): { deps: BackendDeps; seen: Captured } {
  const seen: Captured = { cachedToken: [], agentTokens: [], invalidated: [], discovered: [], armTokenCalls: [] };
  const core = {
    createWslComputer: (options: Record<string, unknown>) => {
      seen.wsl = options;
      return new FakeComputer({ id: String(options.id), backend: 'local-linux-desktop' });
    },
    createAcaSandboxComputer: (options: Record<string, unknown>) => {
      seen.sandbox = options;
      return new FakeComputer({ id: String(options.id), backend: 'aca-sandbox' });
    },
    createAcaSessionComputer: (options: Record<string, unknown>) => {
      seen.session = options;
      seen.sessionComputer = new FakeComputer({ id: String(options.id), backend: 'aca-session' });
      return seen.sessionComputer;
    },
    persistAroundSession,
    FoundryBrowserComputer: class {
      constructor(options: Record<string, unknown>) {
        seen.foundry = options;
      }
    },
    W365Computer: class extends FakeComputer {
      constructor(options: Record<string, unknown>) {
        super({ id: String(options.id), backend: 'w365-agents' });
        seen.w365 = options;
      }

      override async start(): Promise<void> {
        if (seen.startFails) throw new Error('The Cloud PC could not be started.');
        await super.start();
      }
    },
    cachedToken: (_credential: unknown, scope: string) => {
      seen.cachedToken?.push({ scope });
      return async () => 'bearer';
    },
    TOKEN_EXCHANGE_SCOPE,
    gatewayUrlFor,
    discoverGatewayScope: async (url: string) => {
      seen.discovered.push(url);
      if (over.discovery?.fail) {
        throw new W365Error('Could not read the Agent 365 Tooling Gateway discovery metadata. Set W365_TOKEN_SCOPE to the scope of the server.', {
          kind: 'unavailable',
          executed: 'no',
        });
      }
      return 'api://discovered/.default';
    },
    agentUserTokens: (options: Record<string, unknown>) => {
      if (options['agentIdentityId'] === 'invalid') throw new BotdeskError('bad_request', 'The agent identity id must be a GUID.', 400);
      seen.agentTokens.push(options);
      return Object.assign(async () => 'agent-user-bearer', { invalidate: (rejected?: string) => void seen.invalidated.push(rejected) });
    },
  };
  const identity = {
    DefaultAzureCredential: class {
      async getToken(scope: string) {
        seen.armTokenCalls.push(scope);
        return { token: over.token ?? jwt({ oid: OID }), expiresOnTimestamp: Date.now() + 3_600_000 };
      }
    },
  };
  return { deps: { core: async () => core as never, identity: async () => identity as never }, seen };
}

const AZURE_ENV = {
  SANDBOX_IMAGE: 'acr.example/computer:1',
  SANDBOX_IDENTITY_ID: '/subscriptions/s/resourceGroups/r/providers/Microsoft.ManagedIdentity/userAssignedIdentities/sbx',
  SANDBOX_GROUP: 'botdesk-sandboxes',
  SANDBOX_REGION: 'eastus',
  AZURE_TENANT_ID: 'tenant-1',
  AZURE_SUBSCRIPTION_ID: 'sub-1',
  AZURE_RESOURCE_GROUP: 'rg-1',
};

const w365Config = (over: Partial<HubConfig['w365']> = {}): HubConfig['w365'] => ({ route: 'session-api', gatewayMaxComputers: 1, ...over });

describe('the Azure and Windows backends of the computer registry', () => {
  let th: TestHub;
  let userId: string;
  const factories = new Map<BackendKind, BackendFactory>();

  const register = (deps: BackendDeps): void => {
    factories.clear();
    registerRemoteBackends((kind, factory) => void factories.set(kind, factory), deps);
  };
  const build = (kind: BackendKind, hub: HubContext = th.hub, networkPolicy: NetworkPolicy = DEFAULT_NETWORK_POLICY, computerId = 'cmp_1') => {
    const context: BackendContext = { hub, userId, computerId, dataDir: join(hub.config.home, 'computers', userId), networkPolicy };
    const factory = factories.get(kind);
    if (!factory) throw new Error(`no factory for ${kind}`);
    return Promise.resolve(factory(context));
  };
  /** The same hub with other settings (and fresh per-hub caches), sharing the store and the keys. */
  const hubWith = (patch: Partial<HubConfig>): HubContext => ({ ...th.hub, config: { ...th.hub.config, ...patch } });

  beforeEach(async () => {
    th = await createTestHub({ env: AZURE_ENV });
    userId = (await th.user()).id;
  });
  afterEach(async () => {
    await th.close();
  });

  it('registers every backend kind the hub can be configured with', () => {
    register(fakeDeps().deps);
    expect([...factories.keys()].sort()).toEqual(['aca-sandbox', 'aca-session', 'foundry-browser', 'local-linux-desktop', 'w365-agents']);
  });

  it('names every missing setting instead of failing obscurely', async () => {
    register(fakeDeps().deps);
    const bare = await createTestHub();
    try {
      const message = async (kind: BackendKind): Promise<string> =>
        build(kind, bare.hub).then(
          () => 'started',
          (error: Error) => error.message,
        );
      expect(await message('aca-sandbox')).toBe(
        'The aca-sandbox backend is not configured: set SANDBOX_IMAGE, SANDBOX_IDENTITY_ID, SANDBOX_GROUP, SANDBOX_REGION, AZURE_TENANT_ID, AZURE_SUBSCRIPTION_ID, AZURE_RESOURCE_GROUP.',
      );
      expect(await message('aca-session')).toBe('The aca-session backend is not configured: set SESSION_POOL_ENDPOINT.');
      expect(await message('foundry-browser')).toBe('The foundry-browser backend is not configured: set PLAYWRIGHT_WORKSPACE_ID, PLAYWRIGHT_REGION.');
      expect(await message('w365-agents')).toBe('The w365-agents backend is not configured: set W365_POOL_ID, W365_SESSION_API, W365_TOKEN_SCOPE.');
      await expect(build('aca-session', bare.hub)).rejects.toMatchObject({ code: 'computer_unavailable', status: 503 });
    } finally {
      await bare.close();
    }
  });

  describe('local-linux-desktop (WSL2)', () => {
    const onPlatform = async <T>(platform: string, run: () => Promise<T>): Promise<T> => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
      Object.defineProperty(process, 'platform', { ...original, value: platform });
      try {
        return await run();
      } finally {
        Object.defineProperty(process, 'platform', original);
      }
    };

    it('needs a Windows host', async () => {
      register(fakeDeps().deps);
      await expect(onPlatform('linux', () => build('local-linux-desktop'))).rejects.toMatchObject({ code: 'computer_unavailable' });
    });

    it('keeps its state under the hub home and takes its options from the configuration', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const hub = hubWith({ wsl: { autoSetup: true, enableVnc: true, headlessBrowser: false, port: 18090 } });
      await onPlatform('win32', () => build('local-linux-desktop', hub));
      expect(seen.wsl).toMatchObject({ id: 'cmp_1', stateDir: join(hub.config.home, 'wsl'), autoSetup: true, enableVnc: true, headlessBrowser: false, port: 18090 });

      await onPlatform('win32', () => build('local-linux-desktop'));
      expect(seen.wsl).toMatchObject({ autoSetup: false, enableVnc: false, headlessBrowser: false });
      expect(seen.wsl).not.toHaveProperty('port');
    });
  });

  describe('aca-sandbox', () => {
    it('passes the deployment settings, the hub identity and the user\'s network policy', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const policy: NetworkPolicy = { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true };
      await build('aca-sandbox', hubWith({ azure: { ...th.hub.config.azure, hubObjectId: OID } }), policy);
      expect(seen.sandbox).toMatchObject({
        id: 'cmp_1',
        userId,
        computerId: 'cmp_1',
        hubObjectId: OID,
        image: AZURE_ENV.SANDBOX_IMAGE,
        tenantId: 'tenant-1',
        identityId: AZURE_ENV.SANDBOX_IDENTITY_ID,
        group: { region: 'eastus', subscriptionId: 'sub-1', resourceGroup: 'rg-1', sandboxGroup: 'botdesk-sandboxes' },
        networkPolicy: policy,
        env: {},
      });
      expect(seen.armTokenCalls).toEqual([]); // HUB_OBJECT_ID needs no token
    });

    it('reads its identity from its own Azure token when HUB_OBJECT_ID is not set, once', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const hub = hubWith({});
      await build('aca-sandbox', hub);
      await build('aca-sandbox', hub, DEFAULT_NETWORK_POLICY, 'cmp_2');
      expect(seen.sandbox?.hubObjectId).toBe(OID);
      expect(seen.armTokenCalls).toEqual(['https://management.azure.com/.default']);
    });

    it('says so, and tries again later, when the identity cannot be determined', async () => {
      const failing = fakeDeps({ token: 'not-a-jwt' });
      register(failing.deps);
      const hub = hubWith({});
      await expect(build('aca-sandbox', hub)).rejects.toMatchObject({
        code: 'computer_unavailable',
        message: 'The hub identity could not be determined. Set HUB_OBJECT_ID.',
      });
      const working = fakeDeps();
      register(working.deps);
      await build('aca-sandbox', hub);
      expect(working.seen.sandbox?.hubObjectId).toBe(OID);
    });

    it('derives a per-computer token only this hub can compute, stable across restarts', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const hub = hubWith({ azure: { ...th.hub.config.azure, hubObjectId: OID } });
      await build('aca-sandbox', hub, DEFAULT_NETWORK_POLICY, 'cmp_1');
      const first = seen.sandbox?.computerToken as string;
      await build('aca-sandbox', hub, DEFAULT_NETWORK_POLICY, 'cmp_2');
      const second = seen.sandbox?.computerToken as string;
      expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(second).not.toBe(first);

      // A new process: a new context over the same store and keys reads the same secret back.
      await build('aca-sandbox', { ...hub }, DEFAULT_NETWORK_POLICY, 'cmp_1');
      expect(seen.sandbox?.computerToken).toBe(first);

      // The secret is sealed in the store, never written in the clear.
      const stored = await th.hub.store.get<{ sealed: { ct: string } }>('hub_secrets', 'backend');
      expect(stored?.sealed.ct).toBeTruthy();
      expect(JSON.stringify(stored)).not.toContain(first);
    });
  });

  describe('aca-session', () => {
    const configured = (): HubContext => hubWith({ sessionPoolEndpoint: 'https://pool.example.eastus.azurecontainerapps.io' });

    it('uses the pool endpoint and a stable, secret identifier salt', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const hub = configured();
      await build('aca-session', hub);
      expect(seen.session).toMatchObject({ id: 'cmp_1', userId, computerId: 'cmp_1', poolEndpoint: 'https://pool.example.eastus.azurecontainerapps.io', env: {} });
      const salt = seen.session?.identifierSalt as string;
      expect(salt.length).toBeGreaterThanOrEqual(16);
      await build('aca-session', { ...hub });
      expect(seen.session?.identifierSalt).toBe(salt);
      expect(salt).not.toBe(seen.sandbox?.computerToken);
    });

    it('keeps the computer\'s files and sign-ins between sessions, sealed at rest', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const hub = configured();
      const computer = await build('aca-session', hub);
      const underlying = seen.sessionComputer as FakeComputer;
      const cookies = new TextEncoder().encode('cookie: session=super-secret-sign-in');
      underlying.exportState = async () => cookies;
      const imported: Uint8Array[] = [];
      underlying.importState = async (data) => void imported.push(data);

      await computer.start();
      expect(underlying.callsTo('start')).toHaveLength(1);
      expect(imported).toEqual([]); // nothing was saved yet

      await computer.stop();
      expect(underlying.callsTo('stop')).toHaveLength(1);

      const dir = join(hub.config.home, 'session-state', userId);
      const files = await readdir(dir);
      expect(files).toEqual(['cmp_1.json']);
      const onDisk = await readFile(join(dir, files[0] as string), 'utf8');
      expect(onDisk).not.toContain('super-secret-sign-in');
      expect(onDisk).not.toContain(Buffer.from(cookies).toString('base64'));

      // The next session of the same computer gets it back.
      const again = await build('aca-session', hub);
      (seen.sessionComputer as FakeComputer).importState = async (data) => void imported.push(data);
      await again.start();
      expect(imported.map((data) => new TextDecoder().decode(data))).toEqual(['cookie: session=super-secret-sign-in']);
    });
  });

  it('foundry-browser: an Entra-authenticated workspace session with the secret store and the user\'s policy', async () => {
    const { deps, seen } = fakeDeps();
    register(deps);
    const policy: NetworkPolicy = { mode: 'allowlist-only', hosts: ['acme.test'], blockPrivateRanges: true };
    const hub = hubWith({ playwright: { workspaceId: 'ws-1', region: 'eastus', secretStoreId: 'store-1' } });
    await build('foundry-browser', hub, policy);
    expect(seen.foundry).toMatchObject({ id: 'cmp_1', workspaceId: 'ws-1', region: 'eastus', auth: { kind: 'entra' }, secretStoreId: 'store-1', networkPolicy: policy });
    expect(() => (seen.foundry?.logger as (level: string, message: string) => void)('info', 'created a browser session')).not.toThrow();

    await build('foundry-browser', hubWith({ playwright: { workspaceId: 'ws-1', region: 'eastus' } }));
    expect(seen.foundry).not.toHaveProperty('secretStoreId');
  });

  describe('w365-agents', () => {
    const configured: Partial<HubConfig> = {
      w365: w365Config({ poolId: 'pool-1', sessionApi: 'https://api.example.com', tokenScope: 'api://w365/.default' }),
    };

    it('asks for tokens in the configured scope, and ties the session to the signed-in user with Entra', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const user = await th.hub.users.ensureUser({ externalId: OID, name: 'Ada Lovelace' });
      userId = user.id;
      await build('w365-agents', hubWith({ ...configured, authMode: 'entra' }));
      expect(seen.cachedToken).toEqual([{ scope: 'api://w365/.default' }]);
      expect(seen.w365).toMatchObject({
        id: 'cmp_1',
        sessionApiBase: 'https://api.example.com',
        poolId: 'pool-1',
        sessionKind: { kind: 'human', userObjectId: OID },
      });
      await expect((seen.w365?.getToken as () => Promise<string>)()).resolves.toBe('bearer');
    });

    it('has no user binding in development mode', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      await build('w365-agents', hubWith(configured));
      expect(seen.w365).not.toHaveProperty('sessionKind');
    });
  });

  describe('w365-agents on the Agent 365 Tooling Gateway route', () => {
    const BLUEPRINT = '11111111-1111-4111-8111-111111111111';
    const AGENT = '22222222-2222-4222-8222-222222222222';
    const gatewayConfig = (over: Partial<HubConfig['w365']> = {}): Partial<HubConfig> => ({
      w365: w365Config({ route: 'gateway', blueprintId: BLUEPRINT, agentIdentityId: AGENT, agentUser: 'agent-1@contoso.example', tokenScope: 'api://agent365/.default', ...over }),
    });

    it('names every missing setting', async () => {
      register(fakeDeps().deps);
      const message = (hub: HubContext): Promise<string> =>
        build('w365-agents', hub).then(
          () => 'started',
          (error: Error) => error.message,
        );
      expect(await message(hubWith({ w365: w365Config({ route: 'gateway' }) }))).toBe(
        'The w365-agents backend is not configured: set W365_BLUEPRINT_ID, W365_AGENT_IDENTITY_ID, W365_AGENT_USER.',
      );
      expect(await message(hubWith({ azure: {}, w365: w365Config({ route: 'gateway' }) }))).toBe(
        'The w365-agents backend is not configured: set AZURE_TENANT_ID, W365_BLUEPRINT_ID, W365_AGENT_IDENTITY_ID, W365_AGENT_USER.',
      );
    });

    it('starts the computer as the agent user: the gateway URL of the tenant, no pool, no session API and no user binding', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      await build('w365-agents', hubWith({ ...gatewayConfig(), authMode: 'entra' }));
      expect(seen.w365).toMatchObject({ id: 'cmp_1', gateway: { url: gatewayUrlFor('tenant-1') } });
      for (const absent of ['sessionApiBase', 'poolId', 'sessionKind']) expect(seen.w365).not.toHaveProperty(absent);
      expect(seen.agentTokens).toEqual([
        expect.objectContaining({ tenantId: 'tenant-1', blueprintId: BLUEPRINT, agentIdentityId: AGENT, agentUser: 'agent-1@contoso.example', scope: 'api://agent365/.default' }),
      ]);
      // The credential behind the blueprint's federated identity credential asks for the token exchange audience.
      expect(seen.cachedToken).toEqual([{ scope: 'api://AzureADTokenExchange/.default' }]);
      await expect((seen.agentTokens[0]?.getAssertion as () => Promise<string>)()).resolves.toBe('bearer');
      await expect((seen.w365?.getToken as () => Promise<string>)()).resolves.toBe('agent-user-bearer');
      // A token the gateway refuses is dropped from the provider's cache, so the retry exchanges a fresh one.
      (seen.w365?.gateway as { invalidateToken: (rejected: string) => void }).invalidateToken('refused-token');
      expect(seen.invalidated).toEqual(['refused-token']);
      expect(seen.discovered).toEqual([]);
      expect(() => (seen.agentTokens[0]?.logger as (level: string, message: string) => void)('warn', 'refreshing')).not.toThrow();
      expect(() => (seen.w365?.logger as (level: string, message: string) => void)('info', 'started')).not.toThrow();
    });

    it('reads the scope from the gateway when W365_TOKEN_SCOPE is not set', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      await build('w365-agents', hubWith(gatewayConfig({ tokenScope: undefined })));
      expect(seen.discovered).toEqual([gatewayUrlFor('tenant-1')]);
      expect(seen.agentTokens[0]).toMatchObject({ scope: 'api://discovered/.default' });
    });

    it('uses W365_GATEWAY_URL when it is set', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const url = 'https://gateway.contoso.example/agents/tenants/t/servers/mcp_W365ComputerUse';
      await build('w365-agents', hubWith(gatewayConfig({ gatewayUrl: url, tokenScope: undefined })));
      expect(seen.w365).toMatchObject({ gateway: { url } });
      expect(seen.discovered).toEqual([url]);
    });

    it('shares one token provider between the hub computers', async () => {
      const { deps, seen } = fakeDeps();
      register(deps);
      const hub = hubWith(gatewayConfig());
      await build('w365-agents', hub);
      await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, 'cmp_2');
      expect(seen.agentTokens).toHaveLength(1);
      expect(seen.w365).toMatchObject({ id: 'cmp_2' });
    });

    it('explains a gateway whose scope cannot be discovered, and tries again on the next start', async () => {
      const discovery = { fail: true };
      const { deps, seen } = fakeDeps({ discovery });
      register(deps);
      const hub = hubWith(gatewayConfig({ tokenScope: undefined }));
      await expect(build('w365-agents', hub)).rejects.toMatchObject({
        code: 'computer_unavailable',
        status: 503,
        message: expect.stringMatching(/The w365-agents backend could not be set up: .*Set W365_TOKEN_SCOPE/),
      });
      discovery.fail = false;
      await build('w365-agents', hub);
      expect(seen.discovered).toHaveLength(2);
      expect(seen.w365).toMatchObject({ gateway: { url: gatewayUrlFor('tenant-1') } });
    });

    it('reports a malformed setting as computer_unavailable, not as a bad request of the user', async () => {
      register(fakeDeps().deps);
      await expect(build('w365-agents', hubWith(gatewayConfig({ agentIdentityId: 'invalid' })))).rejects.toMatchObject({
        code: 'computer_unavailable',
        message: 'The w365-agents backend could not be set up: The agent identity id must be a GUID.',
      });
    });

    describe('the number of computers', () => {
      const started = async (hub: HubContext, computerId: string): Promise<Computer> => {
        const computer = await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, computerId);
        await computer.start();
        return computer;
      };

      it('runs one at a time by default, because every hub user signs in as the same agent user', async () => {
        const { deps } = fakeDeps();
        register(deps);
        const hub = hubWith(gatewayConfig());
        const first = await started(hub, 'cmp_1');
        await first.start(); // starting a running computer again is not a second computer
        const second = await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, 'cmp_2');
        await expect(second.start()).rejects.toMatchObject({
          code: 'computer_unavailable',
          status: 503,
          message: expect.stringMatching(/runs 1 computer at a time.*W365_GATEWAY_MAX_COMPUTERS/),
        });
        await first.stop();
        await second.start();
        await second.stop();
      });

      it('gives the slot back when a start fails', async () => {
        const { deps, seen } = fakeDeps();
        register(deps);
        const hub = hubWith(gatewayConfig());
        const first = await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, 'cmp_1');
        seen.startFails = true;
        await expect(first.start()).rejects.toThrow(/could not be started/);
        seen.startFails = false;
        await started(hub, 'cmp_2');
      });

      it('allows as many as W365_GATEWAY_MAX_COMPUTERS says', async () => {
        const { deps } = fakeDeps();
        register(deps);
        const hub = hubWith(gatewayConfig({ gatewayMaxComputers: 2 }));
        await started(hub, 'cmp_1');
        await started(hub, 'cmp_2');
        const third = await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, 'cmp_3');
        await expect(third.start()).rejects.toMatchObject({ message: expect.stringMatching(/runs 2 computers at a time/) });
      });

      it('gives the slot back when a running computer reports an error, and takes one again when it recovers by itself', async () => {
        const { deps } = fakeDeps();
        register(deps);
        const hub = hubWith(gatewayConfig());
        const first = await started(hub, 'cmp_1');
        const second = await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, 'cmp_2');
        await expect(second.start()).rejects.toMatchObject({ code: 'computer_unavailable' });
        // The first computer lost its Cloud PC and could not get another. Nobody stopped it, but it no longer holds one.
        (first as unknown as FakeComputer).emit({ type: 'state', state: 'error', detail: 'The Cloud PC session was lost.' });
        await second.start();
        // It then recovers by itself (a tool call re-acquires): it holds a Cloud PC again, so a third computer is refused.
        (first as unknown as FakeComputer).emit({ type: 'state', state: 'running' });
        const third = await build('w365-agents', hub, DEFAULT_NETWORK_POLICY, 'cmp_3');
        await expect(third.start()).rejects.toMatchObject({ message: expect.stringMatching(/runs 1 computer at a time/) });
      });

      it('does not limit the session API route', async () => {
        const { deps } = fakeDeps();
        register(deps);
        const hub = hubWith({ w365: w365Config({ poolId: 'pool-1', sessionApi: 'https://api.example.com', tokenScope: 'api://w365/.default' }) });
        await started(hub, 'cmp_1');
        await started(hub, 'cmp_2');
      });
    });
  });
});

describe('objectIdFromToken', () => {
  it('reads the object id claim and nothing else', () => {
    expect(objectIdFromToken(jwt({ oid: OID, sub: 'x' }))).toBe(OID);
    expect(objectIdFromToken(jwt({ oid: 'not-a-guid' }))).toBeUndefined();
    expect(objectIdFromToken(jwt({ sub: 'x' }))).toBeUndefined();
    expect(objectIdFromToken('garbage')).toBeUndefined();
    expect(objectIdFromToken('a.%%%.c')).toBeUndefined();
  });
});

describe('withPersistence', () => {
  const memory = () => {
    const blobs = new Map<string, Uint8Array>();
    return {
      blobs,
      store: {
        get: async (key: string) => blobs.get(key),
        put: async (key: string, data: Uint8Array) => void blobs.set(key, data),
      },
    };
  };
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
  const text = (data: Uint8Array | undefined): string | undefined => (data ? new TextDecoder().decode(data) : undefined);

  it('restores on start, saves before stopping, and forwards everything else to the computer', async () => {
    const { blobs, store } = memory();
    blobs.set('u/c', bytes('saved earlier'));
    const inner = new FakeComputer({ id: 'inner', backend: 'aca-session' });
    const imported: string[] = [];
    inner.importState = async (data) => void imported.push(text(data) as string);
    inner.exportState = async () => bytes('state at stop');
    const computer: Computer = withPersistence(inner, 'u/c', persistAroundSession(store), 60_000);

    expect(computer.id).toBe('inner');
    expect(computer.backend).toBe('aca-session');
    await computer.start();
    expect(imported).toEqual(['saved earlier']);
    const screen = await computer.openScreen({ url: 'https://acme.test' });
    expect(await inner.listScreens()).toHaveLength(1);
    expect(screen.url).toBe('https://acme.test');

    await computer.stop();
    expect(text(blobs.get('u/c'))).toBe('state at stop');
    expect(inner.callsTo('stop')).toHaveLength(1);
  });

  it('checkpoints while the computer runs, and only then', async () => {
    const { blobs, store } = memory();
    const inner = new FakeComputer({ id: 'inner', backend: 'aca-session' });
    let version = 0;
    inner.exportState = async () => bytes(`v${++version}`);
    const computer = withPersistence(inner, 'u/c', persistAroundSession(store), 15);
    await computer.start();
    await waitFor(() => (version >= 2 ? true : undefined), 2000);
    await computer.stop();
    const saved = version;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(version).toBe(saved); // the timer stopped with the computer
    expect(text(blobs.get('u/c'))).toBe(`v${saved}`);
  });

  it('keeps the checkpoint interval at five minutes by default', () => {
    expect(SESSION_CHECKPOINT_MS).toBe(300_000);
  });

  it('still stops the computer when saving fails, and reports the failure', async () => {
    const inner = new FakeComputer({ id: 'inner', backend: 'aca-session' });
    inner.exportState = async () => {
      throw new Error('export failed');
    };
    const errors: string[] = [];
    const computer = withPersistence(inner, 'u/c', persistAroundSession(memory().store, { onError: (_e, phase) => void errors.push(phase) }), 60_000);
    await computer.start();
    await expect(computer.stop()).rejects.toThrow('export failed');
    expect(inner.callsTo('stop')).toHaveLength(1);
    expect(errors).toEqual(['save']);
  });
});
