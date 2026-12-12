import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import { EnvelopeCrypto, LocalKeyProvider, StaticKeyProvider, type KeyProvider } from './security/crypto';
import { EventBus } from './realtime';
import type { HubConfig } from './config';
import { UsersRepo } from './repos/users';
import { SqliteDocStore } from './store/sqlite-store';
import type { DocStore } from './store/doc-store';

/** Everything route modules and services need. Extend with new services as fields (keep construction in `createContext`). */
export interface HubContext {
  config: HubConfig;
  log: FastifyBaseLogger;
  store: DocStore;
  bus: EventBus;
  keys: KeyProvider;
  crypto: EnvelopeCrypto;
  users: UsersRepo;
  /** Services registered by feature modules (e.g. `ctx.services.get('computers')`). */
  services: Map<string, unknown>;
  /** Run on shutdown, in reverse registration order. */
  onClose: (() => Promise<void> | void)[];
  /**
   * Run first when the server starts to close, in reverse registration order, while its WebSockets are still open: work that
   * has to end cleanly because of them (live phone calls) goes here. `onClose` hooks only run after the sockets are gone.
   */
  onDrain: (() => Promise<void> | void)[];
  /**
   * Runs the `onDrain` hooks; one that fails is logged and does not stop the others. It gives up after `timeoutMs` (default
   * 5 s): Fastify fails the whole close, and skips closing the WebSockets, when a `preClose` hook outlasts its own 10 s limit.
   */
  drain(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/** Well under Fastify's default hook timeout (10 s), so a slow drain never makes the server's close fail. */
const DRAIN_TIMEOUT_MS = 5000;

export interface ContextOverrides {
  store?: DocStore;
  keys?: KeyProvider;
  log?: FastifyBaseLogger;
}

const REDACT = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-ms-client-principal"]',
  '*.password',
  '*.secret',
  '*.value',
  '*.token',
  '*.totpSecret',
];

export async function createContext(config: HubConfig, overrides: ContextOverrides = {}): Promise<HubContext> {
  const log =
    overrides.log ??
    pino({ level: config.testMode ? 'silent' : config.logLevel, redact: { paths: REDACT, censor: '[REDACTED]' } });

  const store = overrides.store ?? (await openStore(config));
  const keys = overrides.keys ?? (await openKeys(config));

  const ctx: HubContext = {
    config,
    log,
    store,
    bus: new EventBus(),
    keys,
    crypto: new EnvelopeCrypto(keys),
    users: new UsersRepo(store, config),
    services: new Map(),
    onClose: [],
    onDrain: [],
    async drain(timeoutMs = DRAIN_TIMEOUT_MS) {
      const hooks = async (): Promise<void> => {
        for (const fn of [...ctx.onDrain].reverse()) {
          try {
            await fn();
          } catch (err) {
            log.warn({ err }, 'drain hook failed');
          }
        }
      };
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          log.warn({ timeoutMs }, 'drain hooks took too long; closing the server anyway');
          resolve();
        }, timeoutMs);
        timer.unref();
      });
      try {
        await Promise.race([hooks(), late]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      for (const fn of [...ctx.onClose].reverse()) {
        try {
          await fn();
        } catch (err) {
          log.warn({ err }, 'shutdown hook failed');
        }
      }
      await store.close();
    },
  };
  // Registered first so it runs last: the private temp home of a test hub is removed after every other hook ran.
  if (config.testMode && isPrivateTestHome(config.home)) {
    ctx.onClose.push(() => rm(config.home, { recursive: true, force: true, maxRetries: 3 }));
  }
  return ctx;
}

/** `config.ts` hands test hubs `<tmp>/botdesk-test-<uuid>`; only that exact shape is ever deleted. */
function isPrivateTestHome(home: string): boolean {
  return resolve(dirname(home)) === resolve(tmpdir()) && basename(home).startsWith('botdesk-test-');
}

async function openStore(config: HubConfig): Promise<DocStore> {
  if (config.store === 'cosmos') {
    if (!config.cosmosEndpoint) throw new Error('STORE=cosmos requires COSMOS_ENDPOINT');
    const { CosmosDocStore } = await import('./store/cosmos-store');
    return CosmosDocStore.connect(config.cosmosEndpoint, config.cosmosDatabase);
  }
  return new SqliteDocStore(config.testMode ? ':memory:' : join(config.home, 'botdesk.db'));
}

async function openKeys(config: HubConfig): Promise<KeyProvider> {
  if (config.keyVaultUrl) {
    const { KeyVaultKeyProvider } = await import('./security/keyvault-provider');
    return KeyVaultKeyProvider.connect(config.keyVaultUrl, config.keyVaultKeyName);
  }
  if (config.testMode) return new StaticKeyProvider();
  return LocalKeyProvider.open(join(config.home, 'keys'));
}
