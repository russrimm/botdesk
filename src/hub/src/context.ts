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
  close(): Promise<void>;
}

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
