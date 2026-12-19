/**
 * Shared setup for hub-core tests: a bootstrapped hub on in-memory stores with the `mock` computer backend (a
 * `FakeComputer`), the scripted model, and an `app.inject` based API helper. Not imported by production code.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- test helper: response shapes depend on the endpoint under test */
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { noopLogger, type RunContext } from '@botdesk/agent';
import { FakeComputer, type FakeComputerOptions } from '@botdesk/computer-core/testing';
import type { Bot, Id, ServerEvent, User } from '@botdesk/shared';
import { principalFromHeaders } from './auth';
import { loadConfig, type HubConfig } from './config';
import type { HubContext } from './context';
import { createHubApp } from './server';
import { core, type CoreServices } from './services/registry';
import { bootstrap } from './start';

export interface ApiResult<T = any> {
  status: number;
  json: T;
  headers: Record<string, unknown>;
}

/** One `api()` round trip, kept so tests can scan everything the hub ever answered. */
export interface RecordedResponse {
  method: string;
  url: string;
  status: number;
  body: string;
}

export interface TestHubOptions {
  env?: Record<string, string>;
  overrides?: Partial<HubConfig>;
  log?: FastifyBaseLogger;
  /** Keep every log line (all levels) in `TestHub.logs`. */
  captureLogs?: boolean;
  fake?: FakeComputerOptions;
}

export interface TestHub {
  hub: HubContext;
  app: FastifyInstance;
  s: CoreServices;
  /** The computer behind the `mock` backend. */
  fake: FakeComputer;
  /** Every event published for the default dev user (and for any user created with `user()`). */
  events: ServerEvent[];
  eventsOf(alias: string): ServerEvent[];
  /** Events published for every user the test touched. */
  allEvents(): ServerEvent[];
  /** Every response `api()` returned. */
  responses: RecordedResponse[];
  /** Raw log lines (JSON) when `captureLogs` is on. */
  logs: string[];
  api<T = any>(method: string, url: string, body?: unknown, as?: string): Promise<ApiResult<T>>;
  /** Starts listening on an ephemeral loopback port (WebSocket and real-HTTP tests) and returns the base URLs. */
  listen(): Promise<{ http: string; ws: string; port: number }>;
  /** The user behind a dev alias (created on first use); `undefined` = the default dev user. */
  user(alias?: string): Promise<User>;
  createBot(name: string, as?: string, extra?: Record<string, unknown>): Promise<Bot>;
  /** Sends a user message and returns the created message. The run continues in the background. */
  send(botId: Id, text: string, as?: string): Promise<ApiResult>;
  /** Waits until no run is active or queued. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

export async function createTestHub(options: TestHubOptions = {}): Promise<TestHub> {
  const config = loadConfig({ COMPUTER_BACKEND: 'mock', ...options.env }, { testMode: true, ...options.overrides });
  const logs: string[] = [];
  const log =
    options.log ??
    (options.captureLogs
      ? (pino({ level: 'trace' }, { write: (line: string) => void logs.push(line) }) as unknown as FastifyBaseLogger)
      : undefined);
  const hub = await bootstrap(config, log ? { log } : {});
  const fake = new FakeComputer({ id: 'test-computer', ...options.fake });
  const s = core(hub);
  s.computers.registry.register('mock', () => fake);
  const app = await createHubApp(hub);
  await app.ready();

  const events: ServerEvent[] = [];
  const responses: RecordedResponse[] = [];
  const byAlias = new Map<string, ServerEvent[]>();
  const users = new Map<string, User>();

  const user = async (alias?: string): Promise<User> => {
    const key = alias ?? '';
    const known = users.get(key);
    if (known) return known;
    const headers = alias ? { 'x-botdesk-dev-user': alias } : {};
    const principal = principalFromHeaders(headers, 'dev');
    if (!principal) throw new Error('no principal');
    const created = await hub.users.ensureUser(principal);
    users.set(key, created);
    const sink: ServerEvent[] = alias ? [] : events;
    byAlias.set(key, sink);
    hub.bus.subscribe(created.id, (event) => sink.push(event));
    return created;
  };
  await user();

  const api = async <T = any>(method: string, url: string, body?: unknown, as?: string): Promise<ApiResult<T>> => {
    if (as) await user(as);
    const res = await app.inject({
      method: method as 'GET',
      url,
      ...(body !== undefined ? { payload: body as object } : {}),
      ...(as ? { headers: { 'x-botdesk-dev-user': as } } : {}),
    });
    let json: unknown;
    try {
      json = res.body ? res.json() : undefined;
    } catch {
      json = undefined;
    }
    responses.push({ method, url, status: res.statusCode, body: res.body });
    return { status: res.statusCode, json: json as T, headers: res.headers };
  };

  return {
    hub,
    app,
    s,
    fake,
    events,
    eventsOf: (alias) => byAlias.get(alias) ?? [],
    allEvents: () => [...byAlias.values()].flat(),
    responses,
    logs,
    api,
    async listen() {
      if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as { port: number }).port;
      return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}`, port };
    },
    user,
    async createBot(name, as, extra = {}) {
      const res = await api<{ bot: Bot }>('POST', '/api/bots', { name, ...extra }, as);
      if (res.status !== 200) throw new Error(`createBot failed: ${res.status} ${JSON.stringify(res.json)}`);
      return res.json.bot;
    },
    send: (botId, text, as) => api('POST', `/api/bots/${botId}/messages`, { text }, as),
    idle: () => s.runs.whenIdle(undefined, 20_000),
    async close() {
      await app.close();
      await hub.close();
    },
  };
}

export interface TestRun extends RunContext {
  /** Aborts the run's signal ("Stop now"). */
  abort(): void;
}

/** A `RunContext` for calling agent ports directly in tests. */
export function makeRun(userId: Id, botId: Id, over: Partial<RunContext> = {}): TestRun {
  const controller = new AbortController();
  return {
    runId: `run_${Math.random().toString(36).slice(2, 12)}`,
    userId,
    botId,
    conversationId: `conv_${botId}`,
    trigger: 'user',
    background: false,
    signal: controller.signal,
    logger: noopLogger,
    ...over,
    abort: () => controller.abort(),
  };
}

/** Polls until `check` returns a truthy value. */
export async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 5000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** Every collection the hub and its feature modules write to (unknown ones are simply empty). */
const STORE_COLLECTIONS = [
  'users',
  'settings',
  'bots',
  'memory',
  'conversations',
  'messages',
  'groups',
  'rules',
  'approvals',
  'secure_forms',
  'takeovers',
  'notifications',
  'audit',
  'runs',
  'skills',
  'artifacts',
  'computers',
  'vault_items',
  'routines',
  'routine_runs',
  'routine_state',
  'routine_secrets',
  'mail_addresses',
  'mail_messages',
  'mail_drafts',
  'connectors',
  'connector_secrets',
  'push_subscriptions',
  'voice_sessions',
  'recordings',
  'suggestions',
  'hub_secrets',
] as const;

/**
 * Everything observable from outside the process as JSON text, per source: every REST response `api()` returned, every
 * event, every stored document (sealed vault blobs included), every log line (needs `captureLogs`) and every request the
 * scripted model received (screenshots left out). For leak scans with `expectNoSecrets`.
 */
export async function collectEverything(th: TestHub, extra: Record<string, unknown> = {}): Promise<Record<string, string>> {
  const store: Record<string, unknown[]> = {};
  for (const name of STORE_COLLECTIONS) {
    const docs = await th.hub.store.list<object>(name, {});
    if (docs.length > 0) store[name] = docs;
  }
  const withoutImages = (key: string, value: unknown): unknown => (key === 'image_url' && typeof value === 'string' ? '[image]' : value);
  const sources: Record<string, string> = {
    'REST responses': JSON.stringify(th.responses),
    'server events': JSON.stringify(th.allEvents()),
    'stored documents': JSON.stringify(store),
    logs: th.logs.join('\n'),
    'model requests': JSON.stringify(th.s.models.scripted.calls, withoutImages),
  };
  for (const [name, value] of Object.entries(extra)) sources[name] = typeof value === 'string' ? value : JSON.stringify(value);
  return sources;
}

/** Throws, naming the source, when any secret appears in any of the sources. */
export function expectNoSecrets(sources: Record<string, string>, secrets: Record<string, string>): void {
  const leaks: string[] = [];
  for (const [label, value] of Object.entries(secrets)) {
    if (value.length < 6) throw new Error(`The secret "${label}" is too short to scan for`);
    for (const [where, text] of Object.entries(sources)) {
      if (text.includes(value)) leaks.push(`${label} found in ${where}`);
    }
  }
  if (leaks.length > 0) throw new Error(`Secrets leaked: ${leaks.join('; ')}`);
}
