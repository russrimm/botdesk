import { createECDH, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../config';
import { createHubApp } from '../server';
import { registerService, SERVICE_KEYS } from '../services/types';
import { makeFeatureEnv, type FeatureTestEnv } from '../ports/features/testing';
import { PushServiceImpl, sanitizePayload, validateSubscription, type PushSender } from './service';
import { pushRoutes } from './routes';
import { loadOrCreateVapid } from './vapid';

function keys(): { p256dh: string; auth: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
}

const sub = (host = 'push.example.com', path = 'abc') => ({
  endpoint: `https://${host}/send/${path}`,
  keys: keys(),
});

describe('VAPID keys', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botdesk-vapid-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const config = (vapid: Partial<{ publicKey: string; privateKey: string }> = {}) => ({
    home,
    vapid: { subject: 'mailto:admin@botdesk.local', ...vapid },
  });

  it('generates keys once and persists them, then reuses the same pair', () => {
    const first = loadOrCreateVapid(config());
    expect(first.publicKey.length).toBeGreaterThan(40);
    expect(existsSync(join(home, 'vapid.json'))).toBe(true);
    const second = loadOrCreateVapid(config());
    expect(second).toEqual(first);
  });

  it('prefers keys from the environment and writes nothing', () => {
    const fromEnv = loadOrCreateVapid(
      config({ publicKey: 'P'.repeat(87), privateKey: 'K'.repeat(43) }),
    );
    expect(fromEnv.publicKey).toBe('P'.repeat(87));
    expect(existsSync(join(home, 'vapid.json'))).toBe(false);
  });

  it('replaces a corrupt file and can stay in memory', () => {
    writeFileSync(join(home, 'vapid.json'), '{not json');
    const regenerated = loadOrCreateVapid(config());
    expect(JSON.parse(readFileSync(join(home, 'vapid.json'), 'utf8')).publicKey).toBe(
      regenerated.publicKey,
    );
    rmSync(join(home, 'vapid.json'));
    loadOrCreateVapid(config(), false);
    expect(existsSync(join(home, 'vapid.json'))).toBe(false);
  });
});

describe('subscription validation', () => {
  it('accepts a public https endpoint with real-looking keys', () => {
    expect(() => validateSubscription(sub())).not.toThrow();
  });

  it.each([
    ['http endpoint', { ...sub(), endpoint: 'http://push.example.com/x' }],
    ['loopback host', sub('127.0.0.1')],
    ['localhost', sub('localhost')],
    ['private range', sub('10.0.0.5')],
    ['metadata host', sub('169.254.169.254')],
    ['embedded credentials', { ...sub(), endpoint: 'https://user:pw@push.example.com/x' }],
    ['not a URL', { ...sub(), endpoint: 'nope' }],
    [
      'short p256dh',
      { endpoint: 'https://push.example.com/x', keys: { p256dh: 'AAAA', auth: keys().auth } },
    ],
    [
      'short auth',
      { endpoint: 'https://push.example.com/x', keys: { p256dh: keys().p256dh, auth: 'AAAA' } },
    ],
  ])('rejects %s', (_name, input) => {
    expect(() => validateSubscription(input)).toThrow(/push endpoint|keys\./);
  });
});

describe('PushService', () => {
  let env: FeatureTestEnv;
  let calls: { endpoint: string; payload: string }[];
  let failWith: Record<string, number>;
  let service: PushServiceImpl;

  beforeEach(async () => {
    env = await makeFeatureEnv();
    calls = [];
    failWith = {};
    const sender: PushSender = async (subscription, payload) => {
      calls.push({ endpoint: subscription.endpoint, payload });
      const status = failWith[subscription.endpoint];
      if (status)
        throw Object.assign(new Error(`push service said ${status}`), { statusCode: status });
    };
    service = new PushServiceImpl(env.ctx, { sender, persistKeys: false });
    registerService(env.ctx, SERVICE_KEYS.push, service);
  });
  afterEach(() => env.close());

  it('delivers the documented payload to every subscription of the user only', async () => {
    const mine = sub('push.example.com', 'one');
    const theirs = sub('push.example.com', 'two');
    const other = await env.otherUser('bob');
    await service.subscribe(env.user.id, mine);
    await service.subscribe(other.user.id, theirs);
    await service.send(env.user.id, {
      title: 'Ada finished',
      body: 'The report is ready.',
      botId: env.bot.id,
      kind: 'done',
      url: '/#/bots/x',
      tag: 'run:abc',
    });
    expect(calls.map((c) => c.endpoint)).toEqual([mine.endpoint]);
    expect(JSON.parse(calls[0]?.payload ?? '{}')).toEqual({
      title: 'Ada finished',
      body: 'The report is ready.',
      botId: env.bot.id,
      kind: 'done',
      url: '/#/bots/x',
      tag: 'run:abc',
    });
  });

  it('keeps a single record per endpoint and prunes 404/410 subscriptions only', async () => {
    const a = sub('push.example.com', 'a');
    const b = sub('push.example.com', 'b');
    const c = sub('push.example.com', 'c');
    for (const s of [a, a, b, c]) await service.subscribe(env.user.id, s);
    expect(await service.subscriptionCount(env.user.id)).toBe(3);
    failWith = { [a.endpoint]: 410, [b.endpoint]: 404, [c.endpoint]: 500 };
    await service.send(env.user.id, { title: 'x', body: 'y' });
    expect(await service.subscriptionCount(env.user.id)).toBe(1);
    await service.send(env.user.id, { title: 'x', body: 'y' });
    expect(calls.filter((call) => call.endpoint === a.endpoint)).toHaveLength(1);
    expect(calls.filter((call) => call.endpoint === c.endpoint)).toHaveLength(2);
  });

  it('never puts secrets, long text or foreign URLs in a payload', async () => {
    await service.subscribe(env.user.id, sub());
    await service.send(env.user.id, {
      title: 'password: hunter2hunter2',
      body: 'Use api_key=sk-abcdefghijklmnopqrstuvwx to log in',
      url: 'https://evil.example.com/steal',
      kind: 'done; drop table',
      tag: 'has spaces',
    });
    const sent = JSON.parse(calls[0]?.payload ?? '{}') as Record<string, string>;
    expect(sent).toEqual({ title: 'BotDesk', body: 'Open BotDesk to see the details.' });
    expect(calls[0]?.payload).not.toMatch(/hunter2|sk-abc|evil|drop table/);
    expect(
      sanitizePayload({ title: 'T'.repeat(500), body: 'b'.repeat(900), url: '//evil.example.com' })
        .body.length,
    ).toBeLessThanOrEqual(240);
    expect(
      sanitizePayload({ title: 't', body: 'b', url: '//evil.example.com' }).url,
    ).toBeUndefined();
  });

  it('reports push as not configured (null key) when VAPID keys cannot be persisted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botdesk-push-'));
    writeFileSync(join(dir, 'blocker'), 'a file where the data directory should be');
    const broken = await makeFeatureEnv({ home: join(dir, 'blocker') });
    try {
      const svc = new PushServiceImpl(broken.ctx, {
        sender: async () => undefined,
        persistKeys: true,
      });
      expect(svc.vapidPublicKey()).toBeNull();
      await expect(svc.subscribe(broken.user.id, sub())).rejects.toMatchObject({ status: 503 });
      await expect(svc.send(broken.user.id, { title: 't', body: 'b' })).resolves.toBeUndefined();
      registerService(broken.ctx, SERVICE_KEYS.push, svc);
      const app = await createHubApp(broken.ctx, { tables: [pushRoutes()], plugins: [] });
      try {
        expect((await app.inject({ method: 'GET', url: '/api/push/vapid-key' })).json()).toEqual({
          publicKey: null,
        });
      } finally {
        await app.close();
      }
    } finally {
      await broken.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves only the public key and validates subscriptions over HTTP', async () => {
    const app: FastifyInstance = await createHubApp(env.ctx, {
      tables: [pushRoutes()],
      plugins: [],
    });
    try {
      const key = await app.inject({ method: 'GET', url: '/api/push/vapid-key' });
      expect(key.statusCode).toBe(200);
      const publicKey = (key.json() as { publicKey: string }).publicKey;
      expect(publicKey.length).toBeGreaterThan(40);
      expect(publicKey).toBe(service.vapidPublicKey());
      expect(key.body).not.toMatch(/private/i);

      const ok = await app.inject({ method: 'POST', url: '/api/push/subscribe', payload: sub() });
      expect(ok.json()).toEqual({ ok: true });
      const http = await app.inject({
        method: 'POST',
        url: '/api/push/subscribe',
        payload: { ...sub(), endpoint: 'http://push.example.com/x' },
      });
      expect(http.statusCode).toBe(400);
      const bare = await app.inject({ method: 'POST', url: '/api/push/subscribe', payload: {} });
      expect(bare.statusCode).toBe(400);
      expect(await service.subscriptionCount(env.user.id)).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('uses VAPID keys from the config when both are provided', async () => {
    const configured = await makeFeatureEnv({
      vapid: {
        publicKey: 'B'.repeat(87),
        privateKey: 'k'.repeat(43),
        subject: 'mailto:ops@example.com',
      },
    });
    try {
      const svc = new PushServiceImpl(configured.ctx, { sender: async () => undefined });
      expect(svc.vapidPublicKey()).toBe('B'.repeat(87));
      expect(loadConfig({}, { testMode: true }).vapid.publicKey).toBeUndefined();
    } finally {
      await configured.close();
    }
  });
});
