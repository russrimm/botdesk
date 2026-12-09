/**
 * The Azure and Windows backends of the hub's computer registry (`local-chromium` and `mock` are in `factory.ts`).
 *
 * Every factory reads its settings from `hub.config`, names the missing settings when it cannot start (so a half-configured
 * backend answers `computer_unavailable` with something actionable), and loads its SDKs lazily. What each backend needs is
 * declared once (`REQUIREMENTS`): the factory checks it and the registry reports it, so the UI only offers backends that can
 * start. Nothing here has run against live Azure services in this repository's tests: the options handed to each backend are
 * covered by `backends.test.ts`.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { BotdeskError, type BackendKind, type BackendStatus, type Computer } from '@botdesk/shared';
import type * as computerCore from '@botdesk/computer-core';
import type * as azureIdentity from '@azure/identity';
import type { HubContext } from '../../context';
import type { SealedBlob } from '../../security/crypto';
import type { BackendFactory, BackendRequirements } from './factory';
import { createStateStore } from './state-store';

type Core = typeof computerCore;
type Identity = typeof azureIdentity;

/** The lazily loaded modules (replaced by fakes in tests). */
export interface BackendDeps {
  core(): Promise<Core>;
  identity(): Promise<Identity>;
}

const defaultDeps: BackendDeps = {
  core: () => import('@botdesk/computer-core'),
  identity: () => import('@azure/identity'),
};

const ARM_SCOPE = 'https://management.azure.com/.default';
/** How often an ephemeral computer saves its state while it runs, so a session the platform recycles loses little. */
export const SESSION_CHECKPOINT_MS = 5 * 60_000;

const unavailable = (message: string): BotdeskError => new BotdeskError('computer_unavailable', message, 503);

/** The names of the settings that are not set. */
export function missingSettings(settings: Record<string, unknown>): string[] {
  return Object.entries(settings)
    .filter(([, value]) => value === undefined || value === '')
    .map(([name]) => name);
}

/** Why a backend that is not available cannot be used, as the sentence `computer_unavailable` carries. */
export function unavailableMessage({ kind, missing, reason }: BackendStatus): string {
  if (missing && missing.length > 0) return `The ${kind} backend is not configured: set ${missing.join(', ')}.`;
  return `The ${kind} backend cannot run here.${reason ? ` ${reason}` : ''}`;
}

function requireSettings(backend: BackendKind, settings: Record<string, unknown>): void {
  const missing = missingSettings(settings);
  if (missing.length > 0) throw unavailable(unavailableMessage({ kind: backend, available: false, missing }));
}

/**
 * What each backend needs from the hub. The factory below checks the same declaration when it builds the computer, and the
 * registry reports it (`GET /api/computer/backends`): change one and the other follows.
 */
const REQUIREMENTS = {
  'local-linux-desktop': { unsupported: () => (process.platform === 'win32' ? undefined : 'It needs a Windows host with WSL2.') },
  'aca-sandbox': {
    settings: ({ sandbox, azure }) => ({
      SANDBOX_IMAGE: sandbox.image,
      SANDBOX_IDENTITY_ID: sandbox.identityId,
      SANDBOX_GROUP: sandbox.group,
      SANDBOX_REGION: sandbox.region,
      AZURE_TENANT_ID: azure.tenantId,
      AZURE_SUBSCRIPTION_ID: azure.subscriptionId,
      AZURE_RESOURCE_GROUP: azure.resourceGroup,
    }),
  },
  'aca-session': { settings: ({ sessionPoolEndpoint }) => ({ SESSION_POOL_ENDPOINT: sessionPoolEndpoint }) },
  'foundry-browser': {
    settings: ({ playwright }) => ({ PLAYWRIGHT_WORKSPACE_ID: playwright.workspaceId, PLAYWRIGHT_REGION: playwright.region }),
  },
  // The two routes need different settings (`W365_ROUTE`): the gateway route signs in as the agent user, the other opens a pool session.
  'w365-agents': {
    settings: ({ w365, azure }) =>
      w365.route === 'gateway'
        ? {
            AZURE_TENANT_ID: azure.tenantId,
            W365_BLUEPRINT_ID: w365.blueprintId,
            W365_AGENT_IDENTITY_ID: w365.agentIdentityId,
            W365_AGENT_USER: w365.agentUser,
          }
        : { W365_POOL_ID: w365.poolId, W365_SESSION_API: w365.sessionApi, W365_TOKEN_SCOPE: w365.tokenScope },
  },
} satisfies Partial<Record<BackendKind, BackendRequirements>>;

const requirementsOf = (kind: BackendKind): BackendRequirements | undefined =>
  (REQUIREMENTS as Partial<Record<BackendKind, BackendRequirements>>)[kind];

// -- the hub's identity and secret -------------------------------------------------------------------------------------

/** The `oid` claim of a JWT. Unverified: it only names the hub's own identity, read from a token Azure just issued to it. */
export function objectIdFromToken(token: string): string | undefined {
  const payload = token.split('.')[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { oid?: unknown };
    return typeof claims.oid === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(claims.oid) ? claims.oid : undefined;
  } catch {
    return undefined;
  }
}

const memo = <T>(cache: WeakMap<HubContext, Promise<T>>, hub: HubContext, load: () => Promise<T>): Promise<T> => {
  let found = cache.get(hub);
  if (!found) {
    found = load();
    cache.set(hub, found);
    // A failure must not stick: the next start tries again.
    found.catch(() => cache.delete(hub));
  }
  return found;
};

const objectIds = new WeakMap<HubContext, Promise<string>>();

/** `HUB_OBJECT_ID`, or the object id of whatever identity the hub's Azure credential resolves to. */
function hubObjectId(hub: HubContext, deps: BackendDeps): Promise<string> {
  return memo(objectIds, hub, async () => {
    if (hub.config.azure.hubObjectId) return hub.config.azure.hubObjectId;
    const { DefaultAzureCredential } = await deps.identity();
    const token = await new DefaultAzureCredential().getToken(ARM_SCOPE);
    const oid = objectIdFromToken(token.token);
    if (!oid) throw unavailable('The hub identity could not be determined. Set HUB_OBJECT_ID.');
    return oid;
  });
}

const SECRETS_COLLECTION = 'hub_secrets';
const SECRET_AAD = 'hub:backend-secret';
const secrets = new WeakMap<HubContext, Promise<Buffer>>();

/**
 * A random secret of this hub deployment, sealed in the document store: the root of the values that must stay stable across
 * restarts and replicas (session identifiers, per-computer tokens). The store has no compare-and-set, so a replica that
 * created it concurrently settles on whatever is stored once it reads it back.
 */
function hubSecret(hub: HubContext): Promise<Buffer> {
  return memo(secrets, hub, async () => {
    const read = async (): Promise<Buffer | undefined> => {
      const doc = await hub.store.get<{ id: string; sealed: SealedBlob }>(SECRETS_COLLECTION, 'backend');
      return doc ? Buffer.from((await hub.crypto.open(doc.sealed, SECRET_AAD)).reveal(), 'base64') : undefined;
    };
    const existing = await read();
    if (existing) return existing;
    const fresh = randomBytes(32);
    await hub.store.put(SECRETS_COLLECTION, { id: 'backend', sealed: await hub.crypto.seal(fresh.toString('base64'), SECRET_AAD) });
    return (await read()) ?? fresh;
  });
}

const derive = (secret: Buffer, purpose: string): string => createHmac('sha256', secret).update(purpose).digest('base64url');

const gatewaySlots = new WeakMap<HubContext, Set<string>>();

/**
 * Holds one of the hub's gateway slots while the computer runs. Every hub user's computer signs in as the same agent user, and it is
 * unvalidated whether their sessions stay separate, so only `max` run at a time (default 1): a further `start()` answers
 * `computer_unavailable` instead of risking a shared desktop. The slot is released by `stop()`, by a failed `start()`, and when the
 * computer reports `error` (the manager starts it again before using it, which asks for a slot again); a computer that recovers by
 * itself holds one again.
 */
function withGatewaySlot(computer: Computer, hub: HubContext, computerId: string, max: number): Computer {
  let held = gatewaySlots.get(hub);
  if (!held) {
    held = new Set();
    gatewaySlots.set(hub, held);
  }
  const slots = held;
  computer.on((event) => {
    if (event.type !== 'state') return;
    if (event.state === 'error' || event.state === 'stopped') slots.delete(computerId);
    else if (event.state === 'running') slots.add(computerId);
  });
  const start = computer.start.bind(computer);
  const stop = computer.stop.bind(computer);
  return new Proxy(computer, {
    get(target, prop) {
      if (prop === 'start') {
        return async (): Promise<void> => {
          if (!slots.has(computerId) && slots.size >= max) {
            throw unavailable(
              `The Windows 365 gateway route runs ${max} computer${max === 1 ? '' : 's'} at a time, because they all sign in as one agent user, and ${max === 1 ? 'another one is' : 'others are'} running. Stop ${max === 1 ? 'it' : 'one'} first, or raise W365_GATEWAY_MAX_COMPUTERS after checking that sessions of one agent user stay separate.`,
            );
          }
          slots.add(computerId);
          try {
            await start();
          } catch (error) {
            slots.delete(computerId);
            throw error;
          }
        };
      }
      if (prop === 'stop') {
        return async (opts?: { suspend?: boolean }): Promise<void> => {
          try {
            await stop(opts);
          } finally {
            slots.delete(computerId);
          }
        };
      }
      return forward(target, prop);
    },
  });
}

// -- Windows 365 through the Agent 365 Tooling Gateway ---------------------------------------------------------------

interface GatewaySetup {
  url: string;
  getToken: () => Promise<string>;
  /** Drops a token the gateway refused, so the retry gets a fresh one. */
  invalidateToken: (rejected: string) => void;
}

const gatewaySetups = new WeakMap<HubContext, Promise<GatewaySetup>>();

/**
 * The gateway URL and the agent user's token provider, shared by every computer of the hub: the agent user is one principal, so its
 * token is exchanged and refreshed once. A setup failure (a malformed id) answers `computer_unavailable` with the reason, and is
 * retried on the next start.
 */
function gatewaySetup(hub: HubContext, deps: BackendDeps): Promise<GatewaySetup> {
  return memo(gatewaySetups, hub, async () => {
    const { tenantId } = hub.config.azure;
    const { blueprintId, agentIdentityId, agentUser, tokenScope, gatewayUrl } = hub.config.w365;
    requireSettings('w365-agents', REQUIREMENTS['w365-agents'].settings(hub.config));
    const [core, { DefaultAzureCredential }] = await Promise.all([deps.core(), deps.identity()]);
    try {
      const url = gatewayUrl ?? core.gatewayUrlFor(tenantId as string);
      const tokens = core.agentUserTokens({
        tenantId: tenantId as string,
        blueprintId: blueprintId as string,
        agentIdentityId: agentIdentityId as string,
        agentUser: agentUser as string,
        scope: tokenScope ?? core.GATEWAY_TOKEN_SCOPE,
        // The managed identity is the blueprint's federated credential: the token it gets for this audience is the client assertion.
        getAssertion: core.cachedToken(new DefaultAzureCredential(), core.TOKEN_EXCHANGE_SCOPE),
        logger: (level, message, meta) => hub.log[level]({ backend: 'w365-agents', ...meta }, message),
      });
      return { url, getToken: tokens, invalidateToken: (rejected) => tokens.invalidate(rejected) };
    } catch (error) {
      throw unavailable(`The w365-agents backend could not be set up: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  });
}

// -- ephemeral computers ---------------------------------------------------------------------------------------------

const forward = (target: Computer, prop: string | symbol): unknown => {
  const value = Reflect.get(target, prop, target) as unknown;
  return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
};

/**
 * A computer whose `start()` restores the saved state and whose `stop()` saves it first (plus a timed checkpoint while it
 * runs), for hosts that destroy their disk on release.
 */
export function withPersistence(
  computer: Computer,
  key: string,
  persistence: computerCore.SessionPersistence,
  intervalMs = SESSION_CHECKPOINT_MS,
): Computer {
  const start = computer.start.bind(computer);
  const stop = computer.stop.bind(computer);
  // The persistence helper drives the real start/stop, so it gets a view of the computer that has them.
  const driven = new Proxy(computer, {
    get: (target, prop) => (prop === 'start' ? start : prop === 'stop' ? stop : forward(target, prop)),
  });
  let stopCheckpoints: (() => void) | undefined;
  return new Proxy(computer, {
    get(target, prop) {
      if (prop === 'start') {
        return async () => {
          await persistence.start(driven, key);
          stopCheckpoints ??= persistence.autoCheckpoint(driven, key, intervalMs);
        };
      }
      if (prop === 'stop') {
        return async () => {
          stopCheckpoints?.();
          stopCheckpoints = undefined;
          await persistence.stop(driven, key);
        };
      }
      return forward(target, prop);
    },
  });
}

// -- the factories -------------------------------------------------------------------------------------------------------

type Register = (kind: BackendKind, factory: BackendFactory, requirements?: BackendRequirements) => void;

export function registerRemoteBackends(registerFactory: Register, deps: BackendDeps = defaultDeps): void {
  // Every factory is registered with what it needs from the hub, so the registry can tell when it could not start.
  const register = (kind: BackendKind, factory: BackendFactory): void => registerFactory(kind, factory, requirementsOf(kind));

  register('local-linux-desktop', async ({ hub, computerId }) => {
    if (REQUIREMENTS['local-linux-desktop'].unsupported()) {
      throw unavailable('The local-linux-desktop backend runs in a WSL2 distro and needs a Windows host.');
    }
    const { createWslComputer } = await deps.core();
    const { autoSetup, enableVnc, headlessBrowser, port } = hub.config.wsl;
    return createWslComputer({
      id: computerId,
      stateDir: join(hub.config.home, 'wsl'),
      autoSetup,
      enableVnc,
      headlessBrowser,
      ...(port ? { port } : {}),
      onLog: (line) => hub.log.debug({ backend: 'local-linux-desktop' }, line),
    });
  });

  register('aca-sandbox', async ({ hub, userId, computerId, networkPolicy }) => {
    const { sandbox, azure } = hub.config;
    requireSettings('aca-sandbox', REQUIREMENTS['aca-sandbox'].settings(hub.config));
    const [{ createAcaSandboxComputer }, objectId, secret] = await Promise.all([deps.core(), hubObjectId(hub, deps), hubSecret(hub)]);
    return createAcaSandboxComputer({
      id: computerId,
      userId,
      computerId,
      hubObjectId: objectId,
      image: sandbox.image as string,
      tenantId: azure.tenantId as string,
      identityId: sandbox.identityId as string,
      group: {
        region: sandbox.region as string,
        subscriptionId: azure.subscriptionId as string,
        resourceGroup: azure.resourceGroup as string,
        sandboxGroup: sandbox.group as string,
      },
      networkPolicy,
      // Next to the Entra-protected port: a token only this hub can derive.
      computerToken: derive(secret, `computer-token:${computerId}`),
      env: {},
    });
  });

  register('aca-session', async ({ hub, userId, computerId }) => {
    requireSettings('aca-session', REQUIREMENTS['aca-session'].settings(hub.config));
    const [{ createAcaSessionComputer, persistAroundSession }, secret] = await Promise.all([deps.core(), hubSecret(hub)]);
    const computer = createAcaSessionComputer({
      id: computerId,
      userId,
      computerId,
      poolEndpoint: hub.config.sessionPoolEndpoint as string,
      identifierSalt: derive(secret, 'aca-session-identifier'),
      env: {},
    });
    const persistence = persistAroundSession(createStateStore(hub), {
      onError: (error, phase) => hub.log.warn({ err: error, phase, backend: 'aca-session' }, 'computer state could not be saved or restored'),
    });
    return withPersistence(computer, `${userId}/${computerId}`, persistence);
  });

  register('foundry-browser', async ({ hub, computerId, networkPolicy }) => {
    const { workspaceId, region, secretStoreId } = hub.config.playwright;
    requireSettings('foundry-browser', REQUIREMENTS['foundry-browser'].settings(hub.config));
    const { FoundryBrowserComputer } = await deps.core();
    return new FoundryBrowserComputer({
      id: computerId,
      workspaceId: workspaceId as string,
      region: region as string,
      auth: { kind: 'entra' },
      networkPolicy,
      ...(secretStoreId ? { secretStoreId } : {}),
      logger: (level, message, meta) => hub.log[level]({ backend: 'foundry-browser', ...meta }, message),
    });
  });

  register('w365-agents', async ({ hub, userId, computerId }) => {
    requireSettings('w365-agents', REQUIREMENTS['w365-agents'].settings(hub.config));
    const logger: computerCore.BackendLogger = (level, message, meta) => hub.log[level]({ backend: 'w365-agents', ...meta }, message);
    const { route, poolId, sessionApi, tokenScope, browserMode } = hub.config.w365;
    if (route === 'gateway') {
      const [core, setup] = await Promise.all([deps.core(), gatewaySetup(hub, deps)]);
      // The Cloud PC belongs to the agent user, not to the signed-in user: there is no session kind and no screen-share viewer.
      const computer = new core.W365Computer({
        id: computerId,
        gateway: { url: setup.url, invalidateToken: setup.invalidateToken, ...(browserMode ? { browserMode } : {}) },
        getToken: setup.getToken,
        logger,
      });
      return withGatewaySlot(computer, hub, computerId, hub.config.w365.gatewayMaxComputers);
    }
    const [core, { DefaultAzureCredential }] = await Promise.all([deps.core(), deps.identity()]);
    // With Entra sign-in the user's external id is their object id: the interactive session belongs to them.
    const user = hub.config.authMode === 'entra' ? await hub.users.get(userId) : undefined;
    return new core.W365Computer({
      id: computerId,
      sessionApiBase: sessionApi as string,
      poolId: poolId as string,
      getToken: core.cachedToken(new DefaultAzureCredential(), tokenScope as string),
      ...(user ? { sessionKind: { kind: 'human' as const, userObjectId: user.externalId } } : {}),
      logger,
    });
  });
}
