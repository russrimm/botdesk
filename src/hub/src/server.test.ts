import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from './config';
import { createContext, type HubContext } from './context';
import { principalFromHeaders } from './auth';
import { createHubApp, type HubAppOptions } from './server';
import { coreRoutes } from './routes/core';
import type { RouteTable } from './routes/define';
import type { ServerEvent } from '@botdesk/shared';

async function setup(overrides: Parameters<typeof loadConfig>[1] = {}, extra: RouteTable[] = [], appOptions: HubAppOptions = {}) {
  const config = loadConfig({}, { testMode: true, ...overrides });
  const hub = await createContext(config);
  const app = await createHubApp(hub, { tables: [coreRoutes(), ...extra], plugins: [], ...appOptions });
  await app.ready();
  return { hub, app };
}

describe('hub server', () => {
  let hub: HubContext;
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ hub, app } = await setup());
  });
  afterEach(async () => {
    await app.close();
    await hub.close();
  });

  it('serves a public health endpoint', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', devMode: true, model: { mode: 'scripted' } });
  });

  it('runs the drain hooks when the server starts to close, last registered first, and a failing one does not stop the rest', async () => {
    const order: string[] = [];
    hub.onDrain.push(() => void order.push('registered first'));
    hub.onDrain.push(() => {
      order.push('registered last');
      throw new Error('drain failed');
    });
    await app.close();
    expect(order).toEqual(['registered last', 'registered first']);
  });

  it('stops waiting for a drain hook that never finishes, so the server still closes', async () => {
    // Fastify fails the whole close (and skips closing the sockets) when a preClose hook outlasts its own limit.
    const stuck = await setup({}, [], { drainTimeoutMs: 100 });
    stuck.hub.onDrain.push(() => new Promise<void>(() => undefined));
    await expect(stuck.app.close()).resolves.toBeUndefined();
    await stuck.hub.close();
  });

  it('creates the dev user and settings on first request', async () => {
    const me = await app.inject({ method: 'GET', url: '/api/me' });
    expect(me.statusCode).toBe(200);
    const body = me.json();
    expect(body.user).toMatchObject({ externalId: 'dev-user' });
    expect(body.settings).toMatchObject({ autoReview: true, localExecution: 'ask' });
    const again = await app.inject({ method: 'GET', url: '/api/me' });
    expect(again.json().user.id).toBe(body.user.id);
  });

  it('validates and persists settings; separate dev users are isolated', async () => {
    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { timezone: 'America/Chicago', autoReview: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().settings).toMatchObject({ timezone: 'America/Chicago', autoReview: false });

    const other = await app.inject({ method: 'GET', url: '/api/me', headers: { 'x-botdesk-dev-user': 'alice' } });
    expect(other.json().settings.autoReview).toBe(true);

    const bad = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { timezone: 'Mars/Olympus' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('bad_request');
  });

  it('returns the uniform error shape for unknown routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
  });
});

describe('entra auth mode', () => {
  it('rejects unauthenticated API calls and accepts platform principal headers', async () => {
    const { hub, app } = await setup({ authMode: 'entra' });
    try {
      const anon = await app.inject({ method: 'GET', url: '/api/me' });
      expect(anon.statusCode).toBe(401);
      const principal = Buffer.from(
        JSON.stringify({
          claims: [
            { typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: 'oid-123' },
            { typ: 'name', val: 'Russ Rimmerman' },
            { typ: 'preferred_username', val: 'russ@contoso.com' },
          ],
        }),
      ).toString('base64');
      const ok = await app.inject({ method: 'GET', url: '/api/me', headers: { 'x-ms-client-principal': principal } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().user).toMatchObject({ externalId: 'oid-123', name: 'Russ Rimmerman', email: 'russ@contoso.com' });
      // Health stays public and ignores identity headers.
      expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    } finally {
      await app.close();
      await hub.close();
    }
  });

  it('principalFromHeaders handles missing/garbled headers', () => {
    expect(principalFromHeaders({}, 'entra')).toBeNull();
    expect(principalFromHeaders({ 'x-ms-client-principal': '%%%' }, 'entra')).toBeNull();
    expect(principalFromHeaders({ 'x-ms-client-principal-id': 'abc', 'x-ms-client-principal-name': 'a@b.c' }, 'entra')).toEqual({
      externalId: 'abc',
      name: 'a@b.c',
      email: 'a@b.c',
    });
  });
});

describe('typed route registration', () => {
  it('enforces body schemas and passes params/query', async () => {
    const table: RouteTable = {
      'POST /api/rules': {
        body: z.object({ text: z.string().min(1), effect: z.enum(['ask', 'allow']) }) as never,
        handler: ({ body, user }) => ({
          rule: {
            id: 'rule_1',
            userId: user.id,
            text: (body as { text: string }).text,
            effect: (body as { effect: 'ask' | 'allow' }).effect,
            source: 'user',
            createdAt: new Date(0).toISOString(),
          },
        }),
      },
    };
    const { hub, app } = await setup({}, [table]);
    try {
      const ok = await app.inject({ method: 'POST', url: '/api/rules', payload: { text: 'send an email', effect: 'ask' } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().rule.text).toBe('send an email');
      const bad = await app.inject({ method: 'POST', url: '/api/rules', payload: { text: '', effect: 'nope' } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.details.length).toBeGreaterThan(0);
    } finally {
      await app.close();
      await hub.close();
    }
  });
});

describe('event bus', () => {
  it('delivers per-user events and isolates failures', async () => {
    const { hub, app } = await setup();
    try {
      const got: ServerEvent[] = [];
      const off = hub.bus.subscribe('u1', (e) => got.push(e));
      hub.bus.subscribe('u1', () => {
        throw new Error('boom');
      });
      hub.bus.publish('u1', { type: 'vault.changed' });
      hub.bus.publish('u2', { type: 'rules.changed' });
      expect(got).toEqual([{ type: 'vault.changed' }]);
      off();
      hub.bus.publish('u1', { type: 'vault.changed' });
      expect(got).toHaveLength(1);
    } finally {
      await app.close();
      await hub.close();
    }
  });
});
