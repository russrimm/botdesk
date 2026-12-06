/**
 * The hosting strategies against the REAL computer-server routes (embedded `FakeComputer` browser, no Chromium):
 *  - ACA Sandbox: a fake SDK API plus an ingress that consumes the Entra token (like the real one) and forwards the rest.
 *  - ACA session: a fake pool that allocates on the first request, routes by `identifier`, and wipes the disk on stop.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Sandbox, SandboxPort } from '@azure/containerapps-sandbox';
import { createAcaSandboxComputer, createAcaSessionComputer, persistAroundSession } from '@botdesk/computer-core/provisioners';
import type { SandboxApi, StateBlobStore } from '@botdesk/computer-core/provisioners';
import { FakeComputer } from '@botdesk/computer-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from './config';
import { FakeDesktopDriver } from './desktop/fake-driver';
import { createHost } from './host';
import type { LinuxDesktopComputer } from './linux-desktop-computer';
import { createComputerServer } from './server';
import { dirEnv, makeTempDir, removeDir } from './test-support';

const APP_TOKEN = 'app-token-not-a-real-secret';
const BEARER = 'entra-or-pool-token';
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const fastSleep = async (): Promise<void> => undefined;
const credential = { getToken: async () => ({ token: BEARER, expiresOnTimestamp: Date.now() + 3_600_000 }) };

interface RunningServer {
  app: FastifyInstance;
  computer: LinuxDesktopComputer;
  url: string;
  dir: string;
  workspace: string;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startServer(token: string | undefined): Promise<RunningServer> {
  const dir = await makeTempDir('prov-');
  const config = loadConfig({ ...dirEnv(dir), COMPUTER_PORT: '0', COMPUTER_HOST: '127.0.0.1', DESKTOP_ENABLED: '1', ...(token ? { COMPUTER_TOKEN: token } : {}) });
  const computer = createHost(config, { browser: new FakeComputer({ id: 'fake-browser', startUrl: 'https://example.com/' }), desktopDriver: new FakeDesktopDriver(), desktopSettleMs: 0 });
  const app = await createComputerServer({ computer, token });
  await app.listen({ port: 0, host: '127.0.0.1' });
  cleanups.push(async () => {
    await app.close();
    await computer.dispose();
    await removeDir(dir);
  });
  return { app, computer, url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, dir, workspace: path.join(dir, 'workspace') };
}

describe('ACA Sandbox against the real server', () => {
  const HOST = 'sbx-1-8080.sandboxes.test';
  const IMAGE = 'myacr.azurecr.io/botdesk-computer:abc123';
  const IDENTITY = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-sandboxes';

  /** Only what `start()` uses when the base image is already known; anything else would be a bug in the flow. */
  function sandboxApi(): SandboxApi & { requests: unknown[] } {
    const requests: unknown[] = [];
    let sandbox: Sandbox | undefined;
    const unexpected = (name: string) => async (): Promise<never> => {
      throw new Error(`unexpected SandboxApi.${name}`);
    };
    return {
      requests,
      listSandboxes: async () => (sandbox ? [sandbox] : []),
      getSandbox: async () => sandbox!,
      createSandbox: async (request) => {
        requests.push(request);
        sandbox = { id: 'sbx-1', labels: request.labels, sourcesRef: {}, resources: {}, state: 'Running', ports: [{ ...request.ports![0]!, url: `https://${HOST}` } as unknown as SandboxPort], identitySettings: request.identitySettings } as unknown as Sandbox;
        return sandbox;
      },
      stopSandbox: async () => {
        if (sandbox) sandbox.state = 'Stopped';
      },
      resumeSandbox: async () => {
        sandbox!.state = 'Running';
        return sandbox!;
      },
      deleteSandbox: unexpected('deleteSandbox'),
      execInSandbox: unexpected('execInSandbox'),
      setEgressPolicy: async () => undefined,
      setLifecyclePolicy: unexpected('setLifecyclePolicy'),
      addPort: unexpected('addPort'),
      listDiskImages: unexpected('listDiskImages'),
      createDiskImage: unexpected('createDiskImage'),
      getDiskImage: unexpected('getDiskImage'),
      createSnapshot: unexpected('createSnapshot'),
      volumeExists: unexpected('volumeExists'),
      createBlobByoVolume: unexpected('createBlobByoVolume'),
    };
  }

  /** Like the real ingress: requires an Entra bearer token, consumes it (the server never sees `Authorization`) and forwards the rest. */
  function ingress(serverUrl: string, seen: { authorization: string | null; forwardedAuthorization: string | null; computerToken: string | null }[]): typeof fetch {
    return async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== HOST) throw new TypeError(`unknown host ${url.hostname}`);
      const headers = new Headers(init?.headers);
      const authorization = headers.get('authorization');
      if (!authorization?.startsWith('Bearer ')) return new Response('{}', { status: 401 });
      headers.delete('authorization');
      seen.push({ authorization, forwardedAuthorization: headers.get('authorization'), computerToken: headers.get('x-computer-token') });
      return fetch(`${serverUrl}${url.pathname}${url.search}`, { ...init, headers });
    };
  }

  const options = (server: RunningServer, extra: Record<string, unknown> = {}, seen: Parameters<typeof ingress>[1] = []): Parameters<typeof createAcaSandboxComputer>[0] => ({
    id: 'cmp_sandbox',
    userId: 'user_1',
    computerId: 'cmp_sandbox',
    image: IMAGE,
    tenantId: 'tenant',
    hubObjectId: 'hub-oid',
    identityId: IDENTITY,
    diskImageId: 'img-1',
    api: sandboxApi(),
    credential,
    fetch: ingress(server.url, seen),
    sleep: fastSleep,
    env: {},
    ...extra,
  });

  it('runs the whole protocol through the ingress; the app token reaches the server in X-Computer-Token', async () => {
    const server = await startServer(APP_TOKEN);
    const seen: Parameters<typeof ingress>[1] = [];
    const computer = createAcaSandboxComputer(options(server, { computerToken: APP_TOKEN }, seen));
    await computer.start();
    expect(computer.backend).toBe('aca-sandbox');
    expect(computer.capabilities).toMatchObject({ state: 'suspendable', desktopApps: true });
    expect(computer.resource).toMatchObject({ sandboxId: 'sbx-1', url: `https://${HOST}` });

    const screen = await computer.openScreen({ label: 'Research' });
    expect(screen).toMatchObject({ kind: 'browser', label: 'Research' });
    expect((await computer.screenshot(screen.id, { format: 'png' })).mime).toBe('image/png');
    expect(await computer.act(screen.id, [{ type: 'click', x: 5, y: 5 }])).toMatchObject({ ok: true });
    expect((await computer.exec('echo through-the-ingress')).stdout).toContain('through-the-ingress');
    await computer.writeFile('hello.txt', encode('hi from the hub'));
    expect(decode(await computer.readFile('hello.txt'))).toBe('hi from the hub');

    const desktop = await computer.openScreen({ kind: 'desktop', botId: 'bot_a' });
    expect(desktop.kind).toBe('desktop');
    await computer.closeScreen(desktop.id);

    expect(seen.length).toBeGreaterThan(8);
    expect(seen.every((entry) => entry.authorization?.startsWith('Bearer ') && entry.forwardedAuthorization === null && entry.computerToken === APP_TOKEN)).toBe(true);
    await computer.stop();
  });

  it('is refused by the server when the app token is missing (defense in depth next to the Entra ingress)', async () => {
    const server = await startServer(APP_TOKEN);
    const computer = createAcaSandboxComputer(options(server));
    await expect(computer.start()).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('works without an app token when the server relies on the platform (open server behind the Entra ingress)', async () => {
    const server = await startServer(undefined);
    const computer = createAcaSandboxComputer(options(server));
    await computer.start();
    expect((await computer.exec('echo open-behind-entra')).stdout).toContain('open-behind-entra');
    await computer.stop();
  });

  it('suspends on stop and resumes the same sandbox', async () => {
    const server = await startServer(APP_TOKEN);
    const api = sandboxApi();
    const computer = createAcaSandboxComputer(options(server, { computerToken: APP_TOKEN, api }));
    await computer.start();
    await computer.writeFile('kept.txt', encode('suspend keeps state'));
    await computer.stop({ suspend: true });
    expect(await computer.status()).toMatchObject({ state: 'suspended' });
    await computer.resume();
    expect(api.requests).toHaveLength(1); // no second sandbox
    expect(decode(await computer.readFile('kept.txt'))).toBe('suspend keeps state');
    await computer.stop();
  });
});

describe('ACA session against the real server', () => {
  const IDENTIFIER = 'bd-0123456789abcdef0123456789abcdef';

  class MemoryStore implements StateBlobStore {
    readonly blobs = new Map<string, Uint8Array>();
    async get(key: string): Promise<Uint8Array | undefined> {
      return this.blobs.get(key);
    }
    async put(key: string, data: Uint8Array): Promise<void> {
      this.blobs.set(key, data);
    }
  }

  /** Allocates a session on the first request, answers 503 while "starting", forwards to the real server, wipes the disk on stop. */
  async function startPool(server: RunningServer, onStop: () => Promise<void>): Promise<{ url: string; seen: { path: string; identifier: string | null; management: boolean }[]; stops: number }> {
    const state = { allocated: false, warm: 0, stops: 0 };
    const seen: { path: string; identifier: string | null; management: boolean }[] = [];
    const pool = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        void (async () => {
          const url = new URL(req.url ?? '/', 'http://pool.test');
          const identifier = url.searchParams.get('identifier');
          const management = url.pathname.startsWith('/.management/');
          seen.push({ path: url.pathname, identifier, management });
          const json = (status: number, body: unknown): void => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          if (req.headers.authorization !== `Bearer ${BEARER}`) return json(401, {});
          if (identifier !== IDENTIFIER) return json(400, { error: { code: 'BadIdentifier' } });
          if (management) {
            if (url.pathname === '/.management/stopSession') {
              if (!state.allocated) return json(400, { error: { code: 'SessionWithIdentifierNotFound' } });
              state.allocated = false;
              state.warm = 0;
              state.stops += 1;
              await onStop();
              return json(200, {});
            }
            return state.allocated ? json(200, { identifier }) : json(400, { error: { code: 'SessionWithIdentifierNotFound' } });
          }
          state.allocated = true;
          state.warm += 1;
          if (state.warm <= 1) return json(503, { error: { code: 'SessionNotReady' } });
          const headers = new Headers();
          for (const name of ['content-type', 'x-computer-token']) if (req.headers[name]) headers.set(name, String(req.headers[name]));
          const upstream = await fetch(`${server.url}${url.pathname}${url.search}`, { method: req.method, headers, ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}) });
          const outgoing: Record<string, string> = {};
          upstream.headers.forEach((value, key) => {
            if (!['connection', 'transfer-encoding', 'keep-alive'].includes(key)) outgoing[key] = value;
          });
          res.writeHead(upstream.status, outgoing);
          if (upstream.body) Readable.fromWeb(upstream.body as never).pipe(res);
          else res.end();
        })();
      });
    });
    await new Promise<void>((resolve) => pool.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      pool.closeAllConnections();
      await new Promise<void>((resolve) => pool.close(() => resolve()));
    });
    const result = { url: `http://127.0.0.1:${(pool.address() as AddressInfo).port}`, seen, get stops() { return state.stops; } };
    return result;
  }

  it('routes every protocol call by identifier and keeps files and sign-ins across sessions through persistAroundSession', async () => {
    const server = await startServer(undefined);
    const wipe = async (): Promise<void> => {
      await rm(server.workspace, { recursive: true, force: true });
      await mkdir(server.workspace, { recursive: true });
    };
    const pool = await startPool(server, wipe);
    const computer = createAcaSessionComputer({ id: 'cmp_session', identifier: IDENTIFIER, poolEndpoint: pool.url, credential, sleep: fastSleep, env: {} });
    const store = new MemoryStore();
    const persistence = persistAroundSession(store);

    expect(await persistence.start(computer, 'user_1/cmp_session')).toEqual({ restored: false, bytes: 0 });
    expect(computer.backend).toBe('aca-session');
    expect(computer.capabilities.state).toBe('ephemeral');

    const screen = await computer.openScreen({ label: 'In a session' });
    expect((await computer.screenshot(screen.id, { format: 'jpeg', quality: 50 })).mime).toBe('image/jpeg');
    expect(await computer.act(screen.id, [{ type: 'click', x: 1, y: 1 }])).toMatchObject({ ok: true });
    await computer.writeFile('notes/todo.txt', encode('remember me'));
    expect((await computer.listFiles('notes')).map((entry) => entry.name)).toEqual(['todo.txt']);

    // release: the state goes to Blob first, then the session (and its disk) is destroyed
    expect(await persistence.stop(computer, 'user_1/cmp_session')).toMatchObject({ saved: true });
    expect(pool.stops).toBe(1);
    expect(await readdir(server.workspace)).toEqual([]);
    expect(store.blobs.get('user_1/cmp_session')?.byteLength).toBeGreaterThan(100);

    // next start: a new session, then the saved state is restored into it
    const restored = await persistence.start(computer, 'user_1/cmp_session');
    expect(restored.restored).toBe(true);
    expect(decode(await computer.readFile('notes/todo.txt'))).toBe('remember me');
    await persistence.stop(computer, 'user_1/cmp_session');

    expect(pool.seen.length).toBeGreaterThan(10);
    expect(pool.seen.every((entry) => entry.identifier === IDENTIFIER)).toBe(true);
    expect(pool.seen.some((entry) => entry.management && entry.path === '/.management/stopSession')).toBe(true);
  });
});
