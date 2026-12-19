import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createTestHub, type TestHub } from '../test-harness';
import { allowedLiveOrigin } from './liveChat';

describe('native voice authorization', () => {
  let th: TestHub | undefined;
  afterEach(async () => th?.close());
  it('rejects foreign and missing origins even in development', () => {
    expect(allowedLiveOrigin(undefined, 'localhost:8787')).toBe(false);
    expect(allowedLiveOrigin('http://evil.test', 'localhost:8787')).toBe(false);
    expect(allowedLiveOrigin('http://localhost:8787', 'localhost:8787')).toBe(true);
    expect(allowedLiveOrigin('null', 'localhost:8787')).toBe(false);
    expect(allowedLiveOrigin('https://localhost:8787@evil.test', 'localhost:8787')).toBe(false);
  });
  it('lists only owned bot history and explicitly reports disabled native capabilities', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    expect((await th.api('GET', '/api/chat/live/capabilities')).json).toMatchObject({ enabled: false, preview: true });
    expect((await th.api('GET', `/api/bots/${bot.id}/voice-sessions`)).json).toEqual([]);
    expect((await th.api('GET', `/api/bots/${bot.id}/voice-sessions`, undefined, 'other')).status).toBe(404);
  });
  it('offers the fixed persona list without any instructions text', async () => {
    th = await createTestHub();
    const { personas } = (await th.api('GET', '/api/chat/live/capabilities')).json as { personas: { id: string; name: string; tagline: string }[] };
    expect(personas.map((p) => p.id)).toEqual(expect.arrayContaining(['comedian', 'brainstorm']));
    expect(personas.every((p) => Object.keys(p).sort().join() === 'id,name,tagline')).toBe(true);
  });
  it('rejects foreign origin and forged bot WebSocket requests before session creation', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    const base = await th.listen();
    const refusal = (botId: string, origin: string, user?: string): Promise<number> => new Promise((resolve, reject) => {
      const socket = new WebSocket(`${base.ws}/ws/bots/${botId}/voice`, { headers: { origin, ...(user ? { 'x-botdesk-dev-user': user } : {}) } });
      socket.on('unexpected-response', (_req, res) => { res.resume(); socket.terminate(); resolve(res.statusCode ?? 0); });
      socket.on('error', () => {});
      socket.on('open', () => { socket.terminate(); reject(new Error('Forbidden voice control opened.')); });
    });
    expect(await refusal(bot.id, 'http://evil.test')).toBe(403);
    expect(await refusal(bot.id, base.http, 'other')).toBe(404);
  });
  it('closes malformed commands without touching the upstream service', async () => {
    th = await createTestHub();
    const bot = await th.createBot('Ada');
    const base = await th.listen();
    const service = th.hub.services.get('liveChat') as { start: (...args: unknown[]) => unknown };
    const start = vi.spyOn(service, 'start');
    const socket = new WebSocket(`${base.ws}/ws/bots/${bot.id}/voice`, { headers: { origin: base.http } });
    await new Promise<void>((resolve) => socket.on('open', resolve));
    socket.send(JSON.stringify({ type: 'start', sdp: 'offer', model: 'attacker-model' }));
    const code = await new Promise<number>((resolve) => socket.on('close', resolve));
    expect(code).toBe(4400);
    expect(start).not.toHaveBeenCalled();
  });
});
