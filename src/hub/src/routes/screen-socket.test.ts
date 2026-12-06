import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ScreenSocketServerMessage } from '@botdesk/shared';
import { createTestHub, makeRun, waitFor, type TestHub } from '../test-harness';

interface Client {
  ws: WebSocket;
  /** JSON messages from the server, in order. */
  texts: ScreenSocketServerMessage[];
  /** Everything received, text and binary, in order: `'text'` or `'binary'`. */
  order: ('text' | 'binary')[];
  frames: Buffer[];
  closed: Promise<{ code: number }>;
  send(message: unknown): void;
}

describe('screen socket: live view and take-over', () => {
  let th: TestHub;
  let userId: string;
  let ada: string;
  let screenId: string;
  const open: WebSocket[] = [];

  const connect = async (query = '', as?: string): Promise<Client> => {
    const { ws: base } = await th.listen();
    const ws = new WebSocket(`${base}/ws/screens/${screenId}${query}`, as ? { headers: { 'x-botdesk-dev-user': as } } : {});
    open.push(ws);
    const client: Client = {
      ws,
      texts: [],
      order: [],
      frames: [],
      closed: new Promise((resolve) => ws.on('close', (code: number) => resolve({ code }))),
      send: (message) => ws.send(JSON.stringify(message)),
    };
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        client.order.push('binary');
        client.frames.push(Buffer.from(data));
      } else {
        client.order.push('text');
        client.texts.push(JSON.parse(data.toString()) as ScreenSocketServerMessage);
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return client;
  };
  const text = <T extends ScreenSocketServerMessage['type']>(client: Client, type: T) =>
    client.texts.filter((m): m is Extract<ScreenSocketServerMessage, { type: T }> => m.type === type);

  beforeEach(async () => {
    th = await createTestHub();
    userId = (await th.user()).id;
    ada = (await th.createBot('Ada')).id;
    screenId = (await th.s.computers.ensureScreen(userId, ada, { url: 'https://acme.test/' })).id;
  });
  afterEach(async () => {
    for (const ws of open.splice(0)) ws.terminate();
    await th.close();
  });

  it('sends meta first, then JPEG frames, and a control message when the controller changes', async () => {
    const client = await connect('?mode=watch&fps=10');
    await waitFor(() => client.frames.length > 1, 3000, 'frames');
    expect(client.order[0]).toBe('text');
    expect(client.texts[0]).toEqual({ type: 'meta', screenId, width: 1280, height: 800, controller: 'idle', label: 'Ada' });
    expect(client.frames[0]?.subarray(0, 2).toString('hex')).toBe('ffd8'); // JPEG

    await th.api('POST', `/api/screens/${screenId}/take-control`);
    await waitFor(() => text(client, 'control').length === 1, 2000, 'control message');
    expect(text(client, 'control')[0]).toEqual({ type: 'control', controller: 'human' });
    await th.api('POST', `/api/screens/${screenId}/release-control`);
    await waitFor(() => text(client, 'control').length === 2, 2000, 'second control message');
    expect(text(client, 'control')[1]).toEqual({ type: 'control', controller: 'idle' });
  });

  it('honors human input ONLY in control mode while the human holds the screen', async () => {
    const click = { type: 'mouse', action: 'click', x: 10, y: 20 };
    const client = await connect(); // watch by default (the web client sends a hello right after connecting)
    await waitFor(() => client.texts.length > 0, 2000, 'meta');

    // 1. The agent controls, the viewer only watches.
    client.send({ type: 'input', event: click });
    // 2. Control mode, but the human does not hold the screen yet.
    client.send({ type: 'hello', mode: 'control', fps: 12, quality: 70 });
    client.send({ type: 'input', event: click });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(th.fake.inputs).toEqual([]);

    // 3. The human takes control: now it is applied.
    await th.api('POST', `/api/screens/${screenId}/take-control`);
    client.send({ type: 'input', event: click });
    client.send({ type: 'input', event: { type: 'key', action: 'press', key: 'a', modifiers: ['Shift'] } });
    client.send({ type: 'input', event: { type: 'text', text: 'hello' } });
    await waitFor(() => th.fake.inputs.length === 3, 3000, 'the three inputs');
    expect(th.fake.inputs.map((i) => [i.event.type, i.accepted])).toEqual([['mouse', true], ['key', true], ['text', true]]);

    // 4. Back to watch mode: ignored again.
    client.send({ type: 'hello', mode: 'watch' });
    client.send({ type: 'input', event: click });
    // 5. Malformed events never reach the computer.
    client.send({ hello: 'wat' });
    client.ws.send('not json');
    client.send({ type: 'input', event: { type: 'mouse', action: 'click', x: 'NaN', y: 1 } });
    client.send({ type: 'input', event: { type: 'text', text: '' } });
    client.send({ type: 'input', event: { type: 'key', action: 'explode', key: 'a' } });
    client.send({ type: 'hello', mode: 'control' });
    client.send({ type: 'input', event: { type: 'text', text: 'x'.repeat(6000) } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(th.fake.inputs).toHaveLength(3);
  });

  it('feeds every input to the teach-by-demonstration tap', async () => {
    const tapped: unknown[] = [];
    th.hub.services.set('inputTap', { onHumanInput: (args: unknown) => tapped.push(args) });
    await th.api('POST', `/api/screens/${screenId}/take-control`);
    const client = await connect('?mode=control');
    await waitFor(() => client.texts.length > 0, 2000, 'meta');
    expect(client.texts[0]).toMatchObject({ controller: 'human' });
    client.send({ type: 'input', event: { type: 'mouse', action: 'down', x: 1, y: 2 } });
    await waitFor(() => tapped.length === 1, 2000, 'the tap');
    expect(tapped[0]).toMatchObject({ userId, screenId, event: { type: 'mouse', action: 'down' }, computer: th.fake });
  });

  it('shares ONE frame subscription between viewers and releases it when the last one leaves', async () => {
    const a = await connect('?fps=15');
    const b = await connect('?fps=3');
    await waitFor(() => a.frames.length > 0 && b.frames.length > 0, 3000, 'frames on both');
    expect(th.fake.subscriberCount(screenId)).toBe(1);
    await waitFor(() => a.frames.length >= 4, 3000, 'more frames for the fast viewer');
    expect(a.frames.length).toBeGreaterThan(b.frames.length);

    a.ws.close();
    await a.closed;
    await waitFor(() => th.fake.subscriberCount(screenId) === 1, 2000, 'viewer A to detach');
    b.ws.close();
    await b.closed;
    await waitFor(() => th.fake.subscriberCount(screenId) === 0, 2000, 'the subscription to end');
  });

  it('tells viewers the screen ended when the computer stops', async () => {
    const client = await connect();
    await waitFor(() => client.texts.length > 0, 2000, 'meta');
    await th.api('POST', '/api/computer/stop', {});
    await waitFor(() => text(client, 'ended').length === 1, 3000, 'ended');
    expect((await client.closed).code).toBe(1000);
  });

  it('refuses unknown screens and other users\' screens', async () => {
    const mallory = await connect('', 'mallory');
    await waitFor(() => text(mallory, 'error').length === 1, 2000, 'error for the stranger');
    expect(text(mallory, 'error')[0]?.message).toBe('Screen not found');
    expect((await mallory.closed).code).toBe(4404);
    expect(mallory.frames).toEqual([]);
    expect(th.fake.subscriberCount(screenId)).toBe(0);

    screenId = 'scr_does_not_exist';
    const ghost = await connect();
    expect((await ghost.closed).code).toBe(4404);
  });

  it('does not start frames for a viewer that disconnects while attaching', async () => {
    const client = await connect();
    client.ws.terminate();
    await client.closed;
    await waitFor(() => th.fake.subscriberCount(screenId) === 0, 2000, 'no leftover subscription');
  });

  it('keeps the viewer attached through suspend/resume of a bot run (leases do not end the live view)', async () => {
    const client = await connect();
    await waitFor(() => client.texts.length > 0, 2000, 'meta');
    const lease = await th.s.computers.acquireScreen(makeRun(userId, ada));
    await waitFor(() => text(client, 'control').some((m) => m.controller === 'agent'), 2000, 'agent control');
    await lease.release();
    await waitFor(() => text(client, 'control').some((m) => m.controller === 'idle'), 2000, 'idle control');
    expect(text(client, 'ended')).toEqual([]);
  });
});

describe('screen socket in Entra mode', () => {
  let th: TestHub;
  beforeEach(async () => {
    th = await createTestHub({ env: { AUTH_MODE: 'entra', PUBLIC_BASE_URL: 'http://app.test' } });
  });
  afterEach(async () => {
    await th.close();
  });

  it('rejects cross-site WebSocket handshakes and unauthenticated ones, accepts the app\'s own origin', async () => {
    const { ws: base } = await th.listen();
    const principal = { 'x-ms-client-principal-id': 'oid-1', 'x-ms-client-principal-name': 'a@b.test' };
    const attempt = (headers: Record<string, string>) =>
      new Promise<{ status?: number; code?: number }>((resolve) => {
        const ws = new WebSocket(`${base}/ws/screens/scr_x`, { headers });
        ws.on('unexpected-response', (_req, res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0 });
        });
        ws.on('close', (code: number) => resolve({ code }));
        ws.on('error', () => undefined);
      });
    expect(await attempt({ ...principal, origin: 'https://evil.example' })).toEqual({ status: 403 });
    expect(await attempt({ origin: 'http://app.test' })).toEqual({ code: 4401 });
    // Authenticated and same-origin, but there is no such screen.
    expect(await attempt({ ...principal, origin: 'http://app.test' })).toEqual({ code: 4404 });
  });
});
