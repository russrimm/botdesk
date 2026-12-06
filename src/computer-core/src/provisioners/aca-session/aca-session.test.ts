import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Computer } from '@botdesk/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAcaSessionComputer } from './create-aca-session-computer';
import { AcaSessionProvisioner } from './aca-session-provisioner';
import type { AcaSessionProvisionerOptions } from './aca-session-provisioner';
import { persistAroundSession } from './persist';
import type { StateBlobStore } from './persist';
import { SESSION_API_VERSION, SESSION_SCOPE, deriveSessionIdentifier, isValidSessionIdentifier, managementUrl } from './session-api';

const SALT = 'a-secret-salt-of-at-least-16-chars';
const POOL_TOKEN = 'pool-token-not-real';

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Seen {
  method: string;
  path: string;
  identifier: string | null;
  apiVersion: string | null;
  authorization: string | undefined;
  query: URLSearchParams;
}

/** A session pool management endpoint: allocates a session on the first request that carries an identifier. */
class FakePool {
  readonly requests: Seen[] = [];
  readonly sessions = new Set<string>();
  /** Requests answered 503 per new session before the container answers (allocation + start). */
  warmups = 2;
  /** Answer every container request with this status (401, 403, 500...). */
  forceStatus: number | undefined;
  managementStatus: number | undefined;
  url = '';
  private readonly warm = new Map<string, number>();
  private readonly server: http.Server;

  constructor() {
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://pool.test');
      const seen: Seen = {
        method: req.method ?? 'GET',
        path: url.pathname,
        identifier: url.searchParams.get('identifier'),
        apiVersion: url.searchParams.get('api-version'),
        authorization: req.headers.authorization,
        query: url.searchParams,
      };
      this.requests.push(seen);
      req.resume();
      req.on('end', () => this.respond(seen, res));
    });
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private respond(seen: Seen, res: http.ServerResponse): void {
    if (seen.authorization !== `Bearer ${POOL_TOKEN}`) return this.json(res, 401, { error: { code: 'Unauthorized' } });
    if (!seen.identifier) return this.json(res, 400, { error: { code: 'MissingIdentifier' } });
    if (seen.path.startsWith('/.management/')) {
      if (this.managementStatus) return this.json(res, this.managementStatus, { error: { code: 'Boom' } });
      if (seen.apiVersion !== SESSION_API_VERSION) return this.json(res, 400, { error: { code: 'InvalidApiVersion' } });
      const exists = this.sessions.has(seen.identifier);
      if (seen.path === '/.management/getSession') {
        return exists ? this.json(res, 200, { identifier: seen.identifier, createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-01T00:10:00Z' }) : this.json(res, 400, { error: { code: 'SessionWithIdentifierNotFound', message: 'no session' } });
      }
      if (seen.path === '/.management/stopSession') {
        if (!exists) return this.json(res, 400, { error: { code: 'SessionWithIdentifierNotFound' } });
        this.sessions.delete(seen.identifier);
        this.warm.delete(seen.identifier);
        return this.json(res, 200, {});
      }
      return this.json(res, 404, {});
    }
    if (this.forceStatus) return this.json(res, this.forceStatus, { error: { code: 'Forced' } });
    this.sessions.add(seen.identifier);
    const warmed = (this.warm.get(seen.identifier) ?? 0) + 1;
    this.warm.set(seen.identifier, warmed);
    if (warmed <= this.warmups) return this.json(res, 503, { error: { code: 'SessionNotReady' } });
    if (seen.path === '/health') return this.json(res, 200, { status: 'ok', protocol: 1 });
    return this.json(res, 200, { path: seen.path, identifier: seen.identifier });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  containerRequests(): Seen[] {
    return this.requests.filter((r) => !r.path.startsWith('/.management/'));
  }
  managementRequests(): Seen[] {
    return this.requests.filter((r) => r.path.startsWith('/.management/'));
  }
}

const credential = {
  scopes: [] as (string | string[])[],
  async getToken(scopes: string | string[]): Promise<{ token: string; expiresOnTimestamp: number }> {
    this.scopes.push(scopes);
    return { token: POOL_TOKEN, expiresOnTimestamp: Date.now() + 3_600_000 };
  },
};

describe('session identifiers', () => {
  it('derives a stable, unguessable, valid identifier from user, computer and salt', () => {
    const id = deriveSessionIdentifier(SALT, 'user_1', 'cmp_1');
    expect(id).toMatch(/^bd-[0-9a-f]{64}$/);
    expect(isValidSessionIdentifier(id)).toBe(true);
    expect(deriveSessionIdentifier(SALT, 'user_1', 'cmp_1')).toBe(id);
    expect(deriveSessionIdentifier(SALT, 'user_1', 'cmp_2')).not.toBe(id);
    expect(deriveSessionIdentifier(SALT, 'user_2', 'cmp_1')).not.toBe(id);
    expect(deriveSessionIdentifier(`${SALT}x`, 'user_1', 'cmp_1')).not.toBe(id);
    // the separator keeps ("ab","c") and ("a","bc") apart
    expect(deriveSessionIdentifier(SALT, 'ab', 'c')).not.toBe(deriveSessionIdentifier(SALT, 'a', 'bc'));
    expect(() => deriveSessionIdentifier('short', 'u', 'c')).toThrow(/at least 16 characters/);
  });

  it('validates the documented identifier alphabet and length', () => {
    for (const ok of ['abcd', 'A1|-&^%$#(){}[];<>', 'x'.repeat(128)]) expect(isValidSessionIdentifier(ok), ok).toBe(true);
    for (const bad of ['abc', 'x'.repeat(129), 'has space', 'a/b/c/d', 'a?b=c&d', 'ünï-code', '']) expect(isValidSessionIdentifier(bad), bad).toBe(false);
  });

  it('builds management URLs with the identifier and api-version', () => {
    expect(managementUrl('https://pool.example.test/', 'getSession', 'bd-abc', SESSION_API_VERSION)).toBe('https://pool.example.test/.management/getSession?identifier=bd-abc&api-version=2025-02-02-preview');
    expect(SESSION_SCOPE).toBe('https://dynamicsessions.io/.default');
  });
});

describe('AcaSessionProvisioner', () => {
  let pool: FakePool;
  let sleeps: number[];

  beforeEach(async () => {
    pool = new FakePool();
    await pool.listen();
    sleeps = [];
    credential.scopes.length = 0;
  });
  afterEach(async () => {
    await pool.close();
  });

  const make = (extra: Partial<AcaSessionProvisionerOptions> = {}): AcaSessionProvisioner =>
    new AcaSessionProvisioner({ poolEndpoint: pool.url, userId: 'user_1', computerId: 'cmp_1', identifierSalt: SALT, credential, sleep: async (ms) => void sleeps.push(ms), ...extra });

  it('requires https (loopback aside) and a valid identifier', () => {
    expect(() => new AcaSessionProvisioner({ poolEndpoint: 'http://pool.example.test', identifier: 'abcd-1234' })).toThrow(/must be https/);
    expect(() => new AcaSessionProvisioner({ poolEndpoint: 'https://pool.example.test' })).toThrow(/identifier/);
    expect(() => new AcaSessionProvisioner({ poolEndpoint: 'https://pool.example.test', identifier: 'bad id!' })).toThrow(/4-128 characters/);
    expect(() => new AcaSessionProvisioner({ poolEndpoint: 'https://pool.example.test', userId: 'u', computerId: 'c', identifierSalt: 'short' })).toThrow(/at least 16/);
    expect(new AcaSessionProvisioner({ poolEndpoint: 'https://pool.example.test', identifier: 'abcd-1234' }).identifier).toBe('abcd-1234');
  });

  it('allocates a session on the first request, waits for the container and routes every call by identifier', async () => {
    const provisioner = make();
    const { transport, resource } = await provisioner.start();

    const expectedId = deriveSessionIdentifier(SALT, 'user_1', 'cmp_1');
    expect(provisioner.identifier).toBe(expectedId);
    expect(pool.containerRequests().map((r) => r.path)).toEqual(['/health', '/health', '/health']); // two warm-up 503s, then 200
    expect(pool.containerRequests().every((r) => r.identifier === expectedId && r.authorization === `Bearer ${POOL_TOKEN}`)).toBe(true);
    expect(sleeps).toEqual([2000, 2000]);
    expect(credential.scopes).toEqual([SESSION_SCOPE]);

    // later calls carry the identifier next to their own query parameters
    const response = await transport.fetch('/v1/screens/scr_1/screenshot?format=png');
    expect(await response.json()).toEqual({ path: '/v1/screens/scr_1/screenshot', identifier: expectedId });
    const last = pool.requests.at(-1)!;
    expect(last.query.get('format')).toBe('png');
    expect(last.query.get('identifier')).toBe(expectedId);

    // handles for the Hub never contain the identifier (it grants access)
    expect(resource).toEqual({ pool: new URL(pool.url).host, sessionRef: provisioner.sessionRef });
    expect(provisioner.sessionRef).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(resource)).not.toContain(expectedId);
  });

  it('turns a refusal into an actionable error and a timeout into computer_unavailable', async () => {
    pool.forceStatus = 403;
    await expect(make().start()).rejects.toMatchObject({ code: 'unauthorized', message: expect.stringContaining('Session Executor') });
    pool.forceStatus = 401;
    await expect(make().start()).rejects.toMatchObject({ code: 'unauthorized' });

    pool.forceStatus = 500;
    await expect(make({ readyTimeoutMs: 40, sleep: () => new Promise((resolve) => setTimeout(resolve, 15)) }).start()).rejects.toMatchObject({ code: 'computer_unavailable', message: expect.stringContaining('did not become healthy') });
  });

  it('starts once for concurrent callers', async () => {
    const provisioner = make();
    await Promise.all([provisioner.start(), provisioner.start()]);
    expect(pool.containerRequests().filter((r) => r.path === '/health')).toHaveLength(3);
  });

  it('reports the session through getSession and status, and maps "not found" to undefined', async () => {
    const provisioner = make();
    expect(await provisioner.getSession()).toBeUndefined();
    expect(await provisioner.status()).toMatchObject({ state: 'stopped', detail: 'No session is allocated.' });
    await provisioner.start();
    expect(await provisioner.getSession()).toMatchObject({ identifier: provisioner.identifier, expiresAt: '2026-01-01T00:10:00Z' });
    expect(await provisioner.status()).toMatchObject({ state: 'running', detail: expect.stringContaining('expires at') });
    const management = pool.managementRequests();
    expect(management.every((r) => r.method === 'POST' && r.apiVersion === SESSION_API_VERSION && r.identifier === provisioner.identifier)).toBe(true);

    pool.managementStatus = 500;
    await expect(provisioner.getSession()).rejects.toMatchObject({ code: 'computer_unavailable' });
    expect(await provisioner.status()).toMatchObject({ state: 'error' });
    pool.managementStatus = 403;
    await expect(provisioner.getSession()).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('stops the session (also when it is already gone) and reports real failures', async () => {
    const provisioner = make();
    await provisioner.start();
    await provisioner.stop();
    expect(pool.sessions.size).toBe(0);
    await provisioner.stop(); // already gone: SessionWithIdentifierNotFound is not an error
    expect(pool.managementRequests().filter((r) => r.path === '/.management/stopSession')).toHaveLength(2);
    pool.managementStatus = 500;
    await expect(provisioner.stop()).rejects.toMatchObject({ code: 'computer_unavailable' });
  });

  it('keeps the session alive with periodic requests only while it is started', async () => {
    const provisioner = make({ keepAliveMs: 30 });
    await provisioner.start();
    const before = pool.containerRequests().length;
    await waitFor(() => pool.containerRequests().length >= before + 3, 3000, 'keep-alive requests');
    await provisioner.stop();
    await new Promise((resolve) => setTimeout(resolve, 80)); // let one in-flight keep-alive land
    const settled = pool.containerRequests().length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pool.containerRequests().length).toBe(settled);
  });

  it('resets only with confirmation: a fresh session replaces the old one', async () => {
    const provisioner = make();
    await provisioner.start();
    await expect(provisioner.reset({ confirm: false })).rejects.toMatchObject({ code: 'bad_request' });
    expect(pool.sessions.size).toBe(1);
    const warmedBefore = pool.containerRequests().length;
    await provisioner.reset({ confirm: true });
    expect(pool.managementRequests().some((r) => r.path === '/.management/stopSession')).toBe(true);
    expect(pool.containerRequests().length).toBeGreaterThan(warmedBefore);
    expect(pool.sessions.size).toBe(1);
  });
});

describe('createAcaSessionComputer', () => {
  it('is an ephemeral aca-session computer configured from the environment', () => {
    const computer = createAcaSessionComputer({ id: 'cmp_1', userId: 'u', computerId: 'cmp_1', identifierSalt: SALT, env: { SESSION_POOL_ENDPOINT: 'https://pool.example.test' } });
    expect(computer).toMatchObject({ id: 'cmp_1', backend: 'aca-session' });
    expect(computer.capabilities.state).toBe('ephemeral');
    expect(() => createAcaSessionComputer({ id: 'c', identifier: 'abcd-1234', env: {} })).toThrow(/pool endpoint is required/);
    expect(createAcaSessionComputer({ id: 'c', identifier: 'abcd-1234', poolEndpoint: 'https://p.example.test', env: {} }).backend).toBe('aca-session');
  });
});

describe('persistAroundSession', () => {
  class MemoryStore implements StateBlobStore {
    readonly blobs = new Map<string, Uint8Array>();
    puts: string[] = [];
    failPut = false;
    async get(key: string): Promise<Uint8Array | undefined> {
      return this.blobs.get(key);
    }
    async put(key: string, data: Uint8Array): Promise<void> {
      if (this.failPut) throw new Error('blob unavailable');
      this.puts.push(key);
      this.blobs.set(key, data);
    }
  }

  function fakeComputer(): { computer: Computer; calls: string[]; imported: Uint8Array[]; state: { value: Uint8Array; failImport: boolean } } {
    const calls: string[] = [];
    const imported: Uint8Array[] = [];
    const state = { value: new Uint8Array([1, 2, 3]), failImport: false };
    const computer = {
      start: async () => void calls.push('start'),
      stop: async () => void calls.push('stop'),
      exportState: async () => {
        calls.push('export');
        return state.value;
      },
      importState: async (data: Uint8Array) => {
        calls.push('import');
        if (state.failImport) throw new Error('bad bundle');
        imported.push(data);
      },
    } as unknown as Computer;
    return { computer, calls, imported, state };
  }

  it('restores the saved state after start and saves it before stop', async () => {
    const store = new MemoryStore();
    const persistence = persistAroundSession(store);
    const { computer, calls, imported, state } = fakeComputer();

    expect(await persistence.start(computer, 'user_1/cmp_1')).toEqual({ restored: false, bytes: 0 });
    expect(calls).toEqual(['start']);

    state.value = new Uint8Array([9, 9, 9, 9]);
    expect(await persistence.stop(computer, 'user_1/cmp_1')).toEqual({ saved: true, bytes: 4 });
    expect(calls).toEqual(['start', 'export', 'stop']);
    expect(store.puts).toEqual(['user_1/cmp_1']);

    calls.length = 0;
    expect(await persistence.start(computer, 'user_1/cmp_1')).toEqual({ restored: true, bytes: 4 });
    expect(calls).toEqual(['start', 'import']); // start first, restore into the running computer
    expect(Array.from(imported[0]!)).toEqual([9, 9, 9, 9]);
  });

  it('reports a corrupt saved state without failing the start, and still stops when saving fails', async () => {
    const errors: string[] = [];
    const store = new MemoryStore();
    store.blobs.set('k', new Uint8Array([7]));
    const persistence = persistAroundSession(store, { onError: (_error, phase) => void errors.push(phase) });
    const { computer, state } = fakeComputer();
    state.failImport = true;
    const started = await persistence.start(computer, 'k');
    expect(started).toMatchObject({ restored: false, bytes: 1 });
    expect(started.error).toBeInstanceOf(Error);

    store.failPut = true;
    const { computer: second, calls } = fakeComputer();
    await expect(persistence.stop(second, 'k')).rejects.toThrow('blob unavailable');
    expect(calls).toEqual(['export', 'stop']); // the computer is released even though the save failed
    expect(errors).toEqual(['restore', 'save']);
    expect(store.blobs.get('k')).toEqual(new Uint8Array([7])); // the previous good state is kept
  });

  it('checkpoints periodically without overlapping runs, until stopped', async () => {
    const store = new MemoryStore();
    const persistence = persistAroundSession(store);
    const { computer, state } = fakeComputer();
    expect(await persistence.checkpoint(computer, 'cp')).toBe(3);
    state.value = new Uint8Array([5, 5]);
    const stop = persistence.autoCheckpoint(computer, 'cp', 20);
    await waitFor(() => store.puts.length >= 3, 3000, 'periodic checkpoints');
    stop();
    const settled = store.puts.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(store.puts.length).toBeLessThanOrEqual(settled + 1);
    expect(store.blobs.get('cp')).toEqual(new Uint8Array([5, 5]));
  });

  it('needs a computer that can export and import state', async () => {
    const persistence = persistAroundSession(new MemoryStore());
    const plain = { start: async () => undefined, stop: async () => undefined } as unknown as Computer;
    await expect(persistence.start(plain, 'k')).rejects.toThrow(/exportState\/importState/);
    await expect(persistence.stop(plain, 'k')).rejects.toThrow(/exportState\/importState/);
  });
});
